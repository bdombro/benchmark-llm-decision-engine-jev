export interface ParsedMimeMessage {
  headers: Record<string, string[]>;
  fromRaw: string;
  toRaw: string;
  ccRaw: string;
  subject: string;
  textBody: string;
  htmlBody: string;
  imagePartCount: number;
  recipientCount: number | "unknown";
}

export function splitMbox(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const messages: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith("From ") && current.length > 0) {
      messages.push(current.join("\n"));
      current = [line];
    } else if (line.startsWith("From ") && current.length === 0) {
      current.push(line);
    } else if (current.length > 0) {
      current.push(line.startsWith(">From ") ? line.slice(1) : line);
    }
  }
  if (current.length > 0) {
    messages.push(current.join("\n"));
  }
  return messages;
}

export function parseHeaders(headerBlock: string): Record<string, string[]> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const headers: Record<string, string[]> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!headers[name]) headers[name] = [];
    headers[name].push(value);
  }
  return headers;
}

export function decodeRfc2047(input: string): string {
  // Collapse whitespace between adjacent encoded-words per RFC 2047 Section 6.2
  const collapsed = input.replace(/\?=\s+=\?/g, "?==?");
  return collapsed.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset: string, enc: string, payload: string) => {
    try {
      let bytes: Uint8Array;
      if (enc.toUpperCase() === "B") {
        const bin = atob(payload.replace(/\s+/g, ""));
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        const qp = payload.replace(/_/g, " ");
        bytes = decodeQuotedPrintableBytes(qp);
      }
      return decodeBytes(bytes, charset);
    } catch {
      return payload;
    }
  });
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  const norm = normalizeCharset(charset);
  try {
    return new TextDecoder(norm, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function normalizeCharset(charset: string): string {
  const lower = charset.trim().toLowerCase().replace(/['"]/g, "");
  if (lower === "us-ascii" || lower === "ascii") return "utf-8";
  if (lower === "latin1" || lower === "iso8859-1" || lower === "iso-8859-1") return "iso-8859-1";
  if (lower === "cp1252" || lower === "windows-1252") return "windows-1252";
  return lower || "utf-8";
}

function decodeQuotedPrintableBytes(input: string): Uint8Array {
  const cleaned = input.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "=" && i + 2 < cleaned.length) {
      const hex = cleaned.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(cleaned.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(out);
}

export function decodeTransferEncoding(body: string, encoding: string, charset: string): string {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") {
    try {
      const cleaned = body.replace(/[^A-Za-z0-9+/=]/g, "");
      const bin = atob(cleaned);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return decodeBytes(bytes, charset);
    } catch {
      return body;
    }
  }
  if (enc === "quoted-printable") {
    const bytes = decodeQuotedPrintableBytes(body);
    return decodeBytes(bytes, charset);
  }
  return body;
}

interface ContentTypeInfo {
  mimeType: string;
  boundary?: string;
  charset: string;
}

function parseContentType(headerValue: string | undefined): ContentTypeInfo {
  if (!headerValue) return { mimeType: "text/plain", charset: "utf-8" };
  const parts = headerValue.split(";");
  const mimeType = (parts[0] ?? "text/plain").trim().toLowerCase();
  let boundary: string | undefined;
  let charset = "utf-8";
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === "boundary") boundary = val;
    if (key === "charset") charset = val;
  }
  return { mimeType, ...(boundary ? { boundary } : {}), charset };
}

function splitMultipart(body: string, boundary: string): string[] {
  const marker = `--${boundary}`;
  const lines = body.split(/\r?\n/);
  const parts: string[] = [];
  let collecting = false;
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith(`${marker}--`)) {
      if (collecting && current.length > 0) parts.push(current.join("\n"));
      break;
    }
    if (line === marker || line.startsWith(`${marker} `) || line.startsWith(`${marker}\t`)) {
      if (collecting && current.length > 0) parts.push(current.join("\n"));
      collecting = true;
      current = [];
      continue;
    }
    if (collecting) {
      current.push(line);
    }
  }
  return parts;
}

interface CollectedParts {
  textParts: string[];
  htmlParts: string[];
  imagePartCount: number;
}

function walkMimeEntity(rawEntity: string, depth = 0): CollectedParts {
  const result: CollectedParts = { textParts: [], htmlParts: [], imagePartCount: 0 };
  if (depth > 8) return result;

  const sepMatch = rawEntity.match(/\r?\n\r?\n/);
  if (!sepMatch || sepMatch.index === undefined) return result;

  const headerBlock = rawEntity.slice(0, sepMatch.index);
  const body = rawEntity.slice(sepMatch.index + sepMatch[0].length);
  const headers = parseHeaders(headerBlock);
  const ct = parseContentType(headers["content-type"]?.[0]);
  const cte = headers["content-transfer-encoding"]?.[0] ?? "7bit";

  if (ct.mimeType.startsWith("multipart/") && ct.boundary) {
    const subParts = splitMultipart(body, ct.boundary);
    if (ct.mimeType === "multipart/alternative") {
      let altText: string | null = null;
      let altHtml: string | null = null;
      for (const sub of subParts) {
        const subCollected = walkMimeEntity(sub, depth + 1);
        result.imagePartCount += subCollected.imagePartCount;
        if (!altText && subCollected.textParts.length > 0) {
          altText = subCollected.textParts.join("\n\n");
        }
        if (!altHtml && subCollected.htmlParts.length > 0) {
          altHtml = subCollected.htmlParts.join("\n\n");
        }
      }
      // Keep only one copy of the alternative: prefer text/plain when non-empty, else html
      if (altText && altText.trim().length > 0) {
        result.textParts.push(altText);
      } else if (altHtml && altHtml.trim().length > 0) {
        result.htmlParts.push(altHtml);
      }
    } else {
      for (const sub of subParts) {
        const subCollected = walkMimeEntity(sub, depth + 1);
        result.textParts.push(...subCollected.textParts);
        result.htmlParts.push(...subCollected.htmlParts);
        result.imagePartCount += subCollected.imagePartCount;
      }
    }
    return result;
  }

  if (ct.mimeType.startsWith("image/")) {
    result.imagePartCount += 1;
    return result;
  }

  if (ct.mimeType === "text/plain") {
    const decoded = decodeTransferEncoding(body, cte, ct.charset);
    if (decoded.trim().length > 0) result.textParts.push(decoded);
    return result;
  }

  if (ct.mimeType === "text/html") {
    const decoded = decodeTransferEncoding(body, cte, ct.charset);
    if (decoded.trim().length > 0) result.htmlParts.push(decoded);
    return result;
  }

  return result;
}

function countRecipients(toRaw: string, ccRaw: string): number | "unknown" {
  const combined = [toRaw, ccRaw].filter(Boolean).join(",");
  if (!combined.trim() || /undisclosed-recipients/i.test(combined)) return "unknown";
  const matches = combined.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi);
  if (!matches || matches.length === 0) return "unknown";
  return matches.length;
}

export function parseMimeMessage(rawMessage: string): ParsedMimeMessage {
  const normalized = rawMessage.replace(/\r\n/g, "\n");
  const withoutEnvelope = normalized.startsWith("From ")
    ? normalized.slice(normalized.indexOf("\n") + 1)
    : normalized;

  const sepIndex = withoutEnvelope.indexOf("\n\n");
  const headerBlock = sepIndex >= 0 ? withoutEnvelope.slice(0, sepIndex) : withoutEnvelope;
  const headers = parseHeaders(headerBlock);

  const fromRaw = decodeRfc2047(headers["from"]?.[0] ?? "");
  const toRaw = decodeRfc2047(headers["to"]?.[0] ?? "");
  const ccRaw = decodeRfc2047(headers["cc"]?.[0] ?? "");
  const subject = decodeRfc2047(headers["subject"]?.[0] ?? "");
  const recipientCount = countRecipients(toRaw, ccRaw);

  const collected = walkMimeEntity(withoutEnvelope, 0);
  return {
    headers,
    fromRaw,
    toRaw,
    ccRaw,
    subject,
    textBody: collected.textParts.join("\n\n"),
    htmlBody: collected.htmlParts.join("\n\n"),
    imagePartCount: collected.imagePartCount,
    recipientCount,
  };
}

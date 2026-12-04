import { createHash } from "node:crypto";

const TRACKING_PARAM_RE =
  /^(utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|trk|trk_[a-z0-9_]+|token|sid|session|sessionid|id|ref|code|auth|sig|signature|key|hash|uid|eid|mid|cid|clickid|campaign|source)$/i;

const COLLECTOR_EMAIL_RE = /\b[A-Z0-9._%+-]+@(?:[A-Z0-9-]+\.)*monkey\.org\b/gi;
const COLLECTOR_NAME_RE = /\b(?:jose\s+nazario|nazario)\b/gi;

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

export function sanitizeUrlToInert(rawUrl: string): { inert: string; host: string } {
  const trimmed = decodeHtmlEntities(rawUrl).trim();
  if (/^(mailto|tel|javascript|data):/i.test(trimmed)) {
    if (/^mailto:/i.test(trimmed)) {
      const addr = trimmed.slice(7).split("?")[0] ?? "";
      return { inert: `[mailto: ${addr.replace(COLLECTOR_EMAIL_RE, "[COLLECTOR_EMAIL]")}]`, host: "mailto" };
    }
    return { inert: "[link: non-http-scheme-removed]", host: "" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { inert: "[link: malformed-url]", host: "" };
  }

  const host = parsed.hostname.toLowerCase();
  // Sanitize path segments that look like long opaque tokens/hashes (>= 20 hex/base64url chars)
  const cleanSegments = parsed.pathname
    .split("/")
    .map((seg) => {
      if (seg.length >= 20 && /^[A-Za-z0-9_-]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)) {
        return "[TOKEN]";
      }
      return seg;
    })
    .join("/");

  const keptParams: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (TRACKING_PARAM_RE.test(k) || v.length >= 24) {
      keptParams.push(`${k}=[REDACTED]`);
    } else {
      keptParams.push(`${k}=${v}`);
    }
  }
  const query = keptParams.length > 0 ? `?${keptParams.slice(0, 4).join("&")}` : "";
  const pathPart = cleanSegments === "/" ? "" : cleanSegments;
  return { inert: `${host}${pathPart}${query}`, host };
}

function extractDomainFromText(text: string): string | null {
  const urlMatch = text.match(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/i);
  if (urlMatch?.[1]) return urlMatch[1].toLowerCase();
  const domainMatch = text.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|edu|gov|info|biz|ru|cn|uk|de|fr))\b/i);
  return domainMatch?.[1]?.toLowerCase() ?? null;
}

export function htmlToSanitizedText(html: string): string {
  let work = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  // Convert <a href="...">display</a> before stripping tags to preserve domain mismatch evidence
  work = work.replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_m, q1, q2, q3, innerHtml) => {
    const href = (q1 ?? q2 ?? q3 ?? "").trim();
    const displayText = decodeHtmlEntities(String(innerHtml).replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();

    if (!href || href.startsWith("#")) return displayText;
    const { inert, host } = sanitizeUrlToInert(href);
    const displayDomain = extractDomainFromText(displayText);
    if (displayDomain && host && displayDomain !== host && !host.endsWith(`.${displayDomain}`)) {
      return `[link display: ${displayText} -> target: ${inert}]`;
    }
    if (displayText && displayText.length > 0) {
      return `${displayText} [link: ${inert}]`;
    }
    return `[link: ${inert}]`;
  });

  // Block-level line breaks
  work = work
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ");

  // Strip remaining tags
  work = work.replace(/<[^>]+>/g, " ");
  work = decodeHtmlEntities(work);
  return work;
}

export function extractEmailAddresses(raw: string): string[] {
  return raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
}

export function sanitizeSender(fromRaw: string): string {
  const cleaned = fromRaw.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) return "Unknown Sender <unknown@invalid.test>";

  // Replace collector addresses if any
  const noCollector = cleaned.replace(COLLECTOR_EMAIL_RE, "collector@redacted.invalid");

  const angleMatch = noCollector.match(/^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>/);
  if (angleMatch) {
    const name = (angleMatch[1] ?? "").replace(/^["']|["']$/g, "").trim() || angleMatch[2]!.split("@")[0]!;
    const email = angleMatch[2]!.trim().toLowerCase();
    return `${name} <${email}>`;
  }

  const bareMatch = noCollector.match(/([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
  if (bareMatch?.[1]) {
    const email = bareMatch[1].toLowerCase();
    const local = email.split("@")[0] ?? "Sender";
    return `${local} <${email}>`;
  }

  return `${noCollector.slice(0, 80)} <unknown@invalid.test>`;
}

export function sanitizeTextContent(
  text: string,
  options: { recipientEmails?: string[]; maxLength?: number } = {},
): string {
  let out = text;

  // Replace bare active URLs with inert [link: ...]
  out = out.replace(/https?:\/\/[^\s<>"')\]]+/gi, (url) => {
    const { inert } = sanitizeUrlToInert(url);
    return `[link: ${inert}]`;
  });

  // Redact collector addresses & names
  out = out.replace(COLLECTOR_EMAIL_RE, "[COLLECTOR_EMAIL]");
  out = out.replace(COLLECTOR_NAME_RE, "[COLLECTOR]");

  // Redact recipient addresses from To/Cc headers
  for (const addr of options.recipientEmails ?? []) {
    if (!addr) continue;
    const escaped = addr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "gi"), "[RECIPIENT_EMAIL]");
  }

  // Redact query-like tracking tokens in plain text
  out = out.replace(/\b(token|session|sessionid|auth|sig|signature|key)=([A-Za-z0-9._-]{16,})\b/gi, "$1=[REDACTED]");

  // Normalize whitespace while preserving paragraph structure
  out = out
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  const maxLen = options.maxLength ?? 10000;
  if (out.length > maxLen) {
    out = `${out.slice(0, maxLen).trimEnd()}\n[TRUNCATED]`;
  }
  return out;
}

export function computeNearDupKey(subject: string, body: string): string {
  const normSubj = subject
    .toLowerCase()
    .replace(/\b\d+\b/g, "#")
    .replace(/[^a-z0-9#\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const normBody = body
    .toLowerCase()
    .replace(/\[link:[^\]]+\]/g, "[link]")
    .replace(/\b\d+\b/g, "#")
    .replace(/[^a-z0-9#\s[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const head = normBody.slice(0, 240);
  const midStart = Math.max(0, Math.floor(normBody.length / 2) - 120);
  const mid = normBody.slice(midStart, midStart + 240);
  return sha256Hex(`${normSubj}||${head}||${mid}`).slice(0, 16);
}

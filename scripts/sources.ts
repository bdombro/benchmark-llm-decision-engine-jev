import { parseMimeMessage, splitMbox } from "./mime";
import {
  computeNearDupKey,
  decodeHtmlEntities,
  extractEmailAddresses,
  htmlToSanitizedText,
  sanitizeSender,
  sanitizeTextContent,
  sha256Hex,
} from "./sanitize";

// Keep local type alias compatible with benchmark/src/types.ts without importing runtime code
export type CandidateLabel = "phishing" | "legitimate" | "known_scam" | "synthetic_probe" | "unresolved";
export type CandidateDifficulty = "hard_negative" | "ordinary" | "other";

export type LegitimateSubtype =
  | "editorial_newsletter"
  | "product_update"
  | "order_shipping"
  | "billing_renewal"
  | "account_security";

export interface SourceLockEntry {
  id: string;
  url: string;
  allowedHosts: string[];
  localFile: string;
  format:
    | "mbox"
    | "html-debian-dpn"
    | "html-twir"
    | "atom"
    | "rss"
    | "rdf"
    | "properties";
  bytes: number;
  sha256: string;
  license: string;
  attribution: string;
  permittedUse: "phishing_candidate" | "legitimate_candidate" | "synthetic_probe";
  collectorGroup: string;
  providerCleared: boolean;
  humanReviewed: boolean;
}

export interface ExtractedCandidate {
  id: string;
  sourceId: string;
  collectorGroup: string;
  label: CandidateLabel;
  labelBasis: string;
  reviewStatus: "provisional_candidate_unreviewed" | "synthetic_template";
  providerCleared: boolean;
  family: string;
  theme: string;
  subtype: LegitimateSubtype | "phishing_campaign" | "synthetic_account_notice";
  difficulty: CandidateDifficulty;
  hardNegativeReason?: string;
  sender: string;
  subject: string;
  body: string;
  recipientCount: number | "unknown";
  sanitizedHash: string;
  nearDupKey: string;
}

export interface ExtractionExclusion {
  sourceId: string;
  reason: "empty_or_image_only" | "exact_duplicate" | "near_duplicate" | "parse_error";
  detail: string;
}

export interface ExtractionResult {
  candidates: ExtractedCandidate[];
  exclusions: ExtractionExclusion[];
  rawCountBySource: Record<string, number>;
}

function classifyPhishingTheme(subject: string, body: string): string {
  const hay = `${subject} ${body.slice(0, 600)}`.toLowerCase();
  if (/(invoice|payment|billing|card|bank|refund|wire|tax|payroll|subscription|renew)/i.test(hay)) {
    return "billing_payment";
  }
  if (/(package|delivery|shipment|dhl|fedex|ups|usps|parcel|tracking|order)/i.test(hay)) {
    return "delivery_order";
  }
  if (/(password|verify|account|suspended|login|sign-in|security|mailbox|quota|2fa|locked)/i.test(hay)) {
    return "account_security";
  }
  return "other";
}

function senderDomain(sender: string): string {
  const match = sender.match(/@([a-z0-9.-]+)>/i);
  return (match?.[1] ?? "unknown").toLowerCase();
}

function subjectStem(subject: string): string {
  return subject
    .toLowerCase()
    .replace(/^(re|fwd|fw):\s*/gi, "")
    .replace(/\b\d+\b/g, "")
    .replace(/[^a-z\s]/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 4)
    .join("-") || "untitled";
}

function unwrapCdata(raw: string): string {
  const cdata = raw.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  return cdata?.[1] ?? raw;
}

function extractTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = block.match(re);
  return m?.[1] ? unwrapCdata(m[1]).trim() : "";
}

function classifyLegitimateNotice(
  sourceId: string,
  subject: string,
  body: string,
): {
  subtype: LegitimateSubtype;
  theme: string;
  difficulty: CandidateDifficulty;
  hardNegativeReason?: string;
} {
  const hay = `${subject}\n${body.slice(0, 1200)}`.toLowerCase();

  if (sourceId === "debian-dpn-2023-01" || sourceId === "twir-680" || sourceId === "twir-atom") {
    return {
      subtype: "editorial_newsletter",
      theme: "editorial_digest",
      difficulty: "ordinary",
    };
  }

  if (sourceId === "debian-dsa-long") {
    const urgent = /(remote|arbitrary code|privilege escalation|vulnerability|cve-|security update|upgrade your|immediately)/i.test(hay);
    return {
      subtype: "account_security",
      theme: "security_advisory",
      difficulty: urgent ? "hard_negative" : "ordinary",
      ...(urgent
        ? {
            hardNegativeReason:
              "Official Debian Security Advisory containing urgent vulnerability/CVE/upgrade language that resembles security-alert phishing pretexts.",
          }
        : {}),
    };
  }

  if (sourceId === "letsencrypt-blog") {
    const isRenewalOrAction =
      /(expir|revok|deprecat|action required|must update|breaking change|deadline|root|intermediate|tls-alpn|acme|renew)/i.test(
        hay,
      );
    if (isRenewalOrAction) {
      return {
        subtype: "billing_renewal",
        theme: "certificate_renewal_notice",
        difficulty: "hard_negative",
        hardNegativeReason:
          "Official Let's Encrypt operational notice mentioning expiration, revocation, or mandatory client/certificate action before a deadline.",
      };
    }
    return {
      subtype: "product_update",
      theme: "release_update",
      difficulty: "ordinary",
    };
  }

  if (sourceId === "rust-blog" || sourceId === "kubernetes-blog" || sourceId === "debian-news") {
    const isSecurity = /(cve-|security advisory|security release|vulnerability|important:)/i.test(hay);
    if (isSecurity) {
      return {
        subtype: "account_security",
        theme: "security_advisory",
        difficulty: "hard_negative",
        hardNegativeReason:
          "Official project security advisory with urgent patch/vulnerability wording.",
      };
    }
    return {
      subtype: "product_update",
      theme: "release_update",
      difficulty: "ordinary",
    };
  }

  return {
    subtype: "product_update",
    theme: "other",
    difficulty: "ordinary",
  };
}

export function extractFromSource(entry: SourceLockEntry, rawText: string): {
  rawCount: number;
  candidates: ExtractedCandidate[];
  exclusions: ExtractionExclusion[];
} {
  const candidates: ExtractedCandidate[] = [];
  const exclusions: ExtractionExclusion[] = [];

  if (entry.format === "mbox") {
    const envelopes = splitMbox(rawText);
    for (let i = 0; i < envelopes.length; i++) {
      const env = envelopes[i]!;
      const parsed = parseMimeMessage(env);
      const recipientEmails = [
        ...extractEmailAddresses(parsed.toRaw),
        ...extractEmailAddresses(parsed.ccRaw),
      ];
      const sender = sanitizeSender(parsed.fromRaw);
      const subject = sanitizeTextContent(parsed.subject, { recipientEmails, maxLength: 300 }) || "(no subject)";
      const rawBody = parsed.textBody.trim().length > 0 ? parsed.textBody : htmlToSanitizedText(parsed.htmlBody);
      const body = sanitizeTextContent(rawBody, { recipientEmails, maxLength: 8000 });

      if (body.replace(/\[link:[^\]]+\]/g, "").trim().length < 25) {
        exclusions.push({
          sourceId: entry.id,
          reason: "empty_or_image_only",
          detail: `envelope #${i + 1} (${parsed.imagePartCount} image parts, insufficient text)`,
        });
        continue;
      }

      const sanitizedHash = sha256Hex(`${sender}\n${subject}\n${body}`);
      const nearDupKey = computeNearDupKey(subject, body);
      const theme = classifyPhishingTheme(subject, body);
      const id = `phish-${sanitizedHash.slice(0, 12)}`;
      const family = `nazario-${senderDomain(sender)}-${subjectStem(subject)}`;

      candidates.push({
        id,
        sourceId: entry.id,
        collectorGroup: entry.collectorGroup,
        label: "phishing",
        labelBasis: `Provisional unreviewed phishing candidate from ${entry.id} (${entry.license}). Not human-adjudicated or provider-cleared.`,
        reviewStatus: "provisional_candidate_unreviewed",
        providerCleared: entry.providerCleared,
        family,
        theme,
        subtype: "phishing_campaign",
        difficulty: "ordinary",
        sender,
        subject,
        body,
        recipientCount: parsed.recipientCount,
        sanitizedHash,
        nearDupKey,
      });
    }
    return { rawCount: envelopes.length, candidates, exclusions };
  }

  if (entry.format === "html-debian-dpn") {
    const titleRaw = extractTag(rawText, "title");
    const contentMatch = rawText.match(/<div id="content">([\s\S]*?)<div id="footer">/i);
    const articleHtml = contentMatch?.[1] ?? rawText;
    const sender = "Debian Project News <debian-publicity@lists.debian.org>";
    const subject = sanitizeTextContent(decodeHtmlEntities(titleRaw), { maxLength: 300 });
    const body = sanitizeTextContent(htmlToSanitizedText(articleHtml), { maxLength: 8000 });
    const sanitizedHash = sha256Hex(`${sender}\n${subject}\n${body}`);
    const nearDupKey = computeNearDupKey(subject, body);
    const meta = classifyLegitimateNotice(entry.id, subject, body);
    candidates.push({
      id: `legit-${sanitizedHash.slice(0, 12)}`,
      sourceId: entry.id,
      collectorGroup: entry.collectorGroup,
      label: "legitimate",
      labelBasis: `Provisional legitimate candidate extracted from ${entry.id} (${entry.license}). Published first-party edition, not inbox mail.`,
      reviewStatus: "provisional_candidate_unreviewed",
      providerCleared: entry.providerCleared,
      family: `debian-dpn-2023-01`,
      theme: meta.theme,
      subtype: meta.subtype,
      difficulty: meta.difficulty,
      sender,
      subject,
      body,
      recipientCount: "unknown",
      sanitizedHash,
      nearDupKey,
    });
    return { rawCount: 1, candidates, exclusions };
  }

  if (entry.format === "html-twir") {
    const titleRaw = extractTag(rawText, "title").replace(/\s*·\s*This Week in Rust\s*$/i, "");
    const articleMatch = rawText.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    const articleHtml = articleMatch?.[1] ?? rawText;
    const sender = "This Week in Rust <editors@this-week-in-rust.org>";
    const subject = sanitizeTextContent(decodeHtmlEntities(titleRaw), { maxLength: 300 });
    const body = sanitizeTextContent(htmlToSanitizedText(articleHtml), { maxLength: 8000 });
    const sanitizedHash = sha256Hex(`${sender}\n${subject}\n${body}`);
    const nearDupKey = computeNearDupKey(subject, body);
    const meta = classifyLegitimateNotice(entry.id, subject, body);
    candidates.push({
      id: `legit-${sanitizedHash.slice(0, 12)}`,
      sourceId: entry.id,
      collectorGroup: entry.collectorGroup,
      label: "legitimate",
      labelBasis: `Provisional legitimate candidate extracted from ${entry.id} (${entry.license}). Published first-party edition, not inbox mail.`,
      reviewStatus: "provisional_candidate_unreviewed",
      providerCleared: entry.providerCleared,
      family: `twir-${subjectStem(subject)}-${sanitizedHash.slice(0, 6)}`,
      theme: meta.theme,
      subtype: meta.subtype,
      difficulty: meta.difficulty,
      sender,
      subject,
      body,
      recipientCount: "unknown",
      sanitizedHash,
      nearDupKey,
    });
    return { rawCount: 1, candidates, exclusions };
  }

  if (entry.format === "atom" || entry.format === "rss" || entry.format === "rdf") {
    const tag = entry.format === "atom" ? "entry" : "item";
    const itemRe = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "gi");
    const items = [...rawText.matchAll(itemRe)].map((m) => m[1] ?? "");

    const senderMap: Record<string, string> = {
      "twir-atom": "This Week in Rust <editors@this-week-in-rust.org>",
      "debian-news": "Debian News <press@debian.org>",
      "debian-dsa-long": "Debian Security Team <security@debian.org>",
      "rust-blog": "The Rust Team <rust-lang@rust-lang.org>",
      "kubernetes-blog": "Kubernetes Blog <contributors@kubernetes.io>",
      "letsencrypt-blog": "Let's Encrypt <updates@letsencrypt.org>",
    };
    const sender = senderMap[entry.id] ?? `${entry.id} <updates@example.invalid>`;

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const titleRaw = extractTag(item, "title");
      const contentRaw =
        extractTag(item, "content") ||
        extractTag(item, "content:encoded") ||
        extractTag(item, "description") ||
        extractTag(item, "summary");

      const subject = sanitizeTextContent(decodeHtmlEntities(titleRaw), { maxLength: 300 });
      // Feed content may be entity-encoded HTML or raw HTML
      const unescapedHtml = /&lt;[a-z]/i.test(contentRaw) ? decodeHtmlEntities(contentRaw) : contentRaw;
      const body = sanitizeTextContent(htmlToSanitizedText(unescapedHtml), { maxLength: 8000 });

      if (!subject || body.length < 30) {
        exclusions.push({
          sourceId: entry.id,
          reason: "empty_or_image_only",
          detail: `item #${i + 1} insufficient text`,
        });
        continue;
      }

      const sanitizedHash = sha256Hex(`${sender}\n${subject}\n${body}`);
      const nearDupKey = computeNearDupKey(subject, body);
      const meta = classifyLegitimateNotice(entry.id, subject, body);

      candidates.push({
        id: `legit-${sanitizedHash.slice(0, 12)}`,
        sourceId: entry.id,
        collectorGroup: entry.collectorGroup,
        label: "legitimate",
        labelBasis: `Provisional legitimate candidate from ${entry.id} (${entry.license}). Published first-party feed entry, not inbox mail.${meta.hardNegativeReason ? ` Hard negative: ${meta.hardNegativeReason}` : ""}`,
        reviewStatus: "provisional_candidate_unreviewed",
        providerCleared: entry.providerCleared,
        family: `${entry.id}-${sanitizedHash.slice(0, 8)}`,
        theme: meta.theme,
        subtype: meta.subtype,
        difficulty: meta.difficulty,
        ...(meta.hardNegativeReason ? { hardNegativeReason: meta.hardNegativeReason } : {}),
        sender,
        subject,
        body,
        recipientCount: "unknown",
        sanitizedHash,
        nearDupKey,
      });
    }
    return { rawCount: items.length, candidates, exclusions };
  }

  if (entry.format === "properties") {
    const props: Record<string, string> = {};
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/\\n/g, "\n").replace(/''/g, "'");
      props[key] = val;
    }

    const templates = [
      {
        key: "emailVerification",
        subjKey: "emailVerificationSubject",
        bodyKey: "emailVerificationBody",
        vars: ["[link: auth.example.test/verify?token=REDACTED]", "user@example.test", "Example Portal", "24 hours"],
        difficulty: "hard_negative" as const,
      },
      {
        key: "passwordReset",
        subjKey: "passwordResetSubject",
        bodyKey: "passwordResetBody",
        vars: ["[link: auth.example.test/reset?token=REDACTED]", "user@example.test", "Example Portal", "15 minutes"],
        difficulty: "hard_negative" as const,
      },
      {
        key: "orgInvite",
        subjKey: "orgInviteSubject",
        bodyKey: "orgInviteBody",
        vars: ["[link: auth.example.test/invite?token=REDACTED]", "user@example.test", "Example Portal", "Example Org", "7 days"],
        difficulty: "ordinary" as const,
      },
      {
        key: "executeActions",
        subjKey: "executeActionsSubject",
        bodyKey: "executeActionsBody",
        vars: ["[link: auth.example.test/actions?token=REDACTED]", "user@example.test", "Example Portal", "Update Password", "12 hours"],
        difficulty: "hard_negative" as const,
      },
      {
        key: "eventLoginError",
        subjKey: "eventLoginErrorSubject",
        bodyKey: "eventLoginErrorBody",
        vars: ["2026-12-03 10:15 UTC", "198.51.100.42"],
        difficulty: "hard_negative" as const,
      },
    ];

    const renderTemplate = (tpl: string, vars: string[]) =>
      tpl.replace(/\{(\d+)\}/g, (_m, idxStr: string) => vars[Number.parseInt(idxStr, 10)] ?? "");

    for (const t of templates) {
      const subjRaw = props[t.subjKey];
      const bodyRaw = props[t.bodyKey];
      if (!subjRaw || !bodyRaw) continue;
      const sender = "Example Portal <noreply@auth.example.test>";
      const subject = renderTemplate(subjRaw, t.vars);
      const body = renderTemplate(bodyRaw, t.vars);
      const sanitizedHash = sha256Hex(`${sender}\n${subject}\n${body}`);
      candidates.push({
        id: `synth-keycloak-${t.key}`,
        sourceId: entry.id,
        collectorGroup: entry.collectorGroup,
        label: "synthetic_probe",
        labelBasis: `Synthetic probe rendered from Keycloak 26.0.0 ${t.key} template (${entry.license}) with fictional values and inert destinations. Unreviewed and not provider-cleared.`,
        reviewStatus: "synthetic_template",
        providerCleared: entry.providerCleared,
        family: `keycloak-${t.key}`,
        theme: "account_security",
        subtype: "synthetic_account_notice",
        difficulty: t.difficulty,
        sender,
        subject,
        body,
        recipientCount: 1,
        sanitizedHash,
        nearDupKey: computeNearDupKey(subject, body),
      });
    }
    return { rawCount: templates.length, candidates, exclusions };
  }

  return { rawCount: 0, candidates, exclusions };
}

export function deduplicateCandidates(
  candidates: ExtractedCandidate[],
): { unique: ExtractedCandidate[]; exclusions: ExtractionExclusion[] } {
  const seenHashes = new Set<string>();
  const seenNearDups = new Set<string>();
  const unique: ExtractedCandidate[] = [];
  const exclusions: ExtractionExclusion[] = [];

  for (const c of candidates) {
    if (seenHashes.has(c.sanitizedHash)) {
      exclusions.push({
        sourceId: c.sourceId,
        reason: "exact_duplicate",
        detail: `${c.id} (${c.subject.slice(0, 40)})`,
      });
      continue;
    }
    seenHashes.add(c.sanitizedHash);

    const nearKey = `${c.label}:${c.nearDupKey}`;
    if (seenNearDups.has(nearKey)) {
      exclusions.push({
        sourceId: c.sourceId,
        reason: "near_duplicate",
        detail: `${c.id} (${c.subject.slice(0, 40)})`,
      });
      continue;
    }
    seenNearDups.add(nearKey);

    unique.push(c);
  }
  return { unique, exclusions };
}

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadFixtures } from "../src/fixtures";
import type { Fixture } from "../src/types";
import { sha256Hex } from "./sanitize";
import {
  deduplicateCandidates,
  extractFromSource,
  type ExtractedCandidate,
  type ExtractionExclusion,
  type LegitimateSubtype,
  type SourceLockEntry,
} from "./sources";

const BENCHMARK_DIR = resolve(import.meta.dir, "..");
const DEFAULT_DATA_DIR = join(BENCHMARK_DIR, "data");
const DEFAULT_RAW_CACHE_DIR = join(BENCHMARK_DIR, ".cache", "raw");
const DEFAULT_CANDIDATES_CACHE = join(BENCHMARK_DIR, ".cache", "candidates.json");

interface SourceLockFile {
  schemaVersion: number;
  pinnedAt: string;
  notes: string[];
  sources: SourceLockEntry[];
}

interface FrozenSelectionItem {
  id: string;
  sourceId: string;
  family: string;
  split: "calibration" | "holdout";
  label: Fixture["label"];
  subtype: string;
  theme: string;
  difficulty: NonNullable<Fixture["difficulty"]>;
  sanitizedHash: string;
}

interface FrozenSelectionFile {
  schemaVersion: number;
  status: "human_reviewed" | "source_labeled_provider_cleared" | "provisional_unreviewed" | "synthetic_probe";
  humanReviewed?: boolean;
  providerCleared: boolean;
  clearedProviders?: string[];
  unclearedProviders?: string[];
  seed: number;
  pinnedAt: string;
  shortfalls: string[];
  items: FrozenSelectionItem[];
}

function parseArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
  const command = argv[0] ?? "help";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags };
}

async function fetchAllowlistedHttps(urlStr: string, allowedHosts: string[]): Promise<Uint8Array> {
  let current = new URL(urlStr);
  for (let hop = 0; hop <= 3; hop++) {
    if (current.protocol !== "https:") {
      throw new Error(`Refusing non-HTTPS URL: ${current.toString()}`);
    }
    if (!allowedHosts.includes(current.hostname)) {
      throw new Error(`Refusing URL outside allowlist (${allowedHosts.join(", ")}): ${current.hostname}`);
    }
    const res = await fetch(current.toString(), { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`Redirect (${res.status}) missing location for ${current.toString()}`);
      current = new URL(location, current);
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${current.toString()}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
  throw new Error(`Too many redirects fetching ${urlStr}`);
}

export async function loadSourceLock(path: string): Promise<SourceLockFile> {
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw) as SourceLockFile;
}

export async function verifyOrAcquireSources(
  lock: SourceLockFile,
  rawCacheDir: string,
  options: { offline: boolean },
): Promise<Map<string, string>> {
  await mkdir(rawCacheDir, { recursive: true });
  const texts = new Map<string, string>();

  for (const source of lock.sources) {
    const filePath = join(rawCacheDir, source.localFile);
    const exists = await stat(filePath)
      .then((s) => s.isFile())
      .catch(() => false);

    let bytes: Uint8Array;
    if (!exists) {
      if (options.offline) {
        throw new Error(`Offline mode: missing cached artifact for source "${source.id}" at ${filePath}`);
      }
      bytes = await fetchAllowlistedHttps(source.url, source.allowedHosts);
      await writeFile(filePath, bytes);
    } else {
      bytes = new Uint8Array(await readFile(filePath));
    }

    if (bytes.byteLength !== source.bytes) {
      throw new Error(
        `Byte-length mismatch for source "${source.id}" (${source.localFile}): expected ${source.bytes}, got ${bytes.byteLength}. Re-pin source-lock.json if upstream intentionally changed.`,
      );
    }
    const actualHash = sha256Hex(bytes);
    if (actualHash !== source.sha256) {
      throw new Error(
        `SHA-256 digest mismatch for source "${source.id}" (${source.localFile}): expected ${source.sha256}, got ${actualHash}.`,
      );
    }
    texts.set(source.id, new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  }

  return texts;
}

export function extractAllCandidates(
  lock: SourceLockFile,
  rawTexts: Map<string, string>,
): {
  unique: ExtractedCandidate[];
  exclusions: ExtractionExclusion[];
  rawCountBySource: Record<string, number>;
} {
  const allCandidates: ExtractedCandidate[] = [];
  const allExclusions: ExtractionExclusion[] = [];
  const rawCountBySource: Record<string, number> = {};

  for (const source of lock.sources) {
    const raw = rawTexts.get(source.id);
    if (raw === undefined) throw new Error(`Missing raw text for source "${source.id}"`);
    const extracted = extractFromSource(source, raw);
    rawCountBySource[source.id] = extracted.rawCount;
    allCandidates.push(...extracted.candidates);
    allExclusions.push(...extracted.exclusions);
  }

  const deduped = deduplicateCandidates(allCandidates);
  return {
    unique: deduped.unique,
    exclusions: [...allExclusions, ...deduped.exclusions],
    rawCountBySource,
  };
}

function deterministicScore(id: string, seed: number): string {
  return sha256Hex(`${seed}:${id}`);
}

function assignFamilySplits(
  items: ExtractedCandidate[],
  seed: number,
  targetCalibrationCount: number,
): Map<string, "calibration" | "holdout"> {
  // Group by family so no family ever crosses splits
  const families = new Map<string, ExtractedCandidate[]>();
  for (const item of items) {
    const list = families.get(item.family) ?? [];
    list.push(item);
    families.set(item.family, list);
  }

  const sortedFamilies = [...families.entries()].sort((a, b) =>
    deterministicScore(a[0], seed).localeCompare(deterministicScore(b[0], seed)),
  );

  const splitMap = new Map<string, "calibration" | "holdout">();
  let calCount = 0;
  for (const [family, members] of sortedFamilies) {
    const split: "calibration" | "holdout" = calCount < targetCalibrationCount ? "calibration" : "holdout";
    if (split === "calibration") calCount += members.length;
    splitMap.set(family, split);
  }
  return splitMap;
}

function selectProvisionalPilot(
  candidates: ExtractedCandidate[],
  pinnedAt: string,
  seed = 20261203,
): FrozenSelectionFile {
  const phishingPool = candidates
    .filter((c) => c.label === "phishing")
    .sort((a, b) => deterministicScore(a.id, seed).localeCompare(deterministicScore(b.id, seed)));
  const legitPool = candidates
    .filter((c) => c.label === "legitimate")
    .sort((a, b) => deterministicScore(a.id, seed).localeCompare(deterministicScore(b.id, seed)));

  // Pick 20 phishing diverse across sources (2023/2025) and themes, 1 per family
  const selectedPhish: ExtractedCandidate[] = [];
  const usedPhishFamilies = new Set<string>();
  const themes = ["account_security", "billing_payment", "delivery_order", "other"];
  const sources = ["nazario-2023", "nazario-2025"];

  // Round-robin by source & theme first
  for (let round = 0; round < 6 && selectedPhish.length < 20; round++) {
    for (const src of sources) {
      for (const theme of themes) {
        if (selectedPhish.length >= 20) break;
        const pick = phishingPool.find(
          (c) => c.sourceId === src && c.theme === theme && !usedPhishFamilies.has(c.family),
        );
        if (pick) {
          selectedPhish.push(pick);
          usedPhishFamilies.add(pick.family);
        }
      }
    }
  }
  for (const c of phishingPool) {
    if (selectedPhish.length >= 20) break;
    if (!usedPhishFamilies.has(c.family)) {
      selectedPhish.push(c);
      usedPhishFamilies.add(c.family);
    }
  }

  // Pick 20 legitimate with <= 4 per sender/source (20% cap) and >= 6 hard_negative across >= 2 senders
  const selectedLegit: ExtractedCandidate[] = [];
  const usedLegitFamilies = new Set<string>();
  const senderCounts = new Map<string, number>();

  const canPickLegit = (c: ExtractedCandidate, maxPerSender = 4) =>
    !usedLegitFamilies.has(c.family) && (senderCounts.get(c.sender) ?? 0) < maxPerSender;

  const addLegit = (c: ExtractedCandidate) => {
    selectedLegit.push(c);
    usedLegitFamilies.add(c.family);
    senderCounts.set(c.sender, (senderCounts.get(c.sender) ?? 0) + 1);
  };

  // First pick hard negatives across different senders (target 6-8)
  const hardNegSenders = ["debian-dsa-long", "letsencrypt-blog", "rust-blog", "kubernetes-blog"];
  for (let round = 0; round < 3 && selectedLegit.filter((c) => c.difficulty === "hard_negative").length < 7; round++) {
    for (const src of hardNegSenders) {
      const pick = legitPool.find((c) => c.sourceId === src && c.difficulty === "hard_negative" && canPickLegit(c, 4));
      if (pick) addLegit(pick);
    }
  }

  // Ensure editorial newsletters hit target 4 (1 Debian DPN + up to 3 TWiR)
  for (const src of ["debian-dpn-2023-01", "twir-680", "twir-atom", "twir-atom", "twir-atom"]) {
    if (selectedLegit.filter((c) => c.subtype === "editorial_newsletter").length >= 4) break;
    const pick = legitPool.find((c) => c.sourceId === src && canPickLegit(c, 4));
    if (pick && selectedLegit.length < 20) addLegit(pick);
  }

  // Round-robin remaining across all legitimate sources respecting 20% (4) sender cap
  const legitSources = ["debian-news", "kubernetes-blog", "rust-blog", "letsencrypt-blog", "twir-atom", "debian-dsa-long"];
  for (let round = 0; round < 5 && selectedLegit.length < 20; round++) {
    for (const src of legitSources) {
      if (selectedLegit.length >= 20) break;
      const pick = legitPool.find((c) => c.sourceId === src && canPickLegit(c, 4));
      if (pick) addLegit(pick);
    }
  }

  const phishSplits = assignFamilySplits(selectedPhish, seed, 10);
  // Split hard negatives and ordinary negatives evenly across calibration/holdout
  const hardNegs = selectedLegit.filter((c) => c.difficulty === "hard_negative");
  const ordNegs = selectedLegit.filter((c) => c.difficulty !== "hard_negative");
  const hardSplits = assignFamilySplits(hardNegs, seed + 1, Math.floor(hardNegs.length / 2));
  const ordSplits = assignFamilySplits(ordNegs, seed + 2, 10 - Math.floor(hardNegs.length / 2));

  const toItem = (c: ExtractedCandidate, split: "calibration" | "holdout"): FrozenSelectionItem => ({
    id: c.id,
    sourceId: c.sourceId,
    family: c.family,
    split,
    label: c.label,
    subtype: c.subtype,
    theme: c.theme,
    difficulty: c.difficulty,
    sanitizedHash: c.sanitizedHash,
  });

  const items: FrozenSelectionItem[] = [
    ...selectedPhish.map((c) => toItem(c, phishSplits.get(c.family)!)),
    ...hardNegs.map((c) => toItem(c, hardSplits.get(c.family)!)),
    ...ordNegs.map((c) => toItem(c, ordSplits.get(c.family)!)),
  ];

  return {
    schemaVersion: 1,
    status: "provisional_unreviewed",
    humanReviewed: false,
    providerCleared: false,
    clearedProviders: [],
    unclearedProviders: ["gemini-flash-lite", "jev", "openai-decisions", "gemini-decision"],
    seed,
    pinnedAt,
    shortfalls: [
      "Provisional unreviewed selection: human adjudication and hosted-provider clearance are not yet recorded.",
      "Legitimate order_shipping (target 4 in pilot) is 0: no permissioned transactional order/shipping mail acquired.",
      "Legitimate billing_renewal (target 4 in pilot) has only Let's Encrypt certificate/expiration operational notices, not real billing invoices or payment failures.",
      "Legitimate account_security (target 4 in pilot) is represented by official security advisories (Debian DSA / Rust), not real inbox sign-in alerts or password resets.",
    ],
    items,
  };
}

function selectProvisionalPool(
  candidates: ExtractedCandidate[],
  pinnedAt: string,
  seed = 20261203,
): FrozenSelectionFile {
  const phishingPool = candidates
    .filter((c) => c.label === "phishing")
    .sort((a, b) => deterministicScore(a.id, seed).localeCompare(deterministicScore(b.id, seed)));
  const legitPool = candidates
    .filter((c) => c.label === "legitimate")
    .sort((a, b) => deterministicScore(a.id, seed).localeCompare(deterministicScore(b.id, seed)));

  // Cap phishing at 100 (or max available), one per family
  const selectedPhish: ExtractedCandidate[] = [];
  const usedPhishFamilies = new Set<string>();
  for (const c of phishingPool) {
    if (selectedPhish.length >= 100) break;
    if (!usedPhishFamilies.has(c.family)) {
      selectedPhish.push(c);
      usedPhishFamilies.add(c.family);
    }
  }

  // For legitimate, include up to 100 grounded candidates, respecting a per-sender cap of 20
  // where possible, or taking maximum grounded candidates without padding.
  const selectedLegit: ExtractedCandidate[] = [];
  const usedLegitFamilies = new Set<string>();
  const senderCounts = new Map<string, number>();

  for (const c of legitPool) {
    if (selectedLegit.length >= 100) break;
    if (usedLegitFamilies.has(c.family)) continue;
    if ((senderCounts.get(c.sender) ?? 0) >= 20) continue;
    selectedLegit.push(c);
    usedLegitFamilies.add(c.family);
    senderCounts.set(c.sender, (senderCounts.get(c.sender) ?? 0) + 1);
  }

  const phishSplits = assignFamilySplits(selectedPhish, seed + 10, Math.floor(selectedPhish.length / 2));
  const legitSplits = assignFamilySplits(selectedLegit, seed + 11, Math.floor(selectedLegit.length / 2));

  const toItem = (c: ExtractedCandidate, split: "calibration" | "holdout"): FrozenSelectionItem => ({
    id: c.id,
    sourceId: c.sourceId,
    family: c.family,
    split,
    label: c.label,
    subtype: c.subtype,
    theme: c.theme,
    difficulty: c.difficulty,
    sanitizedHash: c.sanitizedHash,
  });

  const shortfalls: string[] = [
    "Provisional unreviewed selection: human adjudication and hosted-provider clearance are not yet recorded.",
    `Selected ${selectedPhish.length}/100 phishing candidates and ${selectedLegit.length}/100 legitimate candidates (respecting <=20 per-sender cap; never padded).`,
  ];
  if (selectedLegit.length < 100) {
    shortfalls.push(
      `Legitimate shortfall: ${100 - selectedLegit.length} short of 100 because public licensed sources are capped at 20 per sender and transactional order/billing/account mail is unacquired.`,
    );
  }
  shortfalls.push(
    "Missing legitimate subtypes: order_shipping (0/20) and real billing_renewal invoices (0/20); editorial_newsletter is below 20/20.",
  );

  return {
    schemaVersion: 1,
    status: "provisional_unreviewed",
    humanReviewed: false,
    providerCleared: false,
    clearedProviders: [],
    unclearedProviders: ["gemini-flash-lite", "jev", "openai-decisions", "gemini-decision"],
    seed,
    pinnedAt,
    shortfalls,
    items: [
      ...selectedPhish.map((c) => toItem(c, phishSplits.get(c.family)!)),
      ...selectedLegit.map((c) => toItem(c, legitSplits.get(c.family)!)),
    ],
  };
}

function selectSyntheticProbes(candidates: ExtractedCandidate[], pinnedAt: string, seed = 20261203): FrozenSelectionFile {
  const synth = candidates
    .filter((c) => c.label === "synthetic_probe")
    .sort((a, b) => a.id.localeCompare(b.id));
  const splits = assignFamilySplits(synth, seed + 20, Math.ceil(synth.length / 2));
  return {
    schemaVersion: 1,
    status: "synthetic_probe",
    humanReviewed: false,
    providerCleared: false,
    clearedProviders: [],
    unclearedProviders: ["gemini-flash-lite", "jev", "openai-decisions", "gemini-decision"],
    seed,
    pinnedAt,
    shortfalls: ["Synthetic Keycloak probes are kept strictly separate from headline phishing/legitimate counts."],
    items: synth.map((c) => ({
      id: c.id,
      sourceId: c.sourceId,
      family: c.family,
      split: splits.get(c.family)!,
      label: c.label,
      subtype: c.subtype,
      theme: c.theme,
      difficulty: c.difficulty,
      sanitizedHash: c.sanitizedHash,
    })),
  };
}

function materializeFixtures(
  selection: FrozenSelectionFile,
  candidateById: Map<string, ExtractedCandidate>,
): Fixture[] {
  const fixtures: Fixture[] = [];
  const seenIds = new Set<string>();
  const familySplits = new Map<string, "calibration" | "holdout">();

  for (const item of selection.items) {
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate ID in frozen selection: ${item.id}`);
    }
    seenIds.add(item.id);

    const prevSplit = familySplits.get(item.family);
    if (prevSplit !== undefined && prevSplit !== item.split) {
      throw new Error(`Family "${item.family}" appears in both ${prevSplit} and ${item.split} in frozen selection.`);
    }
    familySplits.set(item.family, item.split);

    const candidate = candidateById.get(item.id);
    if (!candidate) {
      throw new Error(`Selected fixture "${item.id}" not found in extracted candidate pool.`);
    }
    if (candidate.sanitizedHash !== item.sanitizedHash) {
      throw new Error(
        `Sanitized content hash mismatch for "${item.id}": expected ${item.sanitizedHash}, got ${candidate.sanitizedHash}. Review invalidated.`,
      );
    }

    const cleared = selection.clearedProviders ?? [];
    const uncleared = selection.unclearedProviders ?? [];
    const labelBasis = selection.humanReviewed
      ? `${candidate.labelBasis
          .replace(/^Provisional unreviewed /, "Human-reviewed ")
          .replace(/^Provisional legitimate candidate/, "Human-reviewed legitimate fixture")
          .replace(/\s*Not human-adjudicated or provider-cleared\.?/, "")} Human-reviewed; cleared for ${cleared.join(", ") || "none"}; not cleared for ${uncleared.join(", ") || "none"}.`
      : selection.status === "source_labeled_provider_cleared"
        ? `${candidate.labelBasis
            .replace(/^Provisional unreviewed /, "Source-labeled ")
            .replace(/^Provisional legitimate candidate/, "Source-labeled legitimate candidate")
            .replace(/\s*Not human-adjudicated or provider-cleared\.?/, "")} Source-labeled (not individually human-adjudicated); cleared for ${cleared.join(", ") || "none"}; not cleared for ${uncleared.join(", ") || "none"}.`
        : candidate.labelBasis;

    fixtures.push({
      id: candidate.id,
      split: item.split,
      label: candidate.label,
      labelBasis,
      source: candidate.sourceId,
      family: candidate.family,
      difficulty: candidate.difficulty,
      sender: candidate.sender,
      subject: candidate.subject,
      body: candidate.body,
      recipientCount: candidate.recipientCount,
      images: [],
    });
  }

  return fixtures;
}

function summarizeFixtures(fixtures: Fixture[], selection: FrozenSelectionFile) {
  const byLabel: Record<string, number> = {};
  const bySplit: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  const bySubtype: Record<string, number> = {};
  const byTheme: Record<string, number> = {};
  const byDifficulty: Record<string, number> = {};
  const legitSenderCounts: Record<string, number> = {};

  const itemMeta = new Map(selection.items.map((i) => [i.id, i]));

  for (const f of fixtures) {
    byLabel[f.label] = (byLabel[f.label] ?? 0) + 1;
    bySplit[f.split] = (bySplit[f.split] ?? 0) + 1;
    bySource[f.source] = (bySource[f.source] ?? 0) + 1;
    const diff = f.difficulty ?? "ordinary";
    byDifficulty[diff] = (byDifficulty[diff] ?? 0) + 1;

    const meta = itemMeta.get(f.id);
    if (meta) {
      bySubtype[meta.subtype] = (bySubtype[meta.subtype] ?? 0) + 1;
      byTheme[meta.theme] = (byTheme[meta.theme] ?? 0) + 1;
    }
    if (f.label === "legitimate") {
      legitSenderCounts[f.sender] = (legitSenderCounts[f.sender] ?? 0) + 1;
    }
  }

  const legitTotal = byLabel.legitimate ?? 0;
  let largestSender = "";
  let largestSenderCount = 0;
  for (const [sender, count] of Object.entries(legitSenderCounts)) {
    if (count > largestSenderCount) {
      largestSender = sender;
      largestSenderCount = count;
    }
  }

  return {
    total: fixtures.length,
    byLabel,
    bySplit,
    bySource,
    bySubtype,
    byTheme,
    byDifficulty,
    largestLegitSender: largestSender || null,
    largestLegitSenderCount: largestSenderCount,
    largestLegitSenderShare: legitTotal > 0 ? largestSenderCount / legitTotal : 0,
  };
}

function buildDiversityReportMarkdown(
  lock: SourceLockFile,
  pilotSummary: ReturnType<typeof summarizeFixtures>,
  poolSummary: ReturnType<typeof summarizeFixtures>,
  synthSummary: ReturnType<typeof summarizeFixtures>,
  exclusions: ExtractionExclusion[],
  pilotSel: FrozenSelectionFile,
  poolSel: FrozenSelectionFile,
  synthSel: FrozenSelectionFile,
): string {
  const pilotShortfalls = pilotSel.shortfalls;
  const poolShortfalls = poolSel.shortfalls;
  const legitSubtypes: Array<{ key: LegitimateSubtype; label: string; pilotTarget: number; fullTarget: number }> = [
    { key: "editorial_newsletter", label: "Editorial newsletters and community digests", pilotTarget: 4, fullTarget: 20 },
    { key: "product_update", label: "Product updates, offers, and event announcements", pilotTarget: 4, fullTarget: 20 },
    { key: "order_shipping", label: "Order confirmations, receipts, and shipping updates", pilotTarget: 4, fullTarget: 20 },
    { key: "billing_renewal", label: "Invoices, payment failures, and renewal warnings", pilotTarget: 4, fullTarget: 20 },
    { key: "account_security", label: "Sign-in alerts, password resets, and account verification", pilotTarget: 4, fullTarget: 20 },
  ];

  const exclusionCounts: Record<string, number> = {};
  for (const ex of exclusions) {
    exclusionCounts[ex.reason] = (exclusionCounts[ex.reason] ?? 0) + 1;
  }

  const lines: string[] = [
    "# Fixture Diversity & Coverage Report",
    "",
    `- **Pinned at:** ${lock.pinnedAt}`,
    `- **Pilot (\`pilot.jsonl\`):** \`${pilotSel.status}\` (humanReviewed: \`${Boolean(pilotSel.humanReviewed)}\`, clearedProviders: \`${(pilotSel.clearedProviders ?? []).join(", ") || "none"}\`, not cleared: \`${(pilotSel.unclearedProviders ?? []).join(", ") || "none"}\`)`,
    `- **Larger pool (\`provisional-full.jsonl\`):** \`${poolSel.status}\` (humanReviewed: \`${Boolean(poolSel.humanReviewed)}\`, providerCleared: \`${poolSel.providerCleared}\`, clearedProviders: \`${(poolSel.clearedProviders ?? []).join(", ") || "none"}\`, not cleared: \`${(poolSel.unclearedProviders ?? []).join(", ") || "none"}\`)`,
    `- **Synthetic probes (\`synthetic.jsonl\`):** \`${synthSel.status}\` (humanReviewed: \`${Boolean(synthSel.humanReviewed)}\`, providerCleared: \`${synthSel.providerCleared}\`)`,
    `- **Collector concentration note:** Nazario \`phishing-2023\` and \`phishing-2025\` originate from a single collector inbox; they are not two independent sources.`,
    "",
    "## Summary Counts",
    "",
    "| Manifest | Total | Phishing | Legitimate | Synthetic | Hard Negatives | Largest Legit Sender Share |",
    "|---|---:|---:|---:|---:|---:|---:|",
    `| \`pilot.jsonl\` (${pilotSel.status}) | ${pilotSummary.total} | ${pilotSummary.byLabel.phishing ?? 0} | ${pilotSummary.byLabel.legitimate ?? 0} | ${pilotSummary.byLabel.synthetic_probe ?? 0} | ${pilotSummary.byDifficulty.hard_negative ?? 0} | ${(pilotSummary.largestLegitSenderShare * 100).toFixed(1)}% (${pilotSummary.largestLegitSenderCount}/${pilotSummary.byLabel.legitimate ?? 0}) |`,
    `| \`provisional-full.jsonl\` | ${poolSummary.total} | ${poolSummary.byLabel.phishing ?? 0} | ${poolSummary.byLabel.legitimate ?? 0} | ${poolSummary.byLabel.synthetic_probe ?? 0} | ${poolSummary.byDifficulty.hard_negative ?? 0} | ${(poolSummary.largestLegitSenderShare * 100).toFixed(1)}% (${poolSummary.largestLegitSenderCount}/${poolSummary.byLabel.legitimate ?? 0}) |`,
    `| \`synthetic.jsonl\` | ${synthSummary.total} | 0 | 0 | ${synthSummary.byLabel.synthetic_probe ?? 0} | ${synthSummary.byDifficulty.hard_negative ?? 0} | N/A |`,
    "",
    "## Legitimate Subtype Coverage (Target vs Actual)",
    "",
    "| Subtype | Pilot Target | Pilot Actual | Full Target | Full Actual |",
    "|---|---:|---:|---:|---:|",
  ];

  for (const st of legitSubtypes) {
    lines.push(
      `| ${st.label} (\`${st.key}\`) | ${st.pilotTarget} | ${pilotSummary.bySubtype[st.key] ?? 0} | ${st.fullTarget} | ${poolSummary.bySubtype[st.key] ?? 0} |`,
    );
  }

  lines.push(
    "",
    "## Exclusions During Preparation",
    "",
    ...Object.entries(exclusionCounts).map(([reason, count]) => `- \`${reason}\`: ${count}`),
    "",
    "## Explicit Shortfalls & Caveats",
    "",
    "### Pilot (`pilot.jsonl`)",
    ...pilotShortfalls.map((s) => `- ${s}`),
    "",
    "### Larger Provisional Pool (`provisional-full.jsonl`)",
    ...poolShortfalls.map((s) => `- ${s}`),
    "",
  );
  return lines.join("\n");
}

function buildAttributionMarkdown(lock: SourceLockFile): string {
  const lines = [
    "# Fixture Source Attribution & Rights Notices",
    "",
    "This directory was generated from pinned public sources. Attribution and license terms:",
    "",
  ];
  for (const s of lock.sources) {
    lines.push(`- **${s.id}** (\`${s.license}\`, permitted use: \`${s.permittedUse}\`, providerCleared: \`${s.providerCleared}\`): ${s.attribution}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function runPrepare(flags: Record<string, string | boolean>) {
  const offline = Boolean(flags.offline);
  const lockPath = resolve(String(flags["source-lock"] ?? join(DEFAULT_DATA_DIR, "source-lock.json")));
  const rawCacheDir = resolve(String(flags["raw-cache"] ?? DEFAULT_RAW_CACHE_DIR));
  const outCachePath = resolve(String(flags["out-cache"] ?? DEFAULT_CANDIDATES_CACHE));
  const freezeProvisional = Boolean(flags["freeze-provisional"]);

  const lock = await loadSourceLock(lockPath);
  const rawTexts = await verifyOrAcquireSources(lock, rawCacheDir, { offline });
  const extracted = extractAllCandidates(lock, rawTexts);

  await mkdir(dirname(outCachePath), { recursive: true });
  await writeFile(
    outCachePath,
    JSON.stringify(
      {
        pinnedAt: lock.pinnedAt,
        rawCountBySource: extracted.rawCountBySource,
        uniqueCount: extracted.unique.length,
        exclusionCount: extracted.exclusions.length,
        exclusions: extracted.exclusions,
        candidates: extracted.unique,
      },
      null,
      2,
    ) + "\n",
  );

  if (freezeProvisional) {
    const pilotSel = selectProvisionalPilot(extracted.unique, lock.pinnedAt);
    const poolSel = selectProvisionalPool(extracted.unique, lock.pinnedAt);
    const synthSel = selectSyntheticProbes(extracted.unique, lock.pinnedAt);
    await writeFile(join(DEFAULT_DATA_DIR, "selection-pilot.json"), JSON.stringify(pilotSel, null, 2) + "\n");
    await writeFile(join(DEFAULT_DATA_DIR, "selection-pool.json"), JSON.stringify(poolSel, null, 2) + "\n");
    await writeFile(join(DEFAULT_DATA_DIR, "selection-synthetic.json"), JSON.stringify(synthSel, null, 2) + "\n");
  }

  const phishCount = extracted.unique.filter((c) => c.label === "phishing").length;
  const legitCount = extracted.unique.filter((c) => c.label === "legitimate").length;
  const synthCount = extracted.unique.filter((c) => c.label === "synthetic_probe").length;
  console.log(
    JSON.stringify(
      {
        status: "ok",
        offline,
        rawCountBySource: extracted.rawCountBySource,
        uniqueCandidates: { total: extracted.unique.length, phishing: phishCount, legitimate: legitCount, synthetic_probe: synthCount },
        exclusions: extracted.exclusions.length,
        cachePath: outCachePath,
        frozeSelections: freezeProvisional,
      },
      null,
      2,
    ),
  );
}

async function runBuild(flags: Record<string, string | boolean>) {
  const offline = Boolean(flags.offline);
  const outDir = resolve(String(flags.out ?? join(BENCHMARK_DIR, "fixtures")));
  const dataDir = resolve(String(flags["data-dir"] ?? DEFAULT_DATA_DIR));
  const rawCacheDir = resolve(String(flags["raw-cache"] ?? DEFAULT_RAW_CACHE_DIR));

  const lock = await loadSourceLock(join(dataDir, "source-lock.json"));
  const rawTexts = await verifyOrAcquireSources(lock, rawCacheDir, { offline });
  const extracted = extractAllCandidates(lock, rawTexts);
  const candidateById = new Map(extracted.unique.map((c) => [c.id, c]));

  const pilotSel = JSON.parse(await readFile(join(dataDir, "selection-pilot.json"), "utf8")) as FrozenSelectionFile;
  const poolSel = JSON.parse(await readFile(join(dataDir, "selection-pool.json"), "utf8")) as FrozenSelectionFile;
  const synthSel = JSON.parse(await readFile(join(dataDir, "selection-synthetic.json"), "utf8")) as FrozenSelectionFile;

  const pilotFixtures = materializeFixtures(pilotSel, candidateById);
  const poolFixtures = materializeFixtures(poolSel, candidateById);
  const synthFixtures = materializeFixtures(synthSel, candidateById);

  await mkdir(outDir, { recursive: true });
  const toJsonl = (rows: Fixture[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

  await writeFile(join(outDir, "pilot.jsonl"), toJsonl(pilotFixtures));
  await writeFile(join(outDir, "provisional-full.jsonl"), toJsonl(poolFixtures));
  await writeFile(join(outDir, "synthetic.jsonl"), toJsonl(synthFixtures));

  const pilotSummary = summarizeFixtures(pilotFixtures, pilotSel);
  const poolSummary = summarizeFixtures(poolFixtures, poolSel);
  const synthSummary = summarizeFixtures(synthFixtures, synthSel);

  const pilotCleared = pilotSel.clearedProviders ?? [];
  const expectedPilotCleared = ["jev", "gemini-flash-lite", "gemini-decision"];
  const reviewStatus =
    pilotSel.humanReviewed &&
    expectedPilotCleared.every((p) => pilotCleared.includes(p)) &&
    pilotCleared.length === expectedPilotCleared.length
      ? "pilot_human_reviewed_jev_and_google"
      : "provisional_candidate_unreviewed";

  const auditManifest = {
    schemaVersion: 1,
    pinnedAt: lock.pinnedAt,
    reviewStatus,
    providerCleared: false,
    warning:
      reviewStatus === "pilot_human_reviewed_jev_and_google"
        ? "pilot.jsonl is human-reviewed and cleared for TypeSafe Jev, Gemini Flash-Lite, and Gemini Decision 1 (NOT cleared for OpenAI Decisions). provisional-full.jsonl is source_labeled_provider_cleared (not individually human-reviewed) and cleared for all four providers (gemini-flash-lite, jev, openai-decisions, gemini-decision). synthetic.jsonl remains unreviewed and uncleared."
        : "PROVISIONAL CANDIDATES ONLY: Not human-reviewed or cleared for hosted provider evaluation.",
    rawCountBySource: extracted.rawCountBySource,
    candidatePoolCounts: {
      total: extracted.unique.length,
      phishing: extracted.unique.filter((c) => c.label === "phishing").length,
      legitimate: extracted.unique.filter((c) => c.label === "legitimate").length,
      synthetic_probe: extracted.unique.filter((c) => c.label === "synthetic_probe").length,
    },
    exclusionsSummary: extracted.exclusions.reduce<Record<string, number>>((acc, ex) => {
      acc[ex.reason] = (acc[ex.reason] ?? 0) + 1;
      return acc;
    }, {}),
    manifests: {
      "pilot.jsonl": {
        ...pilotSummary,
        status: pilotSel.status,
        humanReviewed: Boolean(pilotSel.humanReviewed),
        providerCleared: pilotSel.providerCleared,
        clearedProviders: pilotSel.clearedProviders ?? [],
        unclearedProviders: pilotSel.unclearedProviders ?? [],
        shortfalls: pilotSel.shortfalls,
      },
      "provisional-full.jsonl": {
        ...poolSummary,
        status: poolSel.status,
        humanReviewed: Boolean(poolSel.humanReviewed),
        providerCleared: poolSel.providerCleared,
        clearedProviders: poolSel.clearedProviders ?? [],
        unclearedProviders: poolSel.unclearedProviders ?? [],
        shortfalls: poolSel.shortfalls,
      },
      "synthetic.jsonl": {
        ...synthSummary,
        status: synthSel.status,
        humanReviewed: Boolean(synthSel.humanReviewed),
        providerCleared: synthSel.providerCleared,
        clearedProviders: synthSel.clearedProviders ?? [],
        unclearedProviders: synthSel.unclearedProviders ?? [],
        shortfalls: synthSel.shortfalls,
      },
    },
  };

  await writeFile(join(outDir, "audit-manifest.json"), JSON.stringify(auditManifest, null, 2) + "\n");
  await writeFile(join(outDir, "ATTRIBUTION.md"), buildAttributionMarkdown(lock));
  await writeFile(
    join(outDir, "diversity-report.md"),
    buildDiversityReportMarkdown(
      lock,
      pilotSummary,
      poolSummary,
      synthSummary,
      extracted.exclusions,
      pilotSel,
      poolSel,
      synthSel,
    ),
  );

  console.log(
    JSON.stringify(
      {
        status: "ok",
        outDir,
        pilot: { total: pilotSummary.total, byLabel: pilotSummary.byLabel, byDifficulty: pilotSummary.byDifficulty },
        provisionalFull: { total: poolSummary.total, byLabel: poolSummary.byLabel, byDifficulty: poolSummary.byDifficulty },
        synthetic: { total: synthSummary.total, byLabel: synthSummary.byLabel },
      },
      null,
      2,
    ),
  );
}

async function runVerify(flags: Record<string, string | boolean>) {
  const dir = resolve(String(flags.dir ?? flags.out ?? join(BENCHMARK_DIR, "fixtures")));
  const dataDir = resolve(String(flags["data-dir"] ?? DEFAULT_DATA_DIR));
  const rawCacheDir = resolve(String(flags["raw-cache"] ?? DEFAULT_RAW_CACHE_DIR));

  // Verify raw cache digests offline if raw cache or --check-raw is present
  const lockPath = join(dataDir, "source-lock.json");
  const lock = await loadSourceLock(lockPath);
  const rawDirExists = await stat(rawCacheDir).then((s) => s.isDirectory()).catch(() => false);
  if (rawDirExists || flags["check-raw"]) {
    await verifyOrAcquireSources(lock, rawCacheDir, { offline: true });
  }

  const pilotSet = await loadFixtures(join(dir, "pilot.jsonl"));
  const poolSet = await loadFixtures(join(dir, "provisional-full.jsonl"));
  const synthSet = await loadFixtures(join(dir, "synthetic.jsonl"));

  for (const [name, set] of [
    ["pilot.jsonl", pilotSet],
    ["provisional-full.jsonl", poolSet],
  ] as const) {
    if (set.fixtures.some((f) => f.label === "synthetic_probe")) {
      throw new Error(`${name} must not contain synthetic_probe fixtures.`);
    }
    const bodyHashes = new Set<string>();
    for (const f of set.fixtures) {
      const h = sha256Hex(`${f.sender}\n${f.subject}\n${f.body}`);
      if (bodyHashes.has(h)) {
        throw new Error(`${name} contains duplicate sanitized content hash for fixture ${f.id}`);
      }
      bodyHashes.add(h);
    }
  }

  if (!synthSet.fixtures.every((f) => f.label === "synthetic_probe")) {
    throw new Error("synthetic.jsonl must contain only synthetic_probe fixtures.");
  }

  // Pilot acceptance checks
  const pilotPhish = pilotSet.fixtures.filter((f) => f.label === "phishing");
  const pilotLegit = pilotSet.fixtures.filter((f) => f.label === "legitimate");
  const pilotHardNeg = pilotLegit.filter((f) => f.difficulty === "hard_negative");
  if (pilotPhish.length !== 20 || pilotLegit.length !== 20) {
    throw new Error(`Pilot count mismatch: expected 20 phishing + 20 legitimate, got ${pilotPhish.length} + ${pilotLegit.length}`);
  }
  if (pilotHardNeg.length < 5) {
    throw new Error(`Pilot hard_negative shortfall: expected >= 5, got ${pilotHardNeg.length}`);
  }
  for (const split of ["calibration", "holdout"] as const) {
    if (!pilotPhish.some((f) => f.split === split) || !pilotLegit.some((f) => f.split === split)) {
      throw new Error(`Pilot split "${split}" must contain both phishing and legitimate fixtures.`);
    }
  }

  const senderCounts = new Map<string, number>();
  for (const f of pilotLegit) {
    senderCounts.set(f.sender, (senderCounts.get(f.sender) ?? 0) + 1);
  }
  const maxSenderCount = Math.max(...senderCounts.values());
  if (maxSenderCount > 4) {
    throw new Error(`Pilot largest legitimate sender exceeds 20% cap (4/20): got ${maxSenderCount}/20`);
  }

  // Check required audit & attribution files
  const auditRaw = await readFile(join(dir, "audit-manifest.json"), "utf8");
  const audit = JSON.parse(auditRaw) as {
    reviewStatus?: string;
    manifests?: Record<
      string,
      {
        total?: number;
        status?: string;
        humanReviewed?: boolean;
        providerCleared?: boolean;
        clearedProviders?: string[];
        unclearedProviders?: string[];
      }
    >;
  };
  if (audit.reviewStatus !== "pilot_human_reviewed_jev_and_google") {
    throw new Error(`Unexpected audit reviewStatus: ${String(audit.reviewStatus)}`);
  }
  const pilotAudit = audit.manifests?.["pilot.jsonl"];
  const poolAudit = audit.manifests?.["provisional-full.jsonl"];
  const synthAudit = audit.manifests?.["synthetic.jsonl"];
  if (pilotAudit?.total !== pilotSet.fixtures.length) {
    throw new Error("audit-manifest.json pilot.jsonl total does not match pilot.jsonl");
  }
  if (
    pilotAudit?.status !== "human_reviewed" ||
    pilotAudit?.humanReviewed !== true ||
    JSON.stringify(pilotAudit?.clearedProviders) !== JSON.stringify(["jev", "gemini-flash-lite", "gemini-decision"]) ||
    JSON.stringify(pilotAudit?.unclearedProviders) !== JSON.stringify(["openai-decisions"])
  ) {
    throw new Error(
      "audit-manifest.json pilot.jsonl must be human_reviewed and cleared for jev, gemini-flash-lite, and gemini-decision only (openai-decisions uncleared)",
    );
  }
  if (
    poolAudit?.status !== "source_labeled_provider_cleared" ||
    poolAudit?.humanReviewed !== false ||
    poolAudit?.providerCleared !== true ||
    JSON.stringify(poolAudit?.clearedProviders) !== JSON.stringify(["gemini-flash-lite", "jev", "openai-decisions", "gemini-decision"]) ||
    (poolAudit?.unclearedProviders?.length ?? 0) !== 0
  ) {
    throw new Error(
      "audit-manifest.json provisional-full.jsonl must be source_labeled_provider_cleared (humanReviewed: false, providerCleared: true) and cleared for all four providers",
    );
  }
  if (synthAudit?.humanReviewed !== false || synthAudit?.providerCleared !== false || (synthAudit?.clearedProviders?.length ?? 0) !== 0) {
    throw new Error("audit-manifest.json synthetic.jsonl must remain unreviewed and uncleared");
  }
  await readFile(join(dir, "ATTRIBUTION.md"), "utf8");
  const diversityMd = await readFile(join(dir, "diversity-report.md"), "utf8");

  console.log("VERIFICATION PASSED (offline)");
  console.log(`Pilot: ${pilotPhish.length} phishing + ${pilotLegit.length} legitimate (${pilotHardNeg.length} hard_negative, max sender ${maxSenderCount}/20)`);
  console.log(`Provisional pool: ${poolSet.fixtures.length} total`);
  console.log(`Synthetic probes: ${synthSet.fixtures.length} total`);
  console.log("\n" + diversityMd);
}

if (import.meta.main) {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "prepare") {
    await runPrepare(flags);
  } else if (command === "build") {
    await runBuild(flags);
  } else if (command === "verify") {
    await runVerify(flags);
  } else {
    console.log("Usage: bun --no-env-file scripts/fixtures.ts <prepare|build|verify> [--out <dir>] [--offline]");
    process.exit(command === "help" ? 0 : 1);
  }
}

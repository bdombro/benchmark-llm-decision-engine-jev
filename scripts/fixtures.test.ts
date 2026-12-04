import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadFixtures } from "../src/fixtures";
import { parseMimeMessage, splitMbox } from "./mime";
import { htmlToSanitizedText, sanitizeSender, sanitizeTextContent } from "./sanitize";
import { loadSourceLock, verifyOrAcquireSources } from "./fixtures";
import { extractFromSource, type SourceLockEntry } from "./sources";

const BENCHMARK_DIR = resolve(import.meta.dir, "..");

describe("fixture acquisition and sanitization pipeline", () => {
  test("decodes RFC 2047 subjects, quoted-printable, base64, and keeps one copy of multipart/alternative", () => {
    const rawMbox = [
      "From sender@example.test Thu Dec  3 10:00:00 2026",
      "From: =?UTF-8?B?VGVzdCBTZW5kZXI=?= <sender@example.test>",
      "To: victim@monkey.org",
      "Subject: =?UTF-8?Q?Urgent:_Account_Verification?=",
      "MIME-Version: 1.0",
      'Content-Type: multipart/alternative; boundary="bnd1"',
      "",
      "--bnd1",
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Hello=20world=2C=20please=20verify=20your=20account.",
      "--bnd1",
      'Content-Type: text/html; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
      "",
      btoa("<p>HTML duplicate alternative that must not be emitted twice</p>"),
      "--bnd1--",
      "",
    ].join("\n");

    const envelopes = splitMbox(rawMbox);
    expect(envelopes).toHaveLength(1);
    const parsed = parseMimeMessage(envelopes[0]!);
    expect(parsed.subject).toBe("Urgent: Account Verification");
    expect(parsed.fromRaw).toBe("Test Sender <sender@example.test>");
    expect(parsed.textBody).toContain("Hello world, please verify your account.");
    expect(parsed.htmlBody).toBe("");
  });

  test("excludes image-only messages with insufficient text", () => {
    const rawMbox = [
      "From sender@example.test Thu Dec  3 10:00:00 2026",
      "From: Sender <sender@example.test>",
      "Subject: Scan",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="imgbnd"',
      "",
      "--imgbnd",
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw0KGgo=",
      "--imgbnd--",
      "",
    ].join("\n");

    const dummyEntry: SourceLockEntry = {
      id: "test-mbox",
      url: "https://example.test/mbox",
      allowedHosts: ["example.test"],
      localFile: "test.mbox",
      format: "mbox",
      bytes: rawMbox.length,
      sha256: "0".repeat(64),
      license: "CC-BY-4.0",
      attribution: "test",
      permittedUse: "phishing_candidate",
      collectorGroup: "test",
      providerCleared: false,
      humanReviewed: false,
    };
    const res = extractFromSource(dummyEntry, rawMbox);
    expect(res.candidates).toHaveLength(0);
    expect(res.exclusions).toHaveLength(1);
    expect(res.exclusions[0]?.reason).toBe("empty_or_image_only");
  });

  test("sanitizes recipient/collector addresses, tracking tokens, and preserves domain mismatch evidence inertly", () => {
    const html = `<p>Dear user@private.test and jose@monkey.org, click <a href="https://evil-phish.example/login?utm_source=camp&token=secret1234567890abcdef">https://paypal.com/verify</a></p>`;
    const text = sanitizeTextContent(htmlToSanitizedText(html), {
      recipientEmails: ["user@private.test"],
    });

    expect(text).not.toContain("https://");
    expect(text).not.toContain("http://");
    expect(text).not.toContain("user@private.test");
    expect(text).not.toContain("jose@monkey.org");
    expect(text).not.toContain("secret1234567890abcdef");
    expect(text).toContain("[RECIPIENT_EMAIL]");
    expect(text).toContain("[COLLECTOR_EMAIL]");
    expect(text).toContain("paypal.com/verify");
    expect(text).toContain("evil-phish.example/login");
    expect(sanitizeSender("jose@monkey.org")).toContain("redacted.invalid");
  });

  test("fails on SHA-256 digest mismatch and missing offline artifact", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "lock-scratch-"));
    try {
      const lock = await loadSourceLock(join(BENCHMARK_DIR, "data", "source-lock.json"));
      const singleLock = { ...lock, sources: [lock.sources[2]!] }; // debian-dpn-2023-01

      await expect(verifyOrAcquireSources(singleLock, scratch, { offline: true })).rejects.toThrow(
        "Offline mode: missing cached artifact",
      );

      await writeFile(join(scratch, singleLock.sources[0]!.localFile), "tampered content");
      await expect(verifyOrAcquireSources(singleLock, scratch, { offline: true })).rejects.toThrow(
        /Byte-length mismatch|SHA-256 digest mismatch/,
      );
    } finally {
      await rm(scratch, { recursive: true });
    }
  });

  test("two identical offline builds produce identical outputs and pass loadFixtures without synthetic mixing", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "build-scratch-"));
    try {
      const out1 = join(scratch, "out1");
      const out2 = join(scratch, "out2");

      const r1 = Bun.spawnSync(
        ["bun", "--no-env-file", join(BENCHMARK_DIR, "scripts", "fixtures.ts"), "build", "--out", out1, "--offline"],
        { cwd: BENCHMARK_DIR },
      );
      expect(r1.exitCode).toBe(0);

      const r2 = Bun.spawnSync(
        ["bun", "--no-env-file", join(BENCHMARK_DIR, "scripts", "fixtures.ts"), "build", "--out", out2, "--offline"],
        { cwd: BENCHMARK_DIR },
      );
      expect(r2.exitCode).toBe(0);

      for (const file of ["pilot.jsonl", "provisional-full.jsonl", "synthetic.jsonl", "audit-manifest.json", "ATTRIBUTION.md", "diversity-report.md"]) {
        const b1 = await readFile(join(out1, file), "utf8");
        const b2 = await readFile(join(out2, file), "utf8");
        expect(b1).toBe(b2);
      }

      const pilot = await loadFixtures(join(out1, "pilot.jsonl"));
      expect(pilot.fixtures).toHaveLength(40);
      expect(pilot.fixtures.some((f) => f.label === "synthetic_probe")).toBe(false);
      expect(pilot.fixtures.filter((f) => f.label === "legitimate" && f.difficulty === "hard_negative").length).toBeGreaterThanOrEqual(5);

      const synth = await loadFixtures(join(out1, "synthetic.jsonl"));
      expect(synth.fixtures.every((f) => f.label === "synthetic_probe")).toBe(true);

      expect(pilot.fixtures.every((f) => f.labelBasis.includes("Human-reviewed") && f.labelBasis.includes("cleared for jev, gemini-flash-lite, gemini-decision"))).toBe(true);
      const pool = await loadFixtures(join(out1, "provisional-full.jsonl"));
      expect(pool.fixtures).toHaveLength(182);
      expect(pool.fixtures.some((f) => f.labelBasis.includes("Human-reviewed"))).toBe(false);
      expect(pool.fixtures.every((f) => f.labelBasis.includes("Source-labeled (not individually human-adjudicated)") && f.labelBasis.includes("cleared for gemini-flash-lite, jev, openai-decisions, gemini-decision"))).toBe(true);
      expect(synth.fixtures.every((f) => f.labelBasis.includes("Unreviewed and not provider-cleared"))).toBe(true);

      const audit = JSON.parse(await readFile(join(out1, "audit-manifest.json"), "utf8")) as {
        reviewStatus: string;
        manifests: Record<
          string,
          {
            status: string;
            humanReviewed: boolean;
            providerCleared: boolean;
            clearedProviders: string[];
            unclearedProviders: string[];
          }
        >;
      };
      expect(audit.reviewStatus).toBe("pilot_human_reviewed_jev_and_google");
      expect(audit.manifests["pilot.jsonl"]?.status).toBe("human_reviewed");
      expect(audit.manifests["pilot.jsonl"]?.humanReviewed).toBe(true);
      expect(audit.manifests["pilot.jsonl"]?.clearedProviders).toEqual(["jev", "gemini-flash-lite", "gemini-decision"]);
      expect(audit.manifests["pilot.jsonl"]?.unclearedProviders).toEqual([
        "openai-decisions",
      ]);
      expect(audit.manifests["provisional-full.jsonl"]?.status).toBe("source_labeled_provider_cleared");
      expect(audit.manifests["provisional-full.jsonl"]?.humanReviewed).toBe(false);
      expect(audit.manifests["provisional-full.jsonl"]?.providerCleared).toBe(true);
      expect(audit.manifests["provisional-full.jsonl"]?.clearedProviders).toEqual([
        "gemini-flash-lite",
        "jev",
        "openai-decisions",
        "gemini-decision",
      ]);
      expect(audit.manifests["provisional-full.jsonl"]?.unclearedProviders).toEqual([]);
      expect(audit.manifests["synthetic.jsonl"]?.humanReviewed).toBe(false);
      expect(audit.manifests["synthetic.jsonl"]?.providerCleared).toBe(false);
      expect(audit.manifests["synthetic.jsonl"]?.clearedProviders).toEqual([]);

      const verifyRes = Bun.spawnSync(
        ["bun", "--no-env-file", join(BENCHMARK_DIR, "scripts", "fixtures.ts"), "verify", "--dir", out1],
        { cwd: BENCHMARK_DIR },
      );
      expect(verifyRes.exitCode).toBe(0);

      // Corrupting duplicate ID in a copy fails verify
      const outBad = join(scratch, "out-bad");
      await cp(out1, outBad, { recursive: true });
      const lines = (await readFile(join(outBad, "pilot.jsonl"), "utf8")).trim().split("\n");
      const first = JSON.parse(lines[0]!) as { id: string };
      const second = JSON.parse(lines[1]!) as { id: string };
      second.id = first.id;
      lines[1] = JSON.stringify(second);
      await writeFile(join(outBad, "pilot.jsonl"), lines.join("\n") + "\n");

      const badVerify = Bun.spawnSync(
        ["bun", "--no-env-file", join(BENCHMARK_DIR, "scripts", "fixtures.ts"), "verify", "--dir", outBad],
        { cwd: BENCHMARK_DIR },
      );
      expect(badVerify.exitCode).not.toBe(0);
    } finally {
      await rm(scratch, { recursive: true });
    }
  });
});

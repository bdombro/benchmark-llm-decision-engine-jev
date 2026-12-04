import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  REPORT_BEGIN_MARKER,
  REPORT_END_MARKER,
  buildReport,
  calibrateThreshold,
  combineBaselineRun,
  loadRun,
  renderMetricsYaml,
  renderReport,
  syncReportIntoReadme,
} from "./report";
import { shuffle, toCompactResultRecord, writeRunYaml } from "./runner";
import { BASELINE_ID, PROVIDER_IDS, type ProviderId, type ResultRow, type RunMetadata } from "./types";

const providers: ProviderId[] = [...PROVIDER_IDS];
const metadata: RunMetadata = {
  runId: "synthetic-run",
  startedAt: "2026-12-03T00:00:00Z",
  seed: 7,
  fixtureFile: "fixtures.json",
  fixtureCount: 4,
  providers: providers.map((id) => ({ id, model: id, transport: "synthetic-test" })),
};

describe("saved-row analysis", () => {
  test("combines carried-forward Flash-Lite with challenger-only rows", () => {
    const fixtureIds = ["calibration-legitimate", "calibration-phishing"];
    const baseline = {
      metadata: {
        ...metadata,
        fixtureCount: 2,
        providers: metadata.providers.filter((provider) => provider.id === BASELINE_ID),
      },
      rows: [
        row(fixtureIds[0]!, BASELINE_ID, "calibration", "legitimate", 10),
        row(fixtureIds[1]!, BASELINE_ID, "calibration", "phishing", 90),
      ],
    };
    const challenger = {
      metadata: {
        ...metadata,
        runId: "trial2",
        variant: "trial2" as const,
        fixtureCount: 2,
        providers: metadata.providers.filter((provider) => provider.id !== BASELINE_ID),
      },
      rows: [
        ...["jev", "openai-decisions", "gemini-decision"].flatMap((provider) =>
          [
            { ...row(fixtureIds[0]!, provider as ProviderId, "calibration", "legitimate", 0.1), runId: "trial2" },
            { ...row(fixtureIds[1]!, provider as ProviderId, "calibration", "phishing", 0.9), runId: "trial2" },
          ],
        ),
      ],
    };
    const combined = combineBaselineRun(baseline, challenger);
    expect(combined.rows).toHaveLength(8);
    expect(combined.metadata.providers.map((provider) => provider.id)).toEqual([...PROVIDER_IDS]);
    expect(combined.metadata.variant).toBe("trial2");
    expect(buildReport(combined.metadata, combined.rows).baselineCalibrationFpr.value).toBe(0);
  });

  test("selects a challenger threshold at no greater calibration false-positive rate", () => {
    const rows = [
      row("c-1", "jev", "calibration", "legitimate", 0.8),
      row("c-2", "jev", "calibration", "legitimate", 0.2),
      row("c-3", "jev", "calibration", "phishing", 0.9),
      row("c-4", "jev", "calibration", "phishing", 0.1),
      row("base-1", BASELINE_ID, "calibration", "legitimate", 20),
      row("base-2", BASELINE_ID, "calibration", "legitimate", 80),
    ];
    expect(calibrateThreshold(rows, "jev", 0.5)).toBe(0.9);
  });

  test("calibrates challengers from inclusive score >= 70 on the Flash-Lite baseline", () => {
    const sparseMetadata: RunMetadata = {
      ...metadata,
      fixtureCount: 6,
      providers: metadata.providers.slice(0, 2),
    };
    const rows: ResultRow[] = [
      row("c-legit-1", BASELINE_ID, "calibration", "legitimate", 69),
      row("c-legit-2", BASELINE_ID, "calibration", "legitimate", 70),
      row("c-phish-1", BASELINE_ID, "calibration", "phishing", 70),
      row("c-phish-2", BASELINE_ID, "calibration", "phishing", 90),
      row("h-legit", BASELINE_ID, "holdout", "legitimate", 70),
      row("h-phish", BASELINE_ID, "holdout", "phishing", 70),
      row("c-legit-1", "jev", "calibration", "legitimate", 0.3),
      row("c-legit-2", "jev", "calibration", "legitimate", 0.8),
      row("c-phish-1", "jev", "calibration", "phishing", 0.4),
      row("c-phish-2", "jev", "calibration", "phishing", 0.9),
      row("h-legit", "jev", "holdout", "legitimate", 0.3),
      row("h-phish", "jev", "holdout", "phishing", 0.4),
    ];
    const report = buildReport(sparseMetadata, rows);
    expect(report.baselineCalibrationFpr.numerator).toBe(1);
    expect(report.baselineCalibrationFpr.denominator).toBe(2);
    expect(report.baselineCalibrationFpr.value).toBe(0.5);

    const flashLite = report.providers.find((item) => item.provider === BASELINE_ID);
    const jev = report.providers.find((item) => item.provider === "jev");
    expect(flashLite?.threshold).toBe(70);
    expect(flashLite?.falsePositiveRate).toMatchObject({ numerator: 2, denominator: 3 });
    expect(flashLite?.phishingRecall).toMatchObject({ numerator: 3, denominator: 3 });
    expect(jev?.threshold).toBe(0.4);
    expect(jev?.phishingRecall).toMatchObject({ numerator: 3, denominator: 3 });
    expect(jev?.falsePositiveRate).toMatchObject({ numerator: 1, denominator: 3 });
    expect(report.disagreements).toEqual([{ fixtureId: "h-legit", provider: "jev" }]);
  });

  test("reports full-run accuracy and separately labels holdout disagreements", () => {
    const rows: ResultRow[] = [];
    for (const [fixtureId, split, label] of [
      ["calibration-legitimate", "calibration", "legitimate"],
      ["calibration-phishing", "calibration", "phishing"],
      ["holdout-legitimate", "holdout", "legitimate"],
      ["holdout-phishing", "holdout", "phishing"],
    ] as const) {
      for (const provider of providers) {
        const scale = provider === BASELINE_ID ? 100 : 1;
        let score = label === "phishing" ? 0.9 * scale : 0.1 * scale;
        if (fixtureId === "holdout-phishing" && provider === "jev") score = 0.1 * scale;
        if (fixtureId === "holdout-legitimate" && provider === "jev") score = 0.9 * scale;
        const result = row(fixtureId, provider, split, label, score);
        if (label === "legitimate") result.difficulty = "hard_negative";
        rows.push(result);
      }
    }
    const report = buildReport(metadata, rows);
    const rendered = renderReport(report);
    expect(rendered).toContain("Flash-Lite calibration FPR at >=70");
    expect(rendered).toContain("Headline results");
    expect(rendered).toContain("Paired Δ ms");
    expect(rendered).toContain("Same-email disagreements (holdout only)");
    expect(rendered).toContain("<details>");
    expect(rendered).not.toContain("Secondary labels");
    expect(rendered).not.toContain("Scale research only");
    expect(rendered).toContain(BASELINE_ID);
    expect(rendered).toContain("Limitations");
    expect(rendered).toContain("| 1/1 (50.0%) | 1/1 (50.0%) | 1/2 |");
    expect(report.disagreements.length).toBeGreaterThan(0);
  });

  test("leaves threshold-dependent metrics unavailable without both calibration classes", () => {
    const rows = [
      row("c-legit", BASELINE_ID, "calibration", "legitimate", 80),
      row("c-phish", BASELINE_ID, "calibration", "phishing", 90),
      row("c-challenge", "jev", "calibration", "legitimate", 0.9),
    ];
    const sparseMetadata = { ...metadata, fixtureCount: 2, providers: metadata.providers.slice(0, 2) };
    const report = buildReport(sparseMetadata, rows);
    const jev = report.providers.find((provider) => provider.provider === "jev");
    expect(jev?.threshold).toBeNull();
    expect(jev?.phishingRecall.value).toBeNull();
    expect(renderReport(report)).toContain("| jev | jev | unavailable |");
  });

  test("does not calibrate challengers without a Flash-Lite legitimate calibration rate", () => {
    const rows = [
      row("c-baseline-phish", BASELINE_ID, "calibration", "phishing", 90),
      row("c-baseline-phish", "jev", "calibration", "phishing", 0.9),
      row("c-jev-legit", "jev", "calibration", "legitimate", 0.1),
    ];
    const report = buildReport({ ...metadata, fixtureCount: 2, providers: metadata.providers.slice(0, 2) }, rows);
    expect(report.baselineCalibrationFpr.value).toBeNull();
    expect(report.providers.find((provider) => provider.provider === "jev")?.threshold).toBeNull();
  });

  test("cost and latency cover the full run, including a conventional paired median", () => {
    const sparseProviders = metadata.providers.slice(0, 2);
    const rows: ResultRow[] = [];
    const fixtureDefinitions = [
      ["calibration-legitimate", "calibration", "legitimate", 101],
      ["calibration-phishing", "calibration", "phishing", 103],
      ["holdout-legitimate", "holdout", "legitimate", 105],
      ["holdout-phishing", "holdout", "phishing", 107],
    ] as const;
    for (const [fixtureId, split, label, challengerElapsed] of fixtureDefinitions) {
      const baseline = row(
        fixtureId,
        BASELINE_ID,
        split,
        label,
        label === "phishing" ? 90 : 10,
      );
      baseline.elapsedMs = 100;
      const challenger = row(
        fixtureId,
        "jev",
        split,
        label,
        label === "phishing" ? 0.9 : 0.1,
      );
      challenger.elapsedMs = challengerElapsed;
      challenger.cost.usd = split === "calibration" ? 0.01 : 0.02;
      rows.push(baseline, challenger);
    }
    const report = buildReport({ ...metadata, providers: sparseProviders }, rows);
    const jev = report.providers.find((provider) => provider.provider === "jev");
    expect(jev?.pairedMedianDeltaMs).toBe(4);
    expect(jev?.estimatedCostUsd).toBeCloseTo(0.06);
    expect(jev?.p95Ms).toBe(107);
  });

  test("does not turn unknown cost into zero", () => {
    const rows = [
      row("c-legit", BASELINE_ID, "calibration", "legitimate", 10),
      row("c-phish", BASELINE_ID, "calibration", "phishing", 90),
      row("c-legit", "jev", "calibration", "legitimate", 0.1),
      row("c-phish", "jev", "calibration", "phishing", 0.9),
    ];
    const unknown = rows.find((result) => result.provider === "jev")!;
    unknown.cost = { kind: "unavailable", usd: null, price: null, reason: "synthetic unknown" };
    const report = buildReport({ ...metadata, fixtureCount: 2, providers: metadata.providers.slice(0, 2) }, rows);
    const jev = report.providers.find((provider) => provider.provider === "jev");
    expect(jev?.estimatedCostUsd).toBeNull();
    expect(jev?.costPerThousandUsd).toBeNull();
    expect(jev?.unknownCostRows).toBe(1);
  });

  test("rejects truncated and duplicate saved result rows", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "report-run-scratch-"));
    try {
      const fixtureList = [
        ["calibration-legitimate", "calibration", "legitimate"],
        ["calibration-phishing", "calibration", "phishing"],
        ["holdout-legitimate", "holdout", "legitimate"],
        ["holdout-phishing", "holdout", "phishing"],
      ] as const;
      await writeFile(
        join(scratch, "fixtures.json"),
        JSON.stringify(
          fixtureList.map(([id, split, label]) => ({
            id,
            split,
            label,
            labelBasis: "synthetic",
            source: "synthetic",
            family: id,
            sender: "Test <test@example.test>",
            subject: "Hello",
            body: "Body",
            recipientCount: 1,
            images: [],
          })),
        ),
      );
      const rows: ResultRow[] = [];
      for (const [fixtureId, split, label] of fixtureList) {
        for (const provider of providers) {
          rows.push(row(fixtureId, provider, split, label, 0.5));
        }
      }
      const dupDir = join(scratch, "dup");
      await writeRunYaml(join(dupDir, "run.yaml"), { ...metadata, fixtureFile: "../fixtures.json" });
      const duplicatePath = join(dupDir, "results.jsonl");
      await writeFile(
        duplicatePath,
        [
          ...rows.slice(0, 15).map((result) => JSON.stringify(toCompactResultRecord(result))),
          JSON.stringify(toCompactResultRecord(rows[14]!)),
        ].join("\n") + "\n",
      );
      await expect(loadRun(duplicatePath)).rejects.toThrow("Duplicate saved row");

      const truncDir = join(scratch, "trunc");
      await writeRunYaml(join(truncDir, "run.yaml"), { ...metadata, fixtureFile: "../fixtures.json" });
      const truncatedPath = join(truncDir, "results.jsonl");
      await writeFile(
        truncatedPath,
        rows.slice(0, 15).map((result) => JSON.stringify(toCompactResultRecord(result))).join("\n") + "\n",
      );
      await expect(loadRun(truncatedPath)).rejects.toThrow("truncated or incomplete");
    } finally {
      await rm(scratch, { recursive: true });
    }
  });

  test("shuffle is stable for the recorded seed", () => {
    expect(shuffle(["a", "b", "c", "d"], 123)).toEqual(shuffle(["a", "b", "c", "d"], 123));
    expect(shuffle(["a", "b", "c", "d"], 123)).not.toEqual(["a", "b", "c", "d"]);
  });

  test("permits a Jev-only run and reports missing Flash-Lite calibration without fabricating baseline", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "report-jev-only-"));
    try {
      const fixtureList = [
        ["calibration-legitimate", "calibration", "legitimate"],
        ["calibration-phishing", "calibration", "phishing"],
        ["holdout-legitimate", "holdout", "legitimate"],
        ["holdout-phishing", "holdout", "phishing"],
      ] as const;
      await writeFile(
        join(scratch, "fixtures.json"),
        JSON.stringify(
          fixtureList.map(([id, split, label]) => ({
            id,
            split,
            label,
            labelBasis: "synthetic",
            source: "synthetic",
            family: id,
            sender: "Test <test@example.test>",
            subject: "Hello",
            body: "Body",
            recipientCount: 1,
            images: [],
          })),
        ),
      );
      const jevMetadata: RunMetadata = {
        ...metadata,
        fixtureFile: "../fixtures.json",
        providers: [{ id: "jev", model: "jev-1.14.0", transport: "https://api.typesafe.ai/v1/systemone" }],
      };
      const jevRows: ResultRow[] = [
        row("calibration-legitimate", "jev", "calibration", "legitimate", 0.1),
        row("calibration-phishing", "jev", "calibration", "phishing", 0.9),
        row("holdout-legitimate", "jev", "holdout", "legitimate", 0.2),
        row("holdout-phishing", "jev", "holdout", "phishing", 0.8),
      ];
      const okDir = join(scratch, "ok");
      await writeRunYaml(join(okDir, "run.yaml"), jevMetadata);
      const runPath = join(okDir, "results.jsonl");
      await writeFile(
        runPath,
        jevRows.map((result) => JSON.stringify(toCompactResultRecord(result))).join("\n") + "\n",
      );

      const loaded = await loadRun(runPath);
      const report = buildReport(loaded.metadata, loaded.rows);
      expect(report.baselineCalibrationFpr.value).toBeNull();
      expect(report.providers).toHaveLength(1);
      const jev = report.providers[0]!;
      expect(jev.provider).toBe("jev");
      expect(jev.threshold).toBeNull();
      expect(jev.coverage.numerator).toBe(4);
      expect(jev.coverage.denominator).toBe(4);
      expect(jev.phishingRecall.value).toBeNull();
      expect(jev.falsePositiveRate.value).toBeNull();
      expect(jev.pairedMedianDeltaMs).toBeNull();
      expect(jev.p50Ms).not.toBeNull();
      expect(jev.estimatedCostUsd).toBeCloseTo(0.00004);

      const metricsYaml = renderMetricsYaml(report);
      expect(metricsYaml).toContain("coverage: 4/4");
      expect(metricsYaml).toContain("threshold: null");
      expect(metricsYaml).toContain("estimatedCostUsd: 0.00004");

      const rendered = renderReport(report);
      expect(rendered).toContain("cannot be calibrated against missing Flash-Lite");
      expect(rendered).toContain("Unavailable: Flash-Lite baseline was not included in this run");
      expect(rendered).toContain("| jev | jev-1.14.0 | unavailable | 4/4 (100.0%) | n/a | n/a |");

      const truncDir = join(scratch, "trunc");
      await writeRunYaml(join(truncDir, "run.yaml"), jevMetadata);
      const truncatedPath = join(truncDir, "results.jsonl");
      await writeFile(
        truncatedPath,
        jevRows.slice(0, 3).map((result) => JSON.stringify(toCompactResultRecord(result))).join("\n") + "\n",
      );
      await expect(loadRun(truncatedPath)).rejects.toThrow("truncated or incomplete");
    } finally {
      await rm(scratch, { recursive: true });
    }
  });

  test("renders Deltas vs. baseline table when baseline is provided", () => {
    const baseMeta: RunMetadata = {
      ...metadata,
      runId: "base-run",
      variant: "trial1",
      fixtureCount: 2,
      providers: metadata.providers.slice(0, 2),
    };
    const baseRows: ResultRow[] = [
      row("c-legit", BASELINE_ID, "calibration", "legitimate", 10),
      row("c-phish", BASELINE_ID, "calibration", "phishing", 90),
      { ...row("c-legit", "jev", "calibration", "legitimate", 0.1), elapsedMs: 200 },
      { ...row("c-phish", "jev", "calibration", "phishing", 0.4), elapsedMs: 200 },
    ];
    const challMeta: RunMetadata = {
      ...metadata,
      runId: "chall-run",
      variant: "trial2",
      fixtureCount: 2,
      providers: metadata.providers.slice(0, 2),
    };
    const challRows: ResultRow[] = [
      row("c-legit", BASELINE_ID, "calibration", "legitimate", 10),
      row("c-phish", BASELINE_ID, "calibration", "phishing", 90),
      { ...row("c-legit", "jev", "calibration", "legitimate", 0.1), elapsedMs: 150 },
      { ...row("c-phish", "jev", "calibration", "phishing", 0.9), elapsedMs: 150 },
    ];
    const baseReport = buildReport(baseMeta, baseRows);
    const challReport = buildReport(challMeta, challRows);
    const rendered = renderReport(challReport, { baseline: baseReport });
    expect(rendered).toContain("### Deltas vs. baseline (`base-run`)");
    expect(rendered).toContain("| jev | 0 (0 -> 0) | 0 (0 -> 0) | -50.00 | -50.00 | $0.0000 |");
  });

  test("syncReportIntoReadme handles new files, marker updates, narrative preservation, and missing markers", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "sync-readme-"));
    try {
      const newReadme = join(scratch, "new/README.md");
      expect(await syncReportIntoReadme(newReadme, "## Generated\nBody\n")).toBe("wrote");
      const created = await readFile(newReadme, "utf8");
      expect(created).toBe(`${REPORT_BEGIN_MARKER}\n## Generated\nBody\n${REPORT_END_MARKER}\n`);

      // Existing file with markers: skipped when updateExisting is false/omitted.
      expect(await syncReportIntoReadme(newReadme, "## Updated\nNew\n")).toBe("skipped");
      expect(await readFile(newReadme, "utf8")).toBe(created);

      // Existing file with hand-written narrative outside markers: preserved on updateExisting: true.
      await writeFile(
        newReadme,
        `# Hand Title\n\nKeep this intro.\n\n${REPORT_BEGIN_MARKER}\nold stuff\n${REPORT_END_MARKER}\n\nKeep this footer.\n`,
      );
      expect(
        await syncReportIntoReadme(newReadme, "## Fresh\nMetrics\n", { updateExisting: true }),
      ).toBe("updated");
      expect(await readFile(newReadme, "utf8")).toBe(
        `# Hand Title\n\nKeep this intro.\n\n${REPORT_BEGIN_MARKER}\n## Fresh\nMetrics\n${REPORT_END_MARKER}\n\nKeep this footer.\n`,
      );

      // Existing file without markers: skipped when updateExisting is false, throws when true.
      const noMarkerPath = join(scratch, "README.md");
      await writeFile(noMarkerPath, "# No markers here\n");
      expect(await syncReportIntoReadme(noMarkerPath, "## Fresh\n")).toBe("skipped");
      await expect(
        syncReportIntoReadme(noMarkerPath, "## Fresh\n", { updateExisting: true }),
      ).rejects.toThrow("missing or out-of-order");
    } finally {
      await rm(scratch, { recursive: true });
    }
  });
});

function row(
  fixtureId: string,
  provider: ProviderId,
  split: "calibration" | "holdout",
  label: "legitimate" | "phishing",
  score: number,
): ResultRow {
  return {
    key: `${fixtureId}/${provider}`,
    runId: "synthetic-run",
    startedAt: "2026-12-03T00:00:00Z",
    fixtureId,
    split,
    label,
    difficulty: label === "legitimate" && split === "holdout" ? "hard_negative" : null,
    provider,
    model: provider,
    status: "ok",
    score,
    categories: [],
    elapsedMs: score + 100,
    usage: { inputTokens: 100, outputTokens: 0, reasoningTokens: null, totalTokens: 100, inputTokensByModality: {} },
    cost: { kind: "estimated", usd: 0.00001, price: null, reason: null },
    error: null,
    metadata: {},
  };
}

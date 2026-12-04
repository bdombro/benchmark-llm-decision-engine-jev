import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { RUN_SPECS, selectSpecs } from "../scripts/run-all";
import type { FetchFunction } from "./provider-base";
import { executeRunSpec, parseRunScriptArgs, type RunSpec } from "./run-entry";

const fixtureSmoke = "src/fixture-smoke.json";

describe("per-run scripts and suite runner", () => {
  test("every run spec points to an existing fixture file", async () => {
    const benchmarkDir = resolve(import.meta.dir, "..");
    expect(RUN_SPECS.map((spec) => spec.name)).toEqual(["trial1", "trial2", "trial3"]);
    for (const spec of RUN_SPECS) {
      const file = await stat(resolve(benchmarkDir, spec.fixtureFile));
      expect(file.isFile()).toBe(true);
    }
  });

  test("parses shared run script arguments and filters --only specs", () => {
    const parsed = parseRunScriptArgs([
      "--out-dir",
      "runs-test",
      "--only",
      "trial1,trial3",
      "--dry-run",
      "--refresh-reports",
      "--seed",
      "42",
    ]);
    expect(parsed.outDir).toBe("runs-test");
    expect(parsed.dryRun).toBe(true);
    expect(parsed.refreshReports).toBe(true);
    expect(parsed.seed).toBe(42);
    expect(selectSpecs(RUN_SPECS, parsed.only).map((s) => s.name)).toEqual(["trial1", "trial3"]);
    expect(() => selectSpecs(RUN_SPECS, ["missing"])).toThrow('Unknown run "missing"');
  });

  test("dry-run validates missing keys without calling fetch or creating files", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "run-entry-dry-"));
    try {
      let called = false;
      const spec: RunSpec = {
        name: "dry-check",
        fixtureFile: fixtureSmoke,
        providers: ["jev"],
        variant: "trial1",
        outputFile: "dry-check/out.jsonl",
      };
      const result = await executeRunSpec(spec, {
        outDir: scratch,
        dryRun: true,
        env: {},
        fetch: async () => {
          called = true;
          return Response.json({});
        },
      });
      expect(called).toBe(false);
      expect(result.runStatus).toBe("would_run");
      expect(result.readmeStatus).toBe("would_write");
      expect(result.readmePath).toBe(join(scratch, "dry-check/README.md"));
      expect(result.missingEnvVars).toEqual(["JEV_API_KEY"]);
    } finally {
      await rm(scratch, { recursive: true });
    }
  });

  test("generates baseline and combined challenger JSONLs/READMEs, skips on rerun, and refreshes reports offline", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "run-entry-exec-"));
    try {
      let fetchCalls = 0;
      const fakeFetch: FetchFunction = async (url) => {
        fetchCalls += 1;
        const target = String(url);
        if (target.includes(":generateContent")) {
          return Response.json({
            modelVersion: "gemini-3.5-flash-lite",
            candidates: [{ content: { parts: [{ text: '{"phishing_risk":10,"signals":[],"explanation":"ok"}' }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          });
        }
        return Response.json({
          model: "jev-1.14.0",
          answers: { phishing: { type: "noul", noul: 0.2 } },
          usage: { input_tokens: 10, output_tokens: 0 },
        });
      };

      const trial1Spec: RunSpec = {
        name: "t1",
        fixtureFile: fixtureSmoke,
        providers: ["gemini-flash-lite", "jev"],
        variant: "trial1",
        outputFile: "t1/full.jsonl",
      };
      const trial2Spec: RunSpec = {
        name: "t2",
        fixtureFile: fixtureSmoke,
        providers: ["jev"],
        variant: "trial2",
        outputFile: "t2/challenger.jsonl",
        baselineFile: "t1/full.jsonl",
      };
      const env = { GEMINI_API_KEY: "test", JEV_API_KEY: "test" };

      const first = await executeRunSpec(trial1Spec, { outDir: scratch, env, fetch: fakeFetch });
      const second = await executeRunSpec(trial2Spec, { outDir: scratch, env, fetch: fakeFetch });
      expect(first.runStatus).toBe("ran");
      expect(first.metricsStatus).toBe("wrote");
      expect(first.readmeStatus).toBe("wrote");
      expect(second.runStatus).toBe("ran");
      expect(second.metricsStatus).toBe("wrote");
      expect(second.readmeStatus).toBe("wrote");
      expect(fetchCalls).toBe(12); // 4*2 for t1 + 4*1 for t2

      const runYaml = await readFile(join(scratch, "t2/run.yaml"), "utf8");
      expect(runYaml).toContain("variant: trial2");
      const metricsYaml = await readFile(second.metricsPath, "utf8");
      expect(metricsYaml).toContain("variant: trial2");
      expect(metricsYaml).toContain("coverage: 4/4");
      const readmeText = await readFile(second.readmePath, "utf8");
      expect(readmeText).toContain("<!-- BEGIN GENERATED REPORT -->");
      expect(readmeText).toContain("Headline results");
      expect(readmeText).toContain("Deltas vs. baseline");
      expect(readmeText).toContain("gemini-flash-lite");
      expect(readmeText).toContain("jev");

      // Re-running skips existing JSONL, metrics, and README without making provider calls.
      const callsBeforeRerun = fetchCalls;
      const rerun = await executeRunSpec(trial2Spec, { outDir: scratch, env, fetch: fakeFetch });
      expect(rerun.runStatus).toBe("skipped");
      expect(rerun.metricsStatus).toBe("skipped");
      expect(rerun.readmeStatus).toBe("skipped");
      expect(fetchCalls).toBe(callsBeforeRerun);

      // --refresh-reports updates metrics and README offline without touching run.yaml/results.jsonl.
      const refreshed = await executeRunSpec(trial2Spec, {
        outDir: scratch,
        refreshReports: true,
        env: {},
        fetch: fakeFetch,
      });
      expect(refreshed.runStatus).toBe("skipped");
      expect(refreshed.metricsStatus).toBe("updated");
      expect(refreshed.readmeStatus).toBe("updated");
      expect(fetchCalls).toBe(callsBeforeRerun);
    } finally {
      await rm(scratch, { recursive: true });
    }
  });
});

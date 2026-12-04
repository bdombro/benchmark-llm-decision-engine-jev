import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { RUN_SPECS } from "../scripts/run-all";
import {
  buildJsonSchemas,
  CompactResultSchema,
  MetricsYamlSchema,
  RunYamlSchema,
} from "./schemas";

const benchmarkDir = resolve(import.meta.dir, "..");
const schemasDir = resolve(benchmarkDir, "schemas");

describe("Zod and JSON schemas for run artifacts", () => {
  test("checked-in JSON Schema files match Zod z.toJSONSchema() output", async () => {
    for (const [file, generated] of Object.entries(buildJsonSchemas())) {
      const onDisk = JSON.parse(await readFile(resolve(schemasDir, file), "utf8"));
      expect(onDisk).toEqual(generated);
    }
  });

  test("all saved runs conform to RunYamlSchema, CompactResultSchema, and MetricsYamlSchema", async () => {
    for (const spec of RUN_SPECS) {
      const runDir = resolve(benchmarkDir, "runs", spec.name);
      const runYamlRaw = await readFile(resolve(runDir, "run.yaml"), "utf8");
      const metricsYamlRaw = await readFile(resolve(runDir, "metrics.yaml"), "utf8");
      const resultsRaw = await readFile(resolve(runDir, "results.jsonl"), "utf8");

      expect(runYamlRaw.startsWith("# yaml-language-server: $schema=../../schemas/run.schema.json\n")).toBe(true);
      expect(metricsYamlRaw.startsWith("# yaml-language-server: $schema=../../schemas/metrics.schema.json\n")).toBe(true);

      RunYamlSchema.parse(Bun.YAML.parse(runYamlRaw));
      MetricsYamlSchema.parse(Bun.YAML.parse(metricsYamlRaw));

      const lines = resultsRaw.split(/\r?\n/).filter(Boolean);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        CompactResultSchema.parse(JSON.parse(line));
      }
    }
  });
});

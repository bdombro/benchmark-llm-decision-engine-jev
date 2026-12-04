import { runEntryCli, type RunSpec } from "../../src/run-entry";

export const spec: RunSpec = {
  name: "trial1",
  fixtureFile: "fixtures/provisional-full.jsonl",
  providers: ["gemini-flash-lite", "jev", "openai-decisions", "gemini-decision"],
  variant: "trial1",
  outputFile: "trial1/results.jsonl",
};

if (import.meta.main) await runEntryCli(spec);

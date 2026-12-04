import { runEntryCli, type RunSpec } from "../../src/run-entry";

export const spec: RunSpec = {
  name: "trial2",
  fixtureFile: "fixtures/provisional-full.jsonl",
  providers: ["jev", "openai-decisions", "gemini-decision"],
  variant: "trial2",
  outputFile: "trial2/results.jsonl",
  baselineFile: "trial1/results.jsonl",
};

if (import.meta.main) await runEntryCli(spec);

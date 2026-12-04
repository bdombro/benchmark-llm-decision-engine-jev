#!/usr/bin/env bun
import { spec as trial1 } from "../runs/trial1/run";
import { spec as trial2 } from "../runs/trial2/run";
import { spec as trial3 } from "../runs/trial3/run";
import {
  executeRunSpec,
  formatExecutionSummary,
  parseRunScriptArgs,
  type RunSpec,
} from "../src/run-entry";

export const RUN_SPECS: readonly RunSpec[] = [trial1, trial2, trial3];

async function main(): Promise<void> {
  try {
    const parsed = parseRunScriptArgs(process.argv.slice(2));
    const { only, ...options } = parsed;
    const selected = selectSpecs(RUN_SPECS, only);
    for (const spec of selected) {
      const result = await executeRunSpec(spec, options);
      process.stdout.write(`${formatExecutionSummary(result)}\n`);
    }
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : "unknown failure"}\n`);
    process.exitCode = 1;
  }
}

export function selectSpecs(specs: readonly RunSpec[], only?: readonly string[]): RunSpec[] {
  if (!only || only.length === 0) return [...specs];
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  return only.map((name) => {
    const match = byName.get(name);
    if (!match) {
      throw new Error(`Unknown run "${name}". Expected one of: ${specs.map((s) => s.name).join(", ")}.`);
    }
    return match;
  });
}

if (import.meta.main) await main();

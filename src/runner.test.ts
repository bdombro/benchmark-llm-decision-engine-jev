import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadFixtures } from "./fixtures";
import { runBenchmark } from "./runner";
import { PROVIDER_IDS, type Provider, type ResultRow } from "./types";

describe("fixtures and striped runner", () => {
  test("loads the documented sanitized fixture contract", async () => {
    const set = await loadFixtures(resolve(import.meta.dir, "fixture-smoke.json"));
    expect(set.fixtures).toHaveLength(4);
    expect(set.fixtures[0]?.recipientCount).toBe(12);
    expect(set.fixtures[1]?.recipientCount).toBe("unknown");
  });

  test("rejects one family split across calibration and holdout", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "fixture-split-scratch-"));
    try {
      const fixtureFile = join(scratch, "fixtures.json");
      const fixture = {
        id: "fixture",
        split: "calibration",
        label: "legitimate",
        labelBasis: "synthetic",
        source: "synthetic",
        family: "shared-family",
        sender: "Sender <sender@example.test>",
        subject: "Subject",
        body: "Body",
        recipientCount: 1,
        images: [],
      };
      await writeFile(
        fixtureFile,
        JSON.stringify([
          fixture,
          { ...fixture, id: "other-fixture", split: "holdout" },
        ]),
      );
      await expect(loadFixtures(fixtureFile)).rejects.toThrow("both calibration and holdout");
    } finally {
      await rm(scratch, { recursive: true });
    }
  });

  test("dispatches all providers for each email before the next email", async () => {
    const scratch = await mkdtemp(join(import.meta.dir, "runner-scratch-"));
    try {
      const events: string[] = [];
      const providers = PROVIDER_IDS.map(
        (id, index) => new SyntheticProvider(id, index, events),
      );
      const output = join(scratch, "results.jsonl");
      await runBenchmark({
        fixtureFile: resolve(import.meta.dir, "fixture-smoke.json"),
        outputFile: output,
        providers,
        seed: 7,
      });
      const rows = (await readFile(output, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { key: string; fixtureId: string; provider: string });
      expect(rows).toHaveLength(16);
      expect(rows[0]?.key).toBe(`${rows[0]?.fixtureId}/${rows[0]?.provider}`);
      expect(events).toHaveLength(32);
      const starts = events.filter((event) => event.endsWith(":start"));
      for (let offset = 0; offset < starts.length; offset += 4) {
        const fixtureIds = starts.slice(offset, offset + 4).map((event) => event.split(":")[0]);
        expect(new Set(fixtureIds).size).toBe(1);
      }
    } finally {
      await rm(scratch, { recursive: true });
    }
  });
});

class SyntheticProvider extends (class {} as { new (): Provider }) {
  constructor(
    readonly id: Provider["id"],
    private readonly delay: number,
    private readonly events: string[],
  ) {
    super();
  }

  readonly requestedModel = "synthetic";
  readonly transport = "synthetic";

  async classify(fixture: Parameters<Provider["classify"]>[0], _directory: string, runId: string): Promise<ResultRow> {
    this.events.push(`${fixture.id}:${this.id}:start`);
    await Bun.sleep(this.delay);
    this.events.push(`${fixture.id}:${this.id}:done`);
    return {
      key: `${fixture.id}/${this.id}`,
      runId,
      startedAt: new Date().toISOString(),
      fixtureId: fixture.id,
      split: fixture.split,
      label: fixture.label,
      difficulty: fixture.difficulty ?? null,
      provider: this.id,
      model: this.requestedModel,
      status: "ok",
      score: 0.5,
      categories: [],
      elapsedMs: this.delay,
      usage: null,
      cost: { kind: "unavailable", usd: null, price: null, reason: "synthetic" },
      error: null,
      metadata: {},
    };
  }
}

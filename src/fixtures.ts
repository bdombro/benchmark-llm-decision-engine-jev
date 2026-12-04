import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { FixtureSchema } from "./schemas";
import type { Fixture, FixtureSplit } from "./types";

/** Parsed fixture manifest plus the directory used for relative snapshots. */
export interface FixtureSet {
  /** Validated fixtures in the stored order before deterministic shuffling. */
  fixtures: Fixture[];
  /** Absolute directory containing the manifest. */
  directory: string;
}

/**
 * Loads a JSON array, `{fixtures: [...]}` object, or JSONL file and validates the complete corpus contract.
 * @param path JSON or JSONL fixture file; no network URLs are accepted.
 * @returns Validated fixtures and relative-image base directory.
 */
export async function loadFixtures(path: string): Promise<FixtureSet> {
  const absolute = resolve(path);
  const raw = await readFile(absolute, "utf8");
  const values = absolute.endsWith(".jsonl")
    ? raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line, index) => parseJson(line, `line ${index + 1}`))
    : parseFixtureJson(raw);
  const fixtures = values.map((value, index) => parseFixture(value, `fixture ${index + 1}`));
  const ids = new Set<string>();
  const families = new Map<string, FixtureSplit>();
  for (const fixture of fixtures) {
    if (ids.has(fixture.id)) throw new Error(`Duplicate fixture id: ${fixture.id}`);
    ids.add(fixture.id);
    const previousSplit = families.get(fixture.family);
    if (previousSplit !== undefined && previousSplit !== fixture.split) {
      throw new Error(
        `Family "${fixture.family}" appears in both ${previousSplit} and ${fixture.split}; splits must not overlap.`,
      );
    }
    families.set(fixture.family, fixture.split);
    await assertImagesExist(fixture, dirname(absolute));
  }
  if (fixtures.length === 0) throw new Error("Fixture corpus is empty.");
  return { fixtures, directory: dirname(absolute) };
}

function parseFixtureJson(raw: string): unknown[] {
  const parsed = parseJson(raw, "fixture file");
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed) && Array.isArray(parsed.fixtures)) return parsed.fixtures;
  throw new Error("Fixture JSON must be an array or an object with a fixtures array.");
}

function parseJson(raw: string, location: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON in ${location}: ${error instanceof Error ? error.message : "parse error"}`);
  }
}

function parseFixture(value: unknown, location: string): Fixture {
  const parsed = FixtureSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? `${location}.${issue.path.join(".")}` : location;
    throw new Error(`${path}: ${issue?.message ?? "invalid fixture"}`);
  }
  const data = parsed.data;
  return {
    ...data,
    ...(data.difficulty === undefined ? {} : { difficulty: data.difficulty }),
  };
}

async function assertImagesExist(fixture: Fixture, directory: string): Promise<void> {
  for (const image of fixture.images) {
    const imagePath = resolve(directory, image.path);
    const info = await stat(imagePath).catch(() => null);
    if (!info?.isFile()) throw new Error(`Fixture ${fixture.id} image is missing: ${image.path}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Semantic unknown-recipient placeholder required for the fixture format. */
export const UNKNOWN_RECIPIENT_COUNT = "unknown" as const;

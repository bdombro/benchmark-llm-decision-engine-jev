#!/usr/bin/env bun
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildJsonSchemas } from "../src/schemas";

const schemasDir = resolve(import.meta.dir, "..", "schemas");
await mkdir(schemasDir, { recursive: true });

for (const [filename, schema] of Object.entries(buildJsonSchemas())) {
  const path = resolve(schemasDir, filename);
  await writeFile(path, `${JSON.stringify(schema, null, 2)}\n`, "utf8");
  process.stdout.write(`Wrote ${path}\n`);
}

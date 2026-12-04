# schemas

Draft 2020-12 JSON Schemas for the benchmark's run artifacts.

These files are generated. They come from the Zod contracts in [`../src/schemas.ts`](../src/schemas.ts) via `z.toJSONSchema()`. Do not edit them by hand; change the Zod schemas and regenerate.

## Files

| File | Validates |
| --- | --- |
| `run.schema.json` | `runs/*/run.yaml` |
| `result.schema.json` | Each line of `runs/*/results.jsonl` (one JSON object per line, not the whole file) |
| `metrics.schema.json` | `runs/*/metrics.yaml` |

## Usage

- **Editors:** `run.yaml` and `metrics.yaml` start with a header such as `# yaml-language-server: $schema=../../schemas/run.schema.json`. Editors that use the YAML language server then give validation and IntelliSense. The path is relative to `runs/<name>/`.
- **External readers and LLMs:** the schemas are a formal, machine-readable description of the artifact formats, so other tools or models can read them instead of the TypeScript source.

## Updating

After changing `../src/schemas.ts`, run this from `benchmark/`:

```sh
bun run --no-env-file schemas:generate
```

`../src/schemas.test.ts` compares these files against fresh `z.toJSONSchema()` output, so `bun test --no-env-file` fails if they drift from the Zod contracts.

# Benchmark runs

Start with the directory README for context, then open a trial report or its raw JSONL.

- [Trial 1](./trial1/README.md): 182-email, four-provider striped comparison (`trial1` short phishing question) ([run.ts](./trial1/run.ts)). This is the current Flash-Lite baseline carried forward into Trials 2 and 3.
- [Trial 2](./trial2/README.md): 182-email, three-challenger striped comparison (`trial2` evidence-checklist question) combined with carried-forward Trial 1 Flash-Lite ([run.ts](./trial2/run.ts)).
- [Trial 3](./trial3/README.md): 182-email, three-challenger striped comparison (`trial3` two questions: `phishing` + `scam`, `max` score) combined with carried-forward Trial 1 Flash-Lite ([run.ts](./trial3/run.ts)).

Run `bun run runs:all -- --dry-run` from `benchmark/` to preview regenerating missing runs, `bun run runs:all -- --refresh-reports` to regenerate `metrics.yaml` and the marker-bounded report section in each `README.md` offline, or pass `--out-dir <dir>` to generate a fresh set of JSONLs and READMEs.

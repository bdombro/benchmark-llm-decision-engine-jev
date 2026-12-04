# Benchmark: LLM vs Decision Engine

## What a decision engine is (and why it beats a generative LLM for email phishing)

Using a generative LLM for phishing detection means sending it an email and paying it to write out a structured JSON response token by token (score, evidence signals, written explanation). An automated moderation gate barely uses that prose, yet generating it is what drives latency and cost.

A decision engine is built for classification and judgment rather than text generation. You pass the email and one or more closed questions, and it returns a direct probability (`0` to `1`) or choice in a single pass without generating prose output tokens.

For phishing detection, skipping generation cuts response time dramatically, drops per-email cost to a fraction of an LLM call, and gives you a native probability you can tune with one threshold for your false-positive tolerance.

The one real tradeoff is explainability: you get a score, not a written explanation. If reviewers need reasoning on flagged or escalated emails, you keep an LLM on that small slice instead of running it on every message.

## Full benchmark results: LLM vs. decision engines

These numbers come from [Trial 1](./runs/trial1/README.md), the best-scoring prompt, on the same 182 public sample emails. The LLM baseline is `gemini-3.5-flash-lite` running a phishing prompt that returns a 0–100 score and flags at 70. Jev had the best result: the fewest misses and the lowest speed and cost.

| Metric | LLM: Gemini Flash-Lite | Jev | Google Decision Engine | OpenAI Decisions |
|---|---:|---:|---:|---:|
| Typical speed | ~720 ms | **~150 ms (4.7x faster)** | ~200 ms (3.5x faster) | ~230 ms (3.1x faster) |
| Estimated cost | ~$0.48 / 1,000 emails | **~$0.04 / 1,000 (~91% cheaper)** | ~$0.08 / 1,000 (~83% cheaper) | ~$0.08 / 1,000 (~83% cheaper) |
| Phishing missed | 3 of 100 | **2 of 100** | 6 of 100 | 7 of 100 |
| Legitimate emails wrongly flagged | 0 of 82 | 0 of 82 | 0 of 82 | 0 of 82 |
| Written explanation | Included | Not included | Not included | Not included |

Half of the benchmark emails were used to set each decision engine's cutoff; the LLM uses its fixed threshold of 70.

## Other findings worth knowing

- Prompt wording changes results, and not in the same direction for every engine. A longer evidence checklist (Trial 2) and an added scam question (Trial 3) each helped Google's and OpenAI's engines by about one email but cost Jev two to three catches.
- Every decision engine was faster and cheaper than the LLM. Google's and OpenAI's engines missed more phishing than the LLM (6 and 7 vs. 3).

## What this proves -- and what it doesn't

Jev was the fastest, cheapest, and most accurate option on this benchmark, but a one-email gap over the LLM is not statistically meaningful. The 182 public samples lack common legitimate mail like order receipts, shipping updates, invoices, and password resets. Zero false flags here does not establish a production false-positive rate.

The prompts cover phishing (and, in Trial 3, money-seeking scams), not general spam. Catching non-phishing spam would need a separate question, tested against legitimate marketing mail.

## Trial reports and full details

Detailed metrics, exact thresholds, prompts, and run logs live in the individual reports:

- [Trial 1](./runs/trial1/README.md) -- short phishing question (source of the numbers above)
- [Trial 2](./runs/trial2/README.md) -- evidence-checklist question
- [Trial 3](./runs/trial3/README.md) -- separate phishing and scam questions, scored by max
- [All runs](./runs/README.md) · [Fixture sources](./docs/fixtures.md) · [Offline test suite](./docs/testing.md)

# Fixtures

The benchmark reads fixtures from `benchmark/fixtures/`. That directory is generated and gitignored. It is built from pinned public sources and frozen selections in `benchmark/data/`, with no model keys and no inbox access.

## Commands

Run these from `benchmark/`. All three call `scripts/fixtures.ts` with `bun --no-env-file`.

| Command | What it does |
|---|---|
| `bun run fixtures:prepare` | Downloads any missing source artifacts into `.cache/raw/`, checks each against its pinned size and SHA-256, then extracts, sanitizes and deduplicates candidates into `.cache/candidates.json`. |
| `bun run fixtures:build` | Reads the frozen selections and writes `fixtures/pilot.jsonl`, `provisional-full.jsonl`, `synthetic.jsonl`, `audit-manifest.json`, `ATTRIBUTION.md` and `diversity-report.md`. |
| `bun run fixtures:verify` | Offline check of a built `fixtures/` directory. See below. |

Flags are appended to the script, for example `bun run fixtures:build --offline`:

- `--offline` (`prepare`, `build`): make no network requests. A missing or modified cached artifact fails with its source ID.
- `--out <dir>` (`build`, already set to `fixtures`), `--dir <dir>` (`verify`, already set to `fixtures`).
- `--data-dir`, `--raw-cache` (`build`, `verify`); `--source-lock`, `--raw-cache`, `--out-cache` (`prepare`): override default paths.
- `--freeze-provisional` (`prepare`): re-select and overwrite the three `data/selection-*.json` files. Only for curators changing the selection; normal runs never touch them.
- `--check-raw` (`verify`): require the raw cache digests to be checked even if `.cache/raw/` is absent.

`verify` fails if:

- the raw cache (when present) no longer matches the lock;
- `pilot.jsonl` or `provisional-full.jsonl` contains a `synthetic_probe`, or `synthetic.jsonl` contains anything else;
- any sanitized sender/subject/body is duplicated within `pilot.jsonl` or `provisional-full.jsonl`;
- the pilot is not exactly 20 phishing + 20 legitimate, has fewer than 5 hard negatives, has a split missing either class, or has a legitimate sender above 4 of 20;
- `audit-manifest.json` totals or clearance records disagree with the frozen selections;
- `ATTRIBUTION.md` or `diversity-report.md` is missing.

`build` also fails if a selected family appears in both splits, or if an item's sanitized hash no longer matches the one recorded in its selection file (the review is invalidated, not silently refreshed).

## Built sets & known gaps

Pinned at `2026-12-03T19:43:32Z`, seed `20261203`. Counts below come from `data/selection-*.json` and match `fixtures/diversity-report.md`.

| Set | Selection file | Total | Phishing | Legitimate | Hard negatives | Splits (calibration / holdout) | Review status |
|---|---|---:|---:|---:|---:|---|---|
| `pilot.jsonl` | `selection-pilot.json` | 40 | 20 | 20 | 8 | 10 + 10 phishing, 10 + 10 legitimate | `human_reviewed` |
| `provisional-full.jsonl` | `selection-pool.json` | 182 | 100 | 82 | 29 | 50 + 50 phishing, 41 + 41 legitimate | `source_labeled_provider_cleared` (not individually adjudicated) |
| `synthetic.jsonl` | `selection-synthetic.json` | 5 | 0 | 0 | 4 | 3 / 2 | `synthetic_probe` (unreviewed) |

Provider clearance records whether a set may be sent to a hosted provider:

- `pilot.jsonl`: cleared for `jev`, `gemini-flash-lite` and `gemini-decision`. **Not** cleared for `openai-decisions`.
- `provisional-full.jsonl`: cleared for `gemini-flash-lite`, `jev`, `openai-decisions` and `gemini-decision`.
- `synthetic.jsonl`: not cleared for any provider.

Synthetic probes are Keycloak 26.0.0 templates (`emailVerification`, `passwordReset`, `executeActions`, `orgInvite`, `eventLoginError`) rendered with fictional values and inert links. They are kept out of headline phishing/legitimate counts.

Legitimate mix, actual versus target (pilot target 4 per type, full target 20 per type):

| Legitimate type | Pilot | Full |
|---|---:|---:|
| Editorial newsletters (`editorial_newsletter`) | 5 | 5 |
| Product updates (`product_update`) | 7 | 48 |
| Order, receipt, shipping (`order_shipping`) | 0 | 0 |
| Billing, renewal (`billing_renewal`) | 2 | 8 |
| Account security (`account_security`) | 6 | 21 |

Phishing is balanced across themes in the pilot (5 each of account security, billing/payment, delivery/order, other). In the full set it is 44 account security, 27 billing/payment, 16 delivery/order and 13 other.

Known gaps:

- **No real transactional mail.** Receipts, order and shipping updates, invoices, payment failures and password resets are not acquired. There is no permissioned source for them. `order_shipping` is 0 in both sets.
- **Substitutes are not equivalent.** The `billing_renewal` examples are Let's Encrypt certificate and expiry notices. The `account_security` examples are published security advisories (Debian DSA and project blogs). Neither is a real invoice, payment failure, sign-in alert or password reset, so false-positive rates on those types are not measured.
- **Legitimate class is short.** The full set has 82 of a 100 target because public sources are capped at 20 per sender, and the set is never padded. Editorial newsletters are below the 20 target.
- **Legitimate mail is published content, not inbox mail.** All of it comes from feeds and web pages, not captured messages.
- **Phishing comes from one collector.** `nazario-2023` and `nazario-2025` are the same inbox, not two independent sources. Phishing labels are source labels from a hand-classified, imperfect archive.
- **Provisional pool is not human-adjudicated.** Treat its results as provisional.
- **Preparation exclusions** (from the full candidate pool of 1,046: 814 phishing, 227 legitimate, 5 synthetic): 11 empty or image-only, 33 exact duplicates, 44 near duplicates.

## Sources & licensing

Every source is pinned in `data/source-lock.json` by URL, byte length and SHA-256. Fetches are HTTPS only, limited to the listed hosts, and redirects are followed only within the allowlist. A mismatch stops the run and names the source; update the lock deliberately if upstream changed.

| ID | Source | License | Permitted use | Collector group |
|---|---|---|---|---|
| `nazario-2023` | [Nazario phishing archive 2023](https://monkey.org/~jose/phishing/phishing-2023) (mbox) | CC BY 4.0 | Phishing candidates | `nazario-inbox` |
| `nazario-2025` | [Nazario phishing archive 2025](https://monkey.org/~jose/phishing/phishing-2025) (mbox) | CC BY 4.0 | Phishing candidates | `nazario-inbox` |
| `debian-dpn-2023-01` | [Debian Project News 2023/01](https://www.debian.org/News/weekly/2023/01/index.en.html) | Debian WWW (MIT / GPLv2+) | Legitimate candidates | `debian-project` |
| `debian-news` | [Debian news RDF](https://www.debian.org/News/news.en.rdf) | Debian WWW (MIT / GPLv2+) | Legitimate candidates | `debian-project` |
| `debian-dsa-long` | [Debian security advisories RDF](https://www.debian.org/security/dsa-long.rdf) | Debian WWW (MIT / GPLv2+) | Legitimate candidates | `debian-security` |
| `twir-680` | [This Week in Rust 680](https://this-week-in-rust.org/blog/2026/12/02/this-week-in-rust-680/) | CC BY-SA 4.0 | Legitimate candidates | `twir` |
| `twir-atom` | [This Week in Rust Atom feed](https://this-week-in-rust.org/atom.xml) | CC BY-SA 4.0 | Legitimate candidates | `twir` |
| `rust-blog` | [Rust blog feed](https://blog.rust-lang.org/feed.xml) | MIT or Apache-2.0 | Legitimate candidates | `rust-lang` |
| `kubernetes-blog` | [Kubernetes blog feed](https://kubernetes.io/feed.xml) | CC BY 4.0 | Legitimate candidates | `kubernetes` |
| `letsencrypt-blog` | [Let's Encrypt blog feed](https://letsencrypt.org/feed.xml) | CC BY 4.0 | Legitimate candidates | `letsencrypt` |
| `keycloak-en` | [Keycloak 26.0.0 English email resources](https://github.com/keycloak/keycloak/blob/26.0.0/themes/src/main/resources/theme/base/email/messages/messages_en.properties) | Apache-2.0 | Synthetic probes only | `keycloak-synthetic` |

Notes:

- All entries have `humanReviewed: false` and `providerCleared: false` in the lock. Review and provider clearance are recorded per set in the selection files and `audit-manifest.json`, not per source.
- Attribution strings for each source are in the lock and are written to `fixtures/ATTRIBUTION.md` on build. Adapted CC BY-SA content (This Week in Rust) keeps its share-alike terms. Nazario content is sanitized and redacted, and is credited as such.
- Apache SpamAssassin hard ham is deliberately **not** in the lock. It retains sender copyrights and warns against sending the mail through live systems, and its spam label is not a phishing label.
- Permissioned billing, renewal and security mail would fill the gaps above, but none is pinned. A local `.eml` would need the owner's recorded scope of permission, no customer data, and an approved sanitized copy; if it can't be redistributed it belongs in a private supplement (`data/private/` is gitignored), not the public set.

## Curation rules

**Diversity targets.** Legitimate mail is assigned one primary type (editorial, product update, order/shipping, billing/renewal, account security). Targets are 4 per type in the pilot and 20 per type in the full set. No single legitimate sender may exceed 20% of the pilot (4 of 20) or 20 messages in the full set. Phishing is sampled across independent campaigns and themes, one per family. Shortfalls are reported in `diversity-report.md`; the build never pads with repeated templates.

**Hard-negative tagging.** Hard negative is a difficulty tag, not a ground-truth label. The extractor tags a legitimate message when its wording resembles a phishing pretext: Debian security advisories with urgent vulnerability or upgrade language, Let's Encrypt notices about expiry, revocation or deadlines, and project security advisories with urgent patch wording. Each tag carries a reason. The pilot needs at least 5 hard negatives (it has 8) and the full set targets 25 (it has 29). Report false alarms on this slice separately.

**Sanitization.** Sanitization runs before review and before any provider sees the data:

- scripts, styles, head and comments are stripped, and HTML is reduced to text;
- links become inert `[link: host/path]` text; long opaque tokens become `[TOKEN]`, query values become `[REDACTED]`, and non-HTTP schemes are removed;
- when a link's displayed domain differs from its target, both are kept as `[link display: … -> target: …]`, so mismatch evidence survives;
- collector addresses and names are redacted;
- empty or image-only messages are excluded rather than scored.

Nothing is rendered, no attachments are opened, and no links are followed. Review looks at the sanitized view, and each approved item records its sanitized content hash.

**Family and split isolation.** Exact duplicates and near-duplicates (same label, same normalized subject/body key) are dropped. Remaining messages are grouped into families (Nazario sender domain plus subject stem, or source plus content hash for feeds). Whole families go to calibration or holdout, never both, and the selection step rejects a family that spans splits. Recurring templates stay in one split.

**Reproducible offline builds.** Selections are frozen in `data/selection-*.json` with the seed and each item's sanitized hash, so rebuilding cannot move the split or change membership. Sources are pinned by size and SHA-256. With a warm `.cache/raw/`, `bun run fixtures:build --offline` makes no requests. The benchmark runner only reads `fixtures/` and never downloads source mail. Raw caches, built fixtures and private inputs stay out of Git.

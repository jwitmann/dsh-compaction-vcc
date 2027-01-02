# Tool-result excerpt budget evidence (`excerptToolResult`)

Self-contained offline benchmark and real-log corpus proof for branch
`fix/tool-result-excerpt-budget`. **Zero model calls were made**; VCC's compiler
is deterministic and LLM-free, and no live model-behavior benefit is claimed.

## What changed

Branch commit `708ae129c5727e4b4724247b9c6e4a39cf6d6467` vs `upstream/main`
(`2472f73c47f357c73d62b36850e90c517302d9a6`):

- Changed: `src/compiler.js` (`excerptToolResult`, replacing private `tailTokens`
  with `sliceHeadTokens`/`sliceTailTokens`) and JSDoc/type `ref?` in
  `types/compiler.d.ts`, plus `test/tool-result-excerpt-budget.test.js`.
- Unchanged: `toolResultExcerptTokens` default (`256`), `truncateTokens` exported
  behavior (assistant/system text truncation markers), `package.json`,
  `compileNodes` caller contract, head and tail anchors, small-result passthrough.
- Config diff vs stock `resolveConfig({})` in every measurement: **`{}` (none)**.

## Problem measured on real sessions

`excerptToolResult` previously called `truncateTokens(text, headLimit, ref)`
(which appends `...(truncated from {ref})`) and `tailTokens(text, tailLimit, ref)`
(which prepends `...(elided before {ref})`) and joined them with
`\n...(elided from ${ref})\n` — stacking **three** notices naming the same seq on
one tool-result cut. Because each half was budgeted *before* appending its notice,
the combined excerpt then exceeded `toolResultExcerptTokens`.

## Results (`comparison.json`, identical frozen corpus verified programmatically)

The running harness session (`process.env.DSH_SESSION_ID`) is skipped so session
files cannot grow between the baseline and candidate runs. Both runs scanned the
exact same `37,303` `tool/result` text blocks (`16,870` over budget, `20,433`
under budget) and compiled the exact same per-session node selections (`60`
sessions, `3,635` nodes) via `selectCompactableRange` at stock `retainTurns`/`retainTokens`
and `compileRegion` at `resolveConfig({})` (`maxTokens = checkpointCap`).

| Metric | Baseline (`2472f73`) | Candidate (`708ae12`) |
|---|---:|---:|
| Over-budget excerpts exceeding `budget = 256` | **15,551 / 16,870 (92.18%)** | **0 / 16,870 (0.00%)** |
| Mean over-budget excerpt tokens (`countTokens`) | 276.53 | 249.64 |
| Max over-budget excerpt tokens | 283 | 256 |
| Mean tokens saved per excerpted tool result | — | **26.89** |
| Under-budget passthrough failures (byte identity) | 0 / 20,433 | 0 / 20,433 |
| Lone-surrogate outputs across 16,870 excerpts | 0 | 0 |
| Adjacent triple-seam pattern occurrences (see note) | 16,870 | 1 |
| End-to-end `compileRegion` mean `stats.tokens` per checkpoint | 21,529.13 | 21,171.00 (−358.13) |
| End-to-end `compileRegion` mean tool-result body tokens per checkpoint | 4,723.62 | 4,362.23 (−361.39) |
| End-to-end `cappedCount` | 0 | 0 |

Notes:

- The `1` remaining adjacent-triple-seam regex match is **text inside a tool
  output** quoting an earlier triple-marker string from logs (payload passthrough
  in head/tail), not a marker emitted by the function: candidate code only
  concatenates `...(elided from ${ref})` (or nothing on tiny budgets) and contains
  no `...(truncated from` or `...(elided before` string literals.
- Warm microbenchmark (informational timing, machine-dependent, not asserted):
  1,000 over-budget excerpts took median 327.73 ms (baseline) vs 172.37 ms
  (candidate) over 5 measured rounds after 3 warmups — fewer `tokenize()` passes
  (1 instead of 3 per excerpt).
- Scope retained intentionally: the pre-existing `maxChars = limit * 4` char cap
  (`estimateDeepSeekTokens` density floor for cap accounting) and tiny-budget
  marker omission (`budget` smaller than marker + 2 content tokens drops the
  marker rather than exceed `budget`) are documented in `excerptToolResult` JSDoc.

## Reproduce (0 model tokens)

Prerequisites: Node `>=18` with `zstdDecompressSync` (Node 24), `dsh` on `PATH`,
and `~/.dsh/sessions` session logs (optional: if absent, `part1` and `part2` are
empty — see `test/` for synthetic unit tests).

1. Measure the branch checkout from this directory (uses default paths relative to repo root):

   ```bash
   node measure-excerpt-budget.mjs --label candidate --out after.json
   ```

2. Measure baseline `upstream/main` explicitly:

   ```bash
   node measure-excerpt-budget.mjs \
     --compiler /path/to/upstream-main/src/compiler.js \
     --index /path/to/upstream-main/src/index.js \
     --region /path/to/upstream-main/src/region.js \
     --label baseline --out before.json
   ```

   Note: `before-upstream-main.json` was produced by this exact script version
   with those flags against `2472f73`; `after-708ae12.json` against `708ae12`.
   `after-708ae12.json` also reproduces byte-identically in every measurement
   field when re-run with zero flags inside this checkout (only informational
   `gitCommit` and timing `microBenchmark1000Calls` vary between invocations).

## Unit and project verification on `708ae12`

- Fail-before on `upstream/main`: new marker-singleness, budget-bound, and
  `compileNodes` budget tests failed; anchor/passthrough tests already passed.
- Pass-after on `708ae12`: 9/9 new tests pass; full `npm run test` **295/295**;
  `npm run check`, `tsc -p tsconfig.json`, `jscpd src test types --threshold 5 --fail-on-empty`,
  and `biome lint` all pass.

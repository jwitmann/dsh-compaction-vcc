# Offline real-log evidence — `search` `contextLines` (0 model calls)

## Commits

- Baseline: `feat/search-allof` (PR #12) at `98dcf0306b59a9db8a02ffcd6e457d5040aae02d`.
- Candidate: `feat/search-context-lines` at `43439fc177d6cefb078407ba2329861358f6e920` (one commit stacked on `98dcf03`).
- Configuration: stock `tool-recall` defaults (`{ maxRecallTokens: 16000, maxSearchHits: 50 }`); diff vs defaults is `{}` — no budget overrides.

## Corpus and method

- 150 real non-seeded session logs from `~/.dsh/sessions` (first 150 sorted paths with `>= 80` events, excluding the running session id; corpus SHA-256 of ordered session ids recorded and asserted identical between runs).
- 22 patterns: all real `search` tool patterns found in the sampled logs plus 8 representative code/identifier patterns (regex-escaped literals).
- Both baseline and candidate run VCC's real `src/search.js` `searchSession` imported directly from the two git checkouts (`--base-dir` and `--candidate-dir`). Follow-up `recall` comparison cost uses VCC's real `recallSession` (`type: "seq"` single hit event restore) on the first hit of each non-empty search.

## Measured results (all 3,300 valid query runs)

| Metric | PR #12 baseline (`98dcf03`) | Candidate (`43439fc`, `contextLines: 2`) | Candidate (`contextLines: 4`) |
|---|---:|---:|---:|
| Byte-identical output (omitted or explicit `contextLines: 0`) vs PR #12 | — | **3,300 / 3,300** | — |
| Median `tokens` per non-empty search | 907 | 1,599 | 1,996 |
| Median added tokens vs baseline (`contextLines: 2`) | — | **+568** | — |
| Real historical `search` query subset (489 non-empty calls): median tokens | 484 | 807 | — |
| Real historical subset median added tokens (`contextLines: 2`) | — | **+268** | — |
| Median cost of 1 follow-up `recall` of one hit event (real `recallSession`) | **5,062 tokens** (+1 model round trip) | — | — |
| Paged `afterSeq` cursor walks with `contextLines: 2` vs baseline hit sequence | 60 walks checked | **0 mismatches** | — |

Interpretation and honest limits:

- Where `contextLines: 2` is used instead of a follow-up `recall` of a hit event, adding surrounding lines inside `search` costs **+268 to +568 median tokens** compared with **~5,062 median tokens** for recalling one full hit event, while also avoiding an extra model tool round trip. It is not cheaper than simply ignoring context (default `0` costs zero extra tokens and stays byte-identical).
- Honest demand caveat: in the local corpus, organic `search` tool usage after compaction is infrequent. This is a general retrieval-ergonomics feature (and natural companion to `allOf`, which narrows multi-line records to the right events while `contextLines` shows neighboring field lines), not a claim of high-frequency local usage.

## Reproduction

From `evidence/search-context-lines/`:

```bash
# Against two local checkouts (e.g. PR #12 checkout and candidate checkout):
node measure-context-lines.mjs --candidate-dir /path/to/feat-search-context-lines \
  --base-dir /path/to/feat-search-allof --out after.json
```

Default invocation without flags runs against the checkout containing the script's current working directory (`--candidate-dir` defaults to cwd) and writes nothing unless `--out` is given. Only timing-independent metrics in the summary JSON are deterministic across runs on the same frozen corpus.

# Evidence bundle for `afterSeq`/`throughSeq` search PR

Author-run offline and live artifacts. `manifest.json` lists SHA-256 of every other file in this bundle; its own SHA-256 (`MANIFEST-SHA256.txt`) is quoted in the PR body so anyone with `manifest.json` from this branch can verify all files without trusting any git history.

## Quick verification a maintainer can run in <1 second (pure Node, zero model calls, zero external tools)

From `live/` directory:
```bash
node verify-live-evidence.mjs
```
Checks raw extracted quiz `tool/call` rows and final answers against every published metric in `live-pilot-results.json` and recomputes per-arm outcomes.

Verify content-addressed bundle integrity (using SHA-256 printed in PR body):
```bash
node live/rerun-live-probe.mjs --verify-bundle --manifest-sha256 <sha256-of-manifest.json>
node live/rerun-live-probe.mjs --self-test
```
`--self-test` is pure offline and needs no checkout, profile, or API key.

## Offline proof script (real session-log walks — also reproducible by maintainer on own logs)

From a checkout of this PR:
```bash
node prove-afterseq.mjs --repo . --runs 2     # ~60s; double-run deterministic metrics check
node prove-afterseq.mjs --repo . --runs 1     # ~30s; single run
```
`offline-proof-result.json` is the author's canonical `--runs 2` output; `size-bucket-prevalence.json` is computed over all 800 local logs (763 restored into host `0.4.0-rc.2` `Session`).

## Contents of `live/` and `live/` subdirectories

- `live-pilot-results.json` — verbatim machine output of final pre-reg run (`fd5224f66307404a98555fff4f7158f31f25861f`).
- `raw-quiz-tool-calls-and-result-digests.json` — extracted post-run from persisted session logs: every quiz `tool/call` (`seq`, `callId`, `name`, exact `arguments` string), SHA-256 + head/tail digest of each linked `tool/result`, `finalText`, `expectedTickets`, `targetRanks`, `targetSeqs`. Synthetic canary hex strings only; no real secrets (scanned against environment API keys).
- `verify-live-evidence.mjs` — standalone offline verifier described above.
- `rerun-live-probe.mjs` — clean portable live re-run harness (fresh setup sessions, no reuse hacks, `--repo` flag). To run a fresh live replication on your own `opencode-go` key (`OPENCODE_GO_API_KEY`):
  ```bash
  node live/rerun-live-probe.mjs --run --yes-live --repo /path/to/pr-checkout \
    --manifest-sha256 <sha-from-PR> --work-dir /tmp/afterseq-live-repro
  ```
  Uses frozen `protocol.json` promptSuffix strings and classification and bundled `frozen-profile-config/` files (rewriting only the `tool.js` mount path in per-trial copies to `<--repo>/src/tool.js`). Writes results under `<work-dir>/rerun-results.json`.
- `original-frozen-probe-live.mjs` — byte-identical copy of the exact script that produced `live-pilot-results.json` (SHA-256 matches `pre-reg-manifest.json` `filesSha256["probe-live.mjs"]` — verify!). Kept unmodified for provenance; it is layout-specific to original `prereg-src`/`prereg-repo` directories and hardcoded local paths, so use `rerun-live-probe.mjs` to re-run portably.
- `protocol.json` — frozen protocol JSON. Note: `arms.C.description` string is frozen descriptive metadata from drafting ("mirroring OpenCode Study 2 prompt guidance" refers to the sibling OpenCode `opencode-vcc-compaction` v1.7.0 cursor probe); actual model prompt is `basePromptTemplate` + `promptSuffix`, both frozen verbatim and unchanged across pre-regs.
- `pre-reg-manifest.json` — `manifest.json` as frozen at run time (`fd5224f...`), recording SHA-256 of `original-frozen-probe-live.mjs` etc. and branch `src/search.js` / `src/tool.js` hashes under test.
- `PRE-REG-HISTORY.md` and `pre-reg-history-evidence/` — exact record and machine summaries of prior zero-quiz attempts (63 setup-only model turns total across pre-regs #2 and #3 before `fd5224f`, 0 quiz model turns; `pre-reg-3-zero-quiz-results.json` shows `quizSteps: 0` on all 9 trials).
- `frozen-profile-config/` — exact `package.json`, `cordis.yml`, `cordis.patch.yml`, `pnpm-workspace.yaml`, `quiz-overlay.yml` used by the pilot (`cordis.patch.yml` plugin `name` points to author's local checkout path in archived original; `rerun-live-probe.mjs` rewrites it per-trial to `--repo`).

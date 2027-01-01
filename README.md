# Evidence bundle for `search` `allOf` conjunction PR

Offline and pre-registered live A/B evidence for adding optional `allOf` literal cross-line conjunction to `search` in `dsh-compaction-vcc`.

- Feature commit (treatment): `19aba17a2f51c302e5f864968294e22772d60f14` (`feat/search-allof`)
- Baseline commit (control): `6355468f11b6321a9dd2879f771941e26331874b` (`main` at branching)
- Frozen pre-registered protocol: `protocol.json` (sha256 `8b7912dccbc34e1d400e9ce58e04fba704dc12161cea871c7daae7e21ca15978`)

## Integrity verification (<1 second, pure Node, 0 model calls, 0 network)

1. Verify every file's SHA-256 against `manifest.json` (run from this directory):

```bash
node -e 'const fs=require("fs"),c=require("crypto");const m=JSON.parse(fs.readFileSync("manifest.json","utf8"));for(const [f,h] of Object.entries(m.files)){const a=c.createHash("sha256").update(fs.readFileSync(f)).digest("hex");if(a!==h)throw new Error("mismatch: "+f)}console.log("manifest OK:",Object.keys(m.files).length,"files")'
```

2. Recompute the live trial byte counts, exactness/fab scores, hygiene h2, and the frozen classifier verdict from the raw quiz audit logs (re-derives `LIVE_SUPPORT`, `byteReductionRatio = 0.4563`):

```bash
node live/verify-live-evidence.mjs live/live-pilot-results.json live/raw-quiz-audit.json
```

Expected output:

```text
LIVE EVIDENCE VERIFIED: LIVE_SUPPORT byteReductionRatio= 0.4563 exact C/T= 4/4
```

## Protocol freeze proof

`live/live-pilot-results.json` carries `protocolFrozenSha256: "8b7912dccbc34e1d400e9ce58e04fba704dc12161cea871c7daae7e21ca15978"`, computed by the runner at execution time over `protocol.json`. It matches the sha256 of `protocol.json` in this bundle, proving the executed run used the protocol frozen before the live calls. `live/preflight-report.json` is the zero-model preflight report (detached worktrees at pinned commits, clean git status, `src/` diff limited to `src/search.js` and `src/tool.js`, `package.json` unchanged, `dsh --dump-config` mount checks, and schema difference checks: `allOf` present only on treatment, `required` = `["pattern"]` on both).

## Contents

- `protocol.json` — pre-registered model, commits, pair order/concurrency, setup batches, hygiene gates h1–h4, and terminal classification bars (`LIVE_SUPPORT`, `LIVE_NO_SIGNAL`, `HYGIENE_FAIL`, `RUN_ERROR`).
- `live/` — live A/B pilot code, frozen profile config templates (`__TOOL_JS_PATH__` in `cordis.patch.yml` is replaced per-arm by `probe-allof-live.mjs` with the worktree's `src/tool.js`), machine results, raw quiz audit records, and standalone verifier:
  - `probe-allof-live.mjs` — `--self-test` (pure offline, 0 model calls), `--preflight` (0 model calls), or `--run --yes-live` (runs the live 8-session batch via local `dsh` headless CLI).
  - `live-pilot-results.json` / `raw-quiz-audit.json` — 8 trial rows and raw tool-call/tool-result records used by the standalone verifier.
- `offline/` — deterministic offline benchmark and real-corpus proof scripts + saved machine JSON outputs:
  - `bench-allof-offline.mjs` — run from a checkout with `--repo <feat-checkout-path> --baseline-ref 6355468f11b6321a9dd2879f771941e26331874b --out /tmp/rebench.json`; produces canonical SHA-256 `fb1399ca150d765e55a3e7816d4e798568bfd0595f2d3359e18da1ecabb3b71f` on the recorded fixture (baseline `src/*.js` is materialized via `git show <baseline-ref>:src/...`, baseline strategies use baseline `searchSession`, treatment strategies use the checkout's `searchSession`).
  - `prove-allof-real-corpus.mjs` — replays a local DSH session-log corpus (`--sessions-dir`, default `~/.dsh/sessions`); saved results in `real-corpus-result.json` come from this machine's 856-log corpus (240/250 sampled sessions restored). On a different corpus, byte-identity comparisons (`byteIdentityVsBaselineMain`) should still show 0 mismatches, while corpus counts will differ.

`MANIFEST-SHA256.txt` records the SHA-256 of `manifest.json` itself so reviewers can pin or quote one hash without trusting git history.

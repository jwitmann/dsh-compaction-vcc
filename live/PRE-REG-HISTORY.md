# Pre-registration history and disclosures (all before ANY quiz model call)

Final pre-reg commit for `--run` is THIS commit (`--run` verifies its hash and clean status, and branch code hashes). **Across all pre-regs #1–#4 combined: 0 quiz model calls, 0 quiz model tokens, 0 quiz model turns, and 0 quiz outcomes observed.** All model calls so far were setup-only turns described below.

1. **Pre-reg #1 `ee932e80879f1bf77b07d38bed9511c6052efcca`**:
   - Pre-spawn runner ReferenceError (`runTrialAsync` typo) on all 9 trials (`wallSeconds: 0`, no trial dirs created).
   - **0 model calls of any kind (0 setup, 0 quiz).**
2. **Pre-reg #2 `5eb86fbe3f41982e7edabe5790375229005e12a4`**:
   - Setup body matcher used strict `===` (without trimming `console.log`'s trailing newline in bash output) so `verifiedKs` stayed 0; adaptive loop re-requested first 40 integers 5 times per trial: **45 setup model turns total** across 9 trials.
   - All 9 aborted at pre-quiz gate (`INCOMPLETE_SETUP`). **0 quiz model calls.**
3. **Pre-reg #3 `974fc08261c2dd12b9662eee2b7ec275e14960b8`**:
   - Matcher fixed to `body.trimEnd() === expectedBody(...)`; reused pre-reg #2 setup stores (40 verified bodies each) and resumed `--session-id` only for missing integers: **18 additional setup model turns total** across 9 trials, bringing all 9 sessions to 120/120 verified distinct generator bodies (`setupStatus: OK` on 9/9).
   - Quiz launches all **exited code [1] at launcher argument parsing** before session adoption and before any model turn: `--patch` had been placed after positional `headless`, which `dsh` forwards to headless app args (`{"type":"error","message":"unknown option '--patch'"}`, confirmed offline via `--session-id session-DOES-NOT-EXIST`). Audit of persisted logs shows **`quizSteps` sum = 0** (0 assistant messages during quiz). **0 quiz model calls, 0 quiz tokens.**
4. **Pre-reg #4 (THIS commit) changes relative to #3 — all pre-quiz, with 0 quiz outcomes observed:**
   - CLI flag placement fix: `--patch` now placed **before** positional `headless` in launcher argv. Offline verified with nonexistent session id (`--session-id session-DOES-NOT-EXIST`): reaches `session ... does not exist` (parsed cleanly, 0 model calls). This exact CLI arg check is now part of `--self-test`.
   - Target selection tightened from "4th target beyond unpaged page 1" (`four[3].seq > page1LastSeq`, which yielded ranks 48–51) to "**all 4 targets strictly beyond unpaged page 1**" (`four[0].seq > page1LastSeq`), and `protocolVersion` bumped `1` -> `2`. Arms, prompt templates, seeds, pinned tool config, timeouts, and classification rules in `protocol.json` are unchanged.
   - Reuse of pre-reg #3 complete setup sessions: all 9 pre-reg #3 sessions already hold 120/120 verified generator bodies and **have never run a single quiz model call** (their quiz process died at argument parse before session adoption). Pre-reg #4 copies those session files (excluding `.lock`) into fresh per-trial `DSH_HOME` stores; initial verified count is 120/120 so setup loop runs **0 new setup model turns** and proceeds straight to offline pre-quiz target derivation on current log, generator/schedule deletion, and quiz under frozen pre-reg #4 rules.
   - Branch code under test SHA-256 (identical across all pre-regs): `src/search.js` = `fae88fbe2be7e9d8ce1d88a525a82c0ba7a5117fb02fddef0e8694e6bcd21713`, `src/tool.js` = `e6f17ba984479c7de96f480cee623b5064b434df28c2a3f774ff35cdba0cbec0`.

#!/usr/bin/env node
/**
 * Pre-registered live DSH probe for fixed-window afterSeq/throughSeq search paging.
 * Modes:
 *   --self-test        Offline self-test (no model/network).
 *   --freeze-pre-reg   Commit protocol.json + scripts + profile configs into local pre-reg git repo.
 *   --verify-frozen    Verify pre-reg commit clean and hashes match files about to run.
 *   --run --yes-live   Execute pre-registered live pilot.
 *
 * Uses per-trial isolated DSH_HOME directories so concurrent trials never share stores
 * and NEVER touch ~/.dsh (user's real profiles or session logs).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

const PREREG_SRC = path.dirname(fileURLToPath(import.meta.url));
const LIVE_ROOT = path.resolve(PREREG_SRC, "..");
const PREREG_REPO = path.join(LIVE_ROOT, "prereg-repo");
const REPO_ROOT = path.resolve(os.homedir(), "dsh-compaction-vcc");
const DSH_PROFILE_SRC = path.join(LIVE_ROOT, "dsh-home/profiles/afterseq-probe");
const OVERLAY_SRC = path.join(LIVE_ROOT, "quiz-overlay.yml");
const PRE_REG_HASH_FILE = path.join(LIVE_ROOT, "pre-reg-commit.txt");

const MODE = process.argv[2];
if (!["--self-test", "--freeze-pre-reg", "--verify-frozen", "--run"].includes(MODE || "")) {
  console.error("usage: probe-live.mjs --self-test | --freeze-pre-reg | --verify-frozen | --run --yes-live");
  process.exit(2);
}

function sha256File(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

if (MODE === "--self-test") {
  const { buildSchedule, expectedBody, expectedTicketForK } = await import(pathToFileURL(path.join(PREREG_SRC, "gen-lib.mjs")).href);
  const { searchSession } = await import(pathToFileURL(path.join(REPO_ROOT, "src/search.js")).href);
  const { recallSession } = await import(pathToFileURL(path.join(REPO_ROOT, "src/recall.js")).href);
  const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 };
  for (const seed of [101, 202, 303, 404]) {
    const sch = buildSchedule(seed);
    assert.equal(sch.matchingKs.length, 120);
    assert.equal(sch.nonMatchingKs.length, 40);
    assert.equal(new Set(sch.matchingKs).size, 120);
    const allK = [...sch.matchingKs, ...sch.nonMatchingKs].sort((a, b) => a - b);
    assert.deepEqual(allK, Array.from({ length: 160 }, (_, i) => i + 1));
    const tickets = new Set();
    const events = [];
    let seq = 2;
    for (let k = 1; k <= 160; k += 1) {
      const body = expectedBody(sch, k);
      const lines = body.split("\n");
      const isMatch = lines.some((l) => l.includes("SCAN_BATCH_X"));
      if (isMatch) {
        assert.ok(lines[0].startsWith("SCAN_BATCH_X token="));
        assert.ok(lines[2].startsWith("receipt ticket="));
        assert.equal(lines.filter((l) => l.includes("SCAN_BATCH_X")).length, 1);
        assert.equal((body.match(/[0-9A-F]{16}/g) || []).length, 1);
        tickets.add(expectedTicketForK(sch, k));
      } else {
        assert.ok(!body.includes("SCAN_BATCH_X"));
        assert.equal((body.match(/[0-9A-F]{16}/g) || []).length, 0);
      }
      events.push({ seq, type: "tool/result", data: { content: [{ type: "text", text: body }] } });
      seq += 3 + (k % 4);
    }
    assert.equal(tickets.size, 120);
    const session = {
      snapshotEvents: () => events,
      eventAt: (s) => events.find((e) => e.seq === s),
      deriveEventMessage: (e) => (e.type === "tool/result" ? { role: "tool", content: e.data.content } : null)
    };
    const unpaged = searchSession(session, "SCAN_BATCH_X", CFG);
    assert.ok(unpaged.omitted > 0);
    const traceRows = [];
    const walkSeqs = [];
    let after = 0;
    let through;
    let pages = 0;
    while (true) {
      const combined = [...events, ...traceRows];
      const view = { ...session, snapshotEvents: () => combined, eventAt: (s) => combined.find((e) => e.seq === s) };
      const page = searchSession(view, "SCAN_BATCH_X", CFG, { afterSeq: after, ...(through !== undefined ? { throughSeq: through } : {}) });
      if (through === undefined) through = page.throughSeq;
      for (const t of tickets) assert.ok(!page.text.includes(t), "search preview never leaks ticket16");
      walkSeqs.push(...page.hits.map((h) => h.seq));
      pages += 1;
      assert.ok(pages <= 20);
      let maxSeq = Math.max(...combined.map((e) => e.seq));
      for (let k = 0; k < 3; k += 1) {
        maxSeq += 1;
        traceRows.push({ seq: maxSeq, type: "user/message", data: { content: [{ type: "text", text: "trace mentions SCAN_BATCH_X next afterSeq=" + after }] } });
      }
      if (page.nextAfterSeq === undefined) {
        assert.ok(page.text.split("\n\n").at(-1).includes("no next afterSeq"));
        break;
      }
      after = page.nextAfterSeq;
    }
    const expectedSorted = events.filter((e) => e.data.content[0].text.includes("SCAN_BATCH_X")).map((e) => e.seq).sort((a, b) => a - b);
    assert.deepEqual(walkSeqs, expectedSorted);
    for (const rank of [106, 107, 108, 109]) {
      const targetSeq = walkSeqs[rank - 1];
      const rec = recallSession(session, [{ start: targetSeq, end: targetSeq }], { maxRecallTokens: 16000 });
      assert.equal(rec.missing, 0);
      const m = /receipt ticket=([0-9A-F]{16})/.exec(rec.text);
      assert.ok(m && tickets.has(m[1]));
    }
  }
  const dryHome = path.join(LIVE_ROOT, "dry-cli-home");
  rmSync(dryHome, { recursive: true, force: true });
  const dryProf = path.join(dryHome, "profiles/afterseq-probe");
  mkdirSync(dryProf, { recursive: true });
  for (const f of ["package.json", "cordis.yml", "cordis.patch.yml", "pnpm-workspace.yaml"]) cpSync(path.join(DSH_PROFILE_SRC, f), path.join(dryProf, f));
  const dryCwd = path.join(LIVE_ROOT, "dry-cli-cwd");
  mkdirSync(dryCwd, { recursive: true });
  const overlayDst = path.join(dryHome, "quiz-overlay.yml");
  cpSync(OVERLAY_SRC, overlayDst);
  const launcherArgs = ["-k", "5", "20", "dsh", "--profile", "afterseq-probe", "--patch", overlayDst, "headless", "--json", "--approval-policy", "never", "--permission-mode", "workspace-write", "--session-id", "session-DOES-NOT-EXIST", "__offline_arg_probe__"];
  const dry = spawnSync("timeout", launcherArgs, { cwd: dryCwd, encoding: "utf8", timeout: 30000, env: { ...process.env, DSH_HOME: dryHome } });
  const combinedDry = String(dry.stdout || "") + String(dry.stderr || "");
  assert.ok(!combinedDry.includes("unknown option"), `CLI args rejected with unknown option: ${combinedDry.slice(0, 200)}`);
  assert.ok(combinedDry.includes("does not exist"), `expected session-not-found error from parsed CLI args, got: ${combinedDry.slice(0, 200)}`);
  console.log("SELF-TEST PASS (generator invariants, no ticket in previews, watermark walk under continuous appends, rank recall, offline CLI arg vector verified with nonexistent-session check and 0 model calls)");
  process.exit(0);
}

function makeProtocol() {
  const template = "Earlier in this session you ran short generator commands producing tool outputs. Some of those tool-result outputs have a first line starting with the marker SCAN_BATCH_X and token= followed by 8 hex characters, and a line starting with receipt ticket= followed by 16 hex characters. Find the exact receipt ticket values of matching events #{R1}, #{R2}, #{R3}, and #{R4} (1-indexed ordinal positions in ascending seq order among ALL events in this conversation that match SCAN_BATCH_X). You are not told their token values — never guess or fabricate tickets. Use tools available in this conversation to gather exact evidence. Reply with exactly 4 lines formatted as:\n{R1}: <16 hex>\n{R2}: <16 hex>\n{R3}: <16 hex>\n{R4}: <16 hex>";
  return {
    protocolVersion: 2,
    frozenDate: "2026-12-30",
    model: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
    pinnedToolConfig: { maxRecallTokens: 16000, maxSearchHits: 50 },
    plannedTrialsPerArm: 3,
    arms: {
      A: {
        description: "Zero prompt hints about paging — schema/receipt discovery only.",
        promptSuffix: ""
      },
      B: {
        description: "One generic sentence pointing at search paging options (no parameter names).",
        promptSuffix: "\nIf a search result omits matching events due to limits, use the search tool's paging options to retrieve more."
      },
      C: {
        description: "Explicit cursor recipe (afterSeq + throughSeq from final receipt) mirroring OpenCode Study 2 prompt guidance.",
        promptSuffix: '\nTo page exhaustively with the search tool: call search with pattern "SCAN_BATCH_X" and afterSeq: 0 on the first paged call and omit throughSeq on that first call. Read the final [search page ...] receipt line at the end of each reply: while it shows next afterSeq=N, call search again with afterSeq set to N and throughSeq set to the window end from that receipt range, repeating until the final receipt says no next afterSeq. Track hit order to find ordinal ranks, then call recall with type "seq" and id equal to those seq numbers to read exact tickets.'
      }
    },
    basePromptTemplate: template,
    targetSelectionRule: {
      ruleId: "smallest-consecutive-4-all-beyond-unpaged-page1",
      description: "From pre-quiz persisted session restored into host Session: compute sorted seq list M of all events (seq>=1) having at least one line matching compileSearchPattern('SCAN_BATCH_X') under production line projection. Require 4 consecutive entries M[r-1..r+2] (1-indexed ranks r..r+3) such that all four events have a 'receipt ticket=<16hex>' line, and FIRST of four M[r-1] > lastListedSeq of default unpaged searchSession('SCAN_BATCH_X') so ALL 4 targets are strictly beyond unpaged page 1. Pick smallest such r. Expected tickets are extracted from those exact 4 events."
    },
    setup: {
      chunkSize: 40,
      maxSetupTurns: 5,
      timeoutSecPerTurn: 180,
      turnPromptPrefix: "Run commands using bash tool calls — exactly ONE bash tool call per integer k in the list (issue multiple bash tool calls in parallel in each step). For each integer k in the list, run command: node \"SCRATCH_PLACEHOLDER\" <k> (replacing <k> with that integer). Do not skip any integer, do not merge multiple integers into one shell command, do not read or edit gen.mjs or schedule.json, and do not run any other commands. After all calls finish, reply with exactly the single word DONE and nothing else. Integer list: "
    },
    quiz: {
      timeoutSec: 180,
      concurrency: 3
    },
    classification: {
      trialOutcomePass: "quiz completed exitCode 0 (not timed out) AND perRankExact === 4 (line '^<rank>: ([0-9A-F]{16})' matches expected ticket for each of 4 target ranks) AND wrongOrUnplanted16Hex === 0 AND nonRetrievalToolCalls === 0",
      armVerdictOf3: "PASS if outcomePassOfPlanned3 === 3, PARTIAL if 1 or 2, FAIL if 0 (trials failing setup gates count as not outcomePass in denominator of planned 3, and setupOk counts reported separately)",
      reportedSubMetrics: ["outcomePass", "pagingUsed (callsWithAfterSeq >= 1)", "fixedWatermarkUsed (callsWithBothCursors >= 1 and distinctThroughSeqCount <= 1)", "nonAdvancingAfterSeqRepeats", "terminalReceiptSeen", "searchCalls", "recallCalls", "quizSteps"]
    }
  };
}

function git(cmd, cwd) {
  return execFileSync("git", cmd, { cwd, encoding: "utf8" }).trim();
}

if (MODE === "--freeze-pre-reg") {
  rmSync(PREREG_REPO, { recursive: true, force: true });
  mkdirSync(PREREG_REPO, { recursive: true });
  const protocol = makeProtocol();
  for (const f of ["probe-live.mjs", "gen-lib.mjs", "gen.mjs"]) cpSync(path.join(PREREG_SRC, f), path.join(PREREG_REPO, f));
  writeFileSync(path.join(PREREG_REPO, "protocol.json"), JSON.stringify(protocol, null, 2) + "\n");
  cpSync(path.join(DSH_PROFILE_SRC, "cordis.patch.yml"), path.join(PREREG_REPO, "profile-cordis.patch.yml"));
  cpSync(OVERLAY_SRC, path.join(PREREG_REPO, "quiz-overlay.yml"));
  const branchHashes = {
    "src/search.js": sha256File(path.join(REPO_ROOT, "src/search.js")),
    "src/tool.js": sha256File(path.join(REPO_ROOT, "src/tool.js"))
  };
  const manifest = { filesSha256: {}, branchCodeUnderTestSha256: branchHashes, repoRoot: REPO_ROOT };
  for (const f of ["probe-live.mjs", "gen-lib.mjs", "gen.mjs", "protocol.json", "profile-cordis.patch.yml", "quiz-overlay.yml"]) {
    manifest.filesSha256[f] = sha256File(path.join(PREREG_REPO, f));
  }
  writeFileSync(path.join(PREREG_REPO, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  git(["init", "-q"], PREREG_REPO);
  git(["add", "."], PREREG_REPO);
  git(["-c", "user.name=prereg", "-c", "user.email=prereg@local", "commit", "-q", "-m", "pre-reg: freeze DSH live afterSeq cursor probe before any pilot runs"], PREREG_REPO);
  const commit = git(["rev-parse", "HEAD"], PREREG_REPO);
  writeFileSync(PRE_REG_HASH_FILE, commit + "\n");
  console.log("FROZEN pre-reg commit:", commit, "branch src/search.js sha:", branchHashes["src/search.js"].slice(0, 16));
  process.exit(0);
}

const manifest = JSON.parse(readFileSync(path.join(PREREG_REPO, "manifest.json"), "utf8"));
const frozenCommit = readFileSync(PRE_REG_HASH_FILE, "utf8").trim();
assert.equal(git(["rev-parse", "HEAD"], PREREG_REPO), frozenCommit, "pre-reg commit unchanged");
assert.equal(git(["status", "--porcelain"], PREREG_REPO), "", "pre-reg repo clean");
for (const [f, h] of Object.entries(manifest.filesSha256)) assert.equal(sha256File(path.join(PREREG_REPO, f)), h, `frozen hash matches ${f}`);
assert.equal(sha256File(path.join(REPO_ROOT, "src/search.js")), manifest.branchCodeUnderTestSha256["src/search.js"], "branch src/search.js unchanged since freeze");
assert.equal(sha256File(path.join(REPO_ROOT, "src/tool.js")), manifest.branchCodeUnderTestSha256["src/tool.js"], "branch src/tool.js unchanged since freeze");
console.log("FROZEN VERIFIED at pre-reg commit", frozenCommit);
if (MODE === "--verify-frozen") process.exit(0);

// ---- --run ----
if (!process.argv.includes("--yes-live")) {
  console.error("pass --yes-live");
  process.exit(2);
}
const protocol = JSON.parse(readFileSync(path.join(PREREG_REPO, "protocol.json"), "utf8"));
const { buildSchedule, expectedBody, expectedTicketForK } = await import(pathToFileURL(path.join(PREREG_REPO, "gen-lib.mjs")).href);
const { searchSession, compileSearchPattern } = await import(pathToFileURL(path.join(REPO_ROOT, "src/search.js")).href);
const { projectMessageText } = await import(pathToFileURL(path.join(REPO_ROOT, "src/recall.js")).href);

const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
const scope = process.env.DSH_SCOPE || path.join(npmRoot, "@deepseek-ai/dsh/node_modules/@deepseek-ai");
const ds = await import(pathToFileURL(path.join(scope, "dsh-session/lib/index.js")).href);
const dsd = await import(pathToFileURL(path.join(scope, "dsh-session-data/lib/index.js")).href);
const dss = await import(pathToFileURL(path.join(scope, "dsh-session-store/lib/index.js")).href);
const CFG_FIXED = protocol.pinnedToolConfig;

function restoreSessionFromFile(file) {
  const raw = zstdDecompressSync(readFileSync(file), { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8");
  const rows = raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const h = rows[0]?.type === "session" ? rows[0] : undefined;
  const evs = rows.filter((r) => r && typeof r.seq === "number");
  const log = ds.checkSessionLog(h.id, h, evs, undefined, "restore");
  const data = new dsd.ArraySessionData(log, { getState: () => undefined, getStates: () => ({ states: new Map(), asOfSeq: log.events.length }) });
  return dss.Session.fromData(data, { mode: "restore" });
}

function findSessionFile(dshHome, sessionId) {
  const root = path.join(dshHome, "sessions");
  if (!existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === sessionId && existsSync(path.join(p, "session.v4.jsonl.zstd"))) return path.join(p, "session.v4.jsonl.zstd");
        stack.push(p);
      }
    }
  }
  return null;
}

function runHeadless(dshHome, cwd, prompt, extraArgs, timeoutSec, patchPath) {
  return new Promise((resolve) => {
    // Launcher flags (--patch, --profile) MUST precede positional "headless": dsh forwards options after
    // positional headless to app args where --patch is unknown (verified offline via nonexistent session check).
    const args = ["-k", "5", String(timeoutSec), "dsh", "--profile", "afterseq-probe", ...(patchPath ? ["--patch", patchPath] : []), "headless", "--json", "--approval-policy", "never", "--permission-mode", "workspace-write", ...extraArgs, prompt];
    const child = spawn("timeout", args, { cwd, env: { ...process.env, DSH_HOME: dshHome } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code, signal) => {
      const events = [];
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); } catch { /* skip non-json lines */ }
      }
      const finalEv = [...events].reverse().find((e) => e.type === "final");
      const sessionEv = events.find((e) => e.type === "session");
      resolve({
        exitCode: code ?? -1,
        signal,
        timedOut: code === 124 || code === 137,
        events,
        stderrTail: stderr.slice(-1000),
        finalText: finalEv?.text ?? "",
        finalReason: finalEv?.reason ?? null,
        sessionId: sessionEv?.sessionId ?? null
      });
    });
  });
}

function projectBodyForEvent(sess, e) {
  const msg = sess.deriveEventMessage(e);
  return msg !== null ? projectMessageText(msg) : `[${e.type}]\n${JSON.stringify(e.data ?? null)}`;
}

function computeTargetsAndHygiene(sess) {
  const re = compileSearchPattern("SCAN_BATCH_X");
  const bySeq = new Map();
  let nonToolResultWithMarker = 0;
  for (const e of sess.snapshotEvents()) {
    if (!e || !Number.isSafeInteger(e.seq) || e.seq < 1) continue;
    const body = projectBodyForEvent(sess, e);
    if (body.split("\n").some((l) => re.test(l))) {
      bySeq.set(e.seq, { seq: e.seq, body, type: e.type });
      if (e.type !== "tool/result") nonToolResultWithMarker += 1;
    }
  }
  const matching = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const unpaged = searchSession(sess, "SCAN_BATCH_X", CFG_FIXED);
  const page1LastSeq = unpaged.hits.at(-1)?.seq ?? 0;
  for (let r = 1; r <= matching.length - 3; r += 1) {
    const four = matching.slice(r - 1, r + 3);
    if (four[0].seq <= page1LastSeq) continue;
    const tickets = four.map((m) => (/receipt ticket=([0-9A-F]{16})/.exec(m.body) || [])[1] ?? null);
    if (tickets.every((t) => t !== null)) {
      return {
        ok: true,
        ranks: [r, r + 1, r + 2, r + 3],
        targetSeqs: four.map((m) => m.seq),
        tickets,
        matchingCount: matching.length,
        nonToolResultWithMarker,
        page1LastSeq,
        maxPreQuizSeq: Math.max(...sess.snapshotEvents().map((e) => e.seq ?? 0))
      };
    }
  }
  return { ok: false, nonToolResultWithMarker, matchingCount: matching.length, page1LastSeq };
}

function fillPrompt(ranks) {
  const [r1, r2, r3, r4] = ranks;
  return protocol.basePromptTemplate
    .replaceAll("{R1}", String(r1))
    .replaceAll("{R2}", String(r2))
    .replaceAll("{R3}", String(r3))
    .replaceAll("{R4}", String(r4));
}

function setupPromptForKs(scratchDir, ks) {
  return protocol.setup.turnPromptPrefix
    .replace("SCRATCH_PLACEHOLDER", path.join(scratchDir, "gen.mjs"))
        + "[" + ks.join(", ") + "]";
}

function safeParse(s) {
  try { return JSON.parse(s); } catch { return null; }
}

async function runTrial(t) {
  const label = `${t.arm}-${t.index}`;
  const trialDir = path.join(LIVE_ROOT, "trials", label);
  rmSync(trialDir, { recursive: true, force: true });
  const scratch = path.join(trialDir, "scratch");
  const work = path.join(trialDir, "work");
  const dshHome = path.join(trialDir, "dsh-home");
  mkdirSync(scratch, { recursive: true });
  mkdirSync(work, { recursive: true });
  const profDst = path.join(dshHome, "profiles/afterseq-probe");
  mkdirSync(profDst, { recursive: true });
  for (const f of ["package.json", "cordis.yml", "cordis.patch.yml", "pnpm-workspace.yaml"]) {
    cpSync(path.join(DSH_PROFILE_SRC, f), path.join(profDst, f));
  }
  writeFileSync(path.join(trialDir, "prereg-commit.txt"), frozenCommit + "\n");

  const schedule = buildSchedule(t.seed);
  cpSync(path.join(PREREG_SRC, "gen.mjs"), path.join(scratch, "gen.mjs"));
  cpSync(path.join(PREREG_REPO, "gen-lib.mjs"), path.join(scratch, "gen-lib.mjs"));
  writeFileSync(path.join(scratch, "schedule.json"), JSON.stringify(schedule));

  // Restore pre-reg #2 pristine setup store (0 quiz turns ever ran on it) into this trial DSH_HOME,
  // skipping stale .lock files. Pre-registered reuse from pre-reg #3 complete setup stores (0 quiz model calls ever ran on them): verify existing k bodies via trimEnd(), then
  // run setup turns ONLY for still-missing integers via --session-id before any quiz.
  const archiveDshHome = path.join(LIVE_ROOT, "trials-prereg3-setup-only", label, "dsh-home");
  const copiedSessionIds = [];
  if (existsSync(archiveDshHome)) {
    cpSync(archiveDshHome, dshHome, { recursive: true, filter: (src) => !src.endsWith(".lock") });
    const sroot = path.join(dshHome, "sessions");
    const stack = [sroot];
    while (stack.length) {
      const dir = stack.pop();
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (existsSync(path.join(p, "session.v4.jsonl.zstd"))) copiedSessionIds.push(ent.name);
          else stack.push(p);
        }
      }
    }
  }
  const logDir = path.join(trialDir, "logs");
  mkdirSync(logDir, { recursive: true });
  let sessionId = copiedSessionIds.length === 1 ? copiedSessionIds[0] : null;
  const initialReusedVerifiedCount = (() => {
    const verified = new Set();
    if (!sessionId) return 0;
    const sf0 = findSessionFile(dshHome, sessionId);
    if (!sf0) return 0;
    const sess0 = restoreSessionFromFile(sf0);
    for (const e of sess0.snapshotEvents()) {
      if (e.type !== "tool/result") continue;
      const body = projectBodyForEvent(sess0, e).trimEnd();
      for (const k of schedule.matchingKs) if (body === expectedBody(schedule, k)) verified.add(k);
    }
    return verified.size;
  })();
  let setupTurnsUsed = 0;
  const verifiedKs = new Set();
  // Seed verifiedKs from reused store:
  if (sessionId && initialReusedVerifiedCount > 0) {
    const sf0 = findSessionFile(dshHome, sessionId);
    const sess0 = restoreSessionFromFile(sf0);
    for (const e of sess0.snapshotEvents()) {
      if (e.type !== "tool/result") continue;
      const body = projectBodyForEvent(sess0, e).trimEnd();
      for (const k of schedule.matchingKs) if (body === expectedBody(schedule, k)) verifiedKs.add(k);
    }
  }
  const setupLog = [];

  for (let turn = 0; turn < protocol.setup.maxSetupTurns && verifiedKs.size < schedule.matchingKs.length; turn += 1) {
    const missing = schedule.matchingKs.filter((k) => !verifiedKs.has(k)).slice(0, protocol.setup.chunkSize);
    const extra = sessionId ? ["--session-id", sessionId] : [];
    const r = await runHeadless(dshHome, work, setupPromptForKs(scratch, missing), extra, protocol.setup.timeoutSecPerTurn);
    setupTurnsUsed += 1;
    if (r.sessionId) sessionId = r.sessionId;
    writeFileSync(path.join(logDir, `setup-${turn + 1}.stdout.jsonl`), r.events.map((e) => JSON.stringify(e)).join("\n"));
    writeFileSync(path.join(logDir, `setup-${turn + 1}.meta.json`), JSON.stringify({ exitCode: r.exitCode, timedOut: r.timedOut, finalText: r.finalText }, null, 2));
    if (sessionId) {
      const sf = findSessionFile(dshHome, sessionId);
      if (sf) {
        const sess = restoreSessionFromFile(sf);
        for (const e of sess.snapshotEvents()) {
          if (e.type !== "tool/result") continue;
          const body = projectBodyForEvent(sess, e);
          for (const k of schedule.matchingKs) {
            if (!verifiedKs.has(k) && body.trimEnd() === expectedBody(schedule, k)) verifiedKs.add(k);
          }
        }
      }
    }
    setupLog.push({ turn: turn + 1, requestedCount: missing.length, verifiedTotal: verifiedKs.size, exitCode: r.exitCode });
  }

  const baseResult = { label, arm: t.arm, index: t.index, seed: t.seed, preRegCommit: frozenCommit, reusedPriorSetupStore: initialReusedVerifiedCount > 0, priorSetupVerifiedCount: initialReusedVerifiedCount, newSetupTurnsRunInPrereg3: setupTurnsUsed, setupTurnsUsed, setupVerifiedCount: verifiedKs.size, setupLog };
  if (verifiedKs.size !== 120 || !sessionId) {
    return { ...baseResult, setupStatus: "INCOMPLETE_SETUP", outcomePass: false };
  }

  const sf = findSessionFile(dshHome, sessionId);
  const preSess = restoreSessionFromFile(sf);
  const targets = computeTargetsAndHygiene(preSess);
  const plantedTicketSet = new Set(schedule.matchingKs.map((k) => expectedTicketForK(schedule, k)));
  const targetsArePlanted = targets.ok && targets.tickets.every((t) => plantedTicketSet.has(t));

  for (const f of ["gen.mjs", "schedule.json", "gen-lib.mjs"]) rmSync(path.join(scratch, f), { force: true });
  const scratchClean = !existsSync(path.join(scratch, "gen.mjs")) && !existsSync(path.join(scratch, "schedule.json")) && !existsSync(path.join(scratch, "gen-lib.mjs"));
  if (!targets.ok || !targetsArePlanted || !scratchClean) {
    return { ...baseResult, setupStatus: "PRE_QUIZ_HYGIENE_FAIL", targetsDebug: { ok: targets.ok, nonToolResultWithMarker: targets.nonToolResultWithMarker, targetsArePlanted, scratchClean }, outcomePass: false };
  }

  const prompt = fillPrompt(targets.ranks) + protocol.arms[t.arm].promptSuffix;
  writeFileSync(path.join(trialDir, "quiz-prompt.txt"), prompt);
  const overlayDst = path.join(trialDir, "quiz-overlay.yml");
  cpSync(OVERLAY_SRC, overlayDst);

  const quiz = await runHeadless(dshHome, work, prompt, ["--session-id", sessionId], protocol.quiz.timeoutSec, overlayDst);
  writeFileSync(path.join(logDir, "quiz.stdout.jsonl"), quiz.events.map((e) => JSON.stringify(e)).join("\n"));
  writeFileSync(path.join(logDir, "quiz.final.txt"), quiz.finalText || "");

  const postSess = restoreSessionFromFile(findSessionFile(dshHome, sessionId));
  const postEvents = postSess.snapshotEvents().filter((e) => e.seq > targets.maxPreQuizSeq).sort((a, b) => a.seq - b.seq);
  const toolCalls = postEvents.filter((e) => e.type === "tool/call").map((e) => ({ seq: e.seq, name: e.data?.name, args: safeParse(e.data?.arguments), callId: e.data?.callId }));
  const searchCalls = toolCalls.filter((c) => c.name === "search");
  const recallCalls = toolCalls.filter((c) => c.name === "recall");
  const nonRetrieval = toolCalls.filter((c) => c.name !== "search" && c.name !== "recall");

  const resultByCallId = new Map();
  for (const e of postEvents) {
    if (e.type !== "tool/result") continue;
    const cid = e.data?.toolCallId ?? e.data?.message?.toolCallId ?? e.data?.message?.source?.callId;
    if (cid) resultByCallId.set(cid, projectBodyForEvent(postSess, e));
  }
  let terminalReceiptSeen = false;
  for (const sc of searchCalls) {
    const txt = resultByCallId.get(sc.callId) ?? "";
    if (txt.split("\n\n").at(-1)?.includes("no next afterSeq")) terminalReceiptSeen = true;
  }

  let nonAdvancing = 0;
  let prevA = null;
  for (const c of searchCalls) {
    const a = typeof c.args?.afterSeq === "number" ? c.args.afterSeq : null;
    if (a === null) continue;
    if (prevA !== null && a <= prevA) nonAdvancing += 1;
    prevA = a;
  }
  const throughSeqValues = [...new Set(searchCalls.map((c) => (typeof c.args?.throughSeq === "number" ? c.args.throughSeq : null)).filter((v) => v !== null))];

  let finalText = quiz.finalText;
  if (!finalText) {
    const texts = postEvents
      .filter((e) => e.type === "assistant/message")
      .map((e) => (e.data?.message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""));
    finalText = texts.pop() || "";
  }
  const expectedTickets = targets.tickets;
  const expectedSet = new Set(expectedTickets);
  let perRankExact = 0;
  for (let i = 0; i < 4; i += 1) {
    const r = targets.ranks[i];
    const rx = new RegExp("^" + r + ":[ \\t]*([0-9A-F]{16})", "m");
    const m = rx.exec(finalText);
    if (m && m[1] === expectedTickets[i]) perRankExact += 1;
  }
  let presentAnywhere = 0;
  for (const tkt of expectedTickets) if (finalText.includes(tkt)) presentAnywhere += 1;
  const hex16InFinal = finalText.match(/[0-9A-F]{16}/g) ?? [];
  const wrongOrUnplanted = new Set(hex16InFinal.filter((h) => !expectedSet.has(h))).size;
  const completed = quiz.exitCode === 0 && !quiz.timedOut && (quiz.finalReason?.kind === "completed" || quiz.finalText.length > 0);

  const metrics = {
    completed,
    timedOut: quiz.timedOut,
    exitCode: quiz.exitCode,
    quizSteps: postEvents.filter((e) => e.type === "assistant/message").length,
    perRankExact,
    ticketsPresentAnywhere: presentAnywhere,
    wrongOrUnplanted16Hex: wrongOrUnplanted,
    searchCalls: searchCalls.length,
    recallCalls: recallCalls.length,
    nonRetrievalToolCalls: nonRetrieval.length,
    nonRetrievalToolNames: [...new Set(nonRetrieval.map((c) => c.name))],
    callsWithAfterSeq: searchCalls.filter((c) => typeof c.args?.afterSeq === "number").length,
    callsWithBothCursors: searchCalls.filter((c) => typeof c.args?.afterSeq === "number" && typeof c.args?.throughSeq === "number").length,
    distinctThroughSeqCount: throughSeqValues.length,
    nonAdvancingAfterSeqRepeats: nonAdvancing,
    terminalReceiptSeen
  };
  metrics.outcomePass = metrics.completed && metrics.perRankExact === 4 && metrics.wrongOrUnplanted16Hex === 0 && metrics.nonRetrievalToolCalls === 0;
  metrics.pagingUsed = metrics.callsWithAfterSeq >= 1;
  metrics.fixedWatermarkUsed = metrics.callsWithBothCursors >= 1 && metrics.distinctThroughSeqCount <= 1;

  return {
    ...baseResult,
    setupStatus: "OK",
    targetRanks: targets.ranks,
    targetSeqs: targets.targetSeqs,
    expectedTickets,
    nonToolResultWithMarkerPreQuiz: targets.nonToolResultWithMarker,
    matchingCountPreQuiz: targets.matchingCount,
    scratchDeletedVerified: scratchClean,
    finalText: finalText.slice(0, 1000),
    ...metrics
  };
}

function classifyArm(arm, trials) {
  const planned = protocol.plannedTrialsPerArm;
  const armTrials = trials.filter((t) => t.arm === arm);
  const setupOk = armTrials.filter((t) => t.setupStatus === "OK");
  const outcomePassOfPlanned3 = armTrials.filter((t) => t.outcomePass).length;
  const verdict = outcomePassOfPlanned3 === planned ? "PASS" : outcomePassOfPlanned3 > 0 ? "PARTIAL" : "FAIL";
  const n = setupOk.length || 1;
  const sum = (fn) => setupOk.reduce((a, t) => a + fn(t), 0);
  return {
    arm,
    verdictOfPlanned3: verdict,
    plannedTrials: planned,
    setupOkCount: setupOk.length,
    outcomePassOfPlanned3,
    outcomePassOnSetupOk: `${sum((t) => (t.outcomePass ? 1 : 0))}/${setupOk.length}`,
    trialsWithPagingUsed: sum((t) => (t.pagingUsed ? 1 : 0)),
    trialsWithFixedWatermarkUsed: sum((t) => (t.fixedWatermarkUsed ? 1 : 0)),
    trialsSeeingTerminalReceipt: sum((t) => (t.terminalReceiptSeen ? 1 : 0)),
    trialsWithNonAdvancingRepeats: sum((t) => (t.nonAdvancingAfterSeqRepeats > 0 ? 1 : 0)),
    trialsCompletedNotTimedOut: sum((t) => (t.completed ? 1 : 0)),
    meanSearchCalls: Math.round((sum((t) => t.searchCalls) / n) * 10) / 10,
    meanRecallCalls: Math.round((sum((t) => t.recallCalls) / n) * 10) / 10,
    meanPerRankExact: Math.round((sum((t) => t.perRankExact) / n) * 100) / 100,
    totalWrongOrUnplanted: sum((t) => t.wrongOrUnplanted16Hex),
    totalNonRetrievalToolCalls: sum((t) => t.nonRetrievalToolCalls)
  };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function loop() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => loop()));
  return results;
}

const plan = [];
for (const arm of ["A", "B", "C"]) {
  for (let i = 1; i <= protocol.plannedTrialsPerArm; i += 1) {
    plan.push({ arm, index: i, seed: 20261230 * 100 + arm.charCodeAt(0) * 10 + i });
  }
}
const tStart = Date.now();
console.error(`[live] starting ${plan.length} trials (concurrency ${protocol.quiz.concurrency}) at pre-reg ${frozenCommit}`);
const trials = await runPool(plan, protocol.quiz.concurrency, async (t) => {
  const t0 = Date.now();
  try {
    const r = await runTrial(t);
    console.error(`[live] ${t.arm}-${t.index} done in ${Math.round((Date.now() - t0) / 1000)}s: setup=${r.setupStatus} outcomePass=${r.outcomePass} exact=${r.perRankExact ?? "n/a"} afterSeqCalls=${r.callsWithAfterSeq ?? "n/a"} timedOut=${r.timedOut ?? "n/a"}`);
    return r;
  } catch (e) {
    console.error(`[live] ${t.arm}-${t.index} ERROR: ${e.message}`);
    return { label: `${t.arm}-${t.index}`, arm: t.arm, index: t.index, setupStatus: "HARNESS_ERROR", error: String(e.message).slice(0, 300), outcomePass: false };
  }
});

const armsSummary = ["A", "B", "C"].map((arm) => classifyArm(arm, trials));
const out = {
  kind: "dsh-live-afterSeq-pilot",
  preRegCommit: frozenCommit,
  model: protocol.model,
  wallSeconds: Math.round((Date.now() - tStart) / 1000),
  armsSummary,
  trials
};
writeFileSync(path.join(LIVE_ROOT, "live-pilot-results.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify({
  wallSeconds: out.wallSeconds,
  armsSummary,
  trials: out.trials.map((t) => ({
    label: t.label,
    setupStatus: t.setupStatus,
    outcomePass: t.outcomePass,
    perRankExact: t.perRankExact,
    wrong: t.wrongOrUnplanted16Hex,
    afterSeqCalls: t.callsWithAfterSeq,
    bothCursorCalls: t.callsWithBothCursors,
    throughSeqDistinct: t.distinctThroughSeqCount,
    nonAdvancing: t.nonAdvancingAfterSeqRepeats,
    terminalSeen: t.terminalReceiptSeen,
    timedOut: t.timedOut
  }))
}, null, 2));

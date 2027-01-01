#!/usr/bin/env node
/**
 * Pre-registered live A/B DSH pilot harness for `search` `allOf`.
 * Modes:
 *   node probe-allof-live.mjs --self-test
 *   node probe-allof-live.mjs --preflight
 *   node probe-allof-live.mjs --run --yes-live [--work-dir /tmp/...]
 * Zero hardcoded secrets. Reads OPENCODE_GO_API_KEY from environment at runtime only (never logs it).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { PAIRS, buildFixture, buildQuizPrompt, classifyVerdict, lineSeparation, scoreFinalAnswer } from "./gen-lib.mjs";

const BUNDLE = path.dirname(fileURLToPath(import.meta.url));
const CFG_DIR = path.join(BUNDLE, "frozen-profile-config");
const argVal = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const MODE = process.argv.includes("--self-test") ? "--self-test" : process.argv.includes("--preflight") ? "--preflight" : process.argv.includes("--run") ? "--run" : null;
if (!MODE) { console.error("usage: --self-test | --preflight | --run --yes-live [--repo <repo>] [--work-dir <dir>]"); process.exit(2); }
const protocol = JSON.parse(readFileSync(path.join(BUNDLE, "protocol.json"), "utf8"));
const repoDir = path.resolve(argVal("--repo", "/home/jerome/dsh-compaction-vcc"));
const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
const dshPkgRoot = path.join(npmRoot, "@deepseek-ai/dsh");
const scope = path.join(dshPkgRoot, "node_modules/@deepseek-ai");
const reqGlobalDsh = createRequire(path.join(dshPkgRoot, "package.json"));
const YAML = reqGlobalDsh("yaml");

function loadHost() {
  return (async () => {
    const ds = await import(pathToFileURL(path.join(scope, "dsh-session/lib/index.js")).href);
    const dsd = await import(pathToFileURL(path.join(scope, "dsh-session-data/lib/index.js")).href);
    const dss = await import(pathToFileURL(path.join(scope, "dsh-session-store/lib/index.js")).href);
    return { ds, dsd, dss };
  })();
}

function runDsh(dshHome, cwd, prompt, sessionId, patchPath, timeoutSec) {
  return new Promise((resolve) => {
    const args = ["-k", "5", String(timeoutSec), "dsh", "--profile", "allof-probe", ...(patchPath ? ["--patch", patchPath] : []), "headless", "--json", "--approval-policy", "never", "--permission-mode", "workspace-write", ...(sessionId ? ["--session-id", sessionId] : []), prompt];
    const child = spawn("timeout", args, { cwd, env: { ...process.env, DSH_HOME: dshHome } });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", () => {});
    child.on("error", (e) => resolve({ exitCode: -1, timedOut: false, spawnError: String(e), sessionId, finalText: "", finalReason: null }));
    child.on("close", (code) => {
      const evs = [];
      for (const l of out.split("\n")) if (l.trim()) { try { evs.push(JSON.parse(l)); } catch {} }
      const fin = [...evs].reverse().find((e) => e.type === "final");
      const se = evs.find((e) => e.type === "session");
      resolve({ exitCode: code ?? -1, timedOut: code === 124 || code === 137, sessionId: se?.sessionId ?? sessionId, finalText: fin?.text ?? "", finalReason: fin?.reason ?? null });
    });
  });
}

function findSessionFile(dshHome, sessionId) {
  const stack = [path.join(dshHome, "sessions")];
  while (stack.length) {
    const d = stack.pop();
    if (!existsSync(d)) continue;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name === sessionId) { const f = path.join(p, "session.v4.jsonl.zstd"); if (existsSync(f)) return f; } stack.push(p); }
    }
  }
  return null;
}

function restoreFactory(host) {
  return (sf) => {
    const rows = zstdDecompressSync(readFileSync(sf), { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const h = rows[0];
    const evs = rows.filter((r) => r && typeof r.seq === "number");
    const log = host.ds.checkSessionLog(h.id, h, evs, undefined, "restore");
    const data = new host.dsd.ArraySessionData(log, { getState: () => undefined, getStates: () => ({ states: new Map(), asOfSeq: log.events.length }) });
    return host.dss.Session.fromData(data, { mode: "restore" });
  };
}

function setupWorktrees(workRoot) {
  const wtC = path.join(workRoot, "wt-control"), wtT = path.join(workRoot, "wt-treatment");
  for (const [dir, sha] of [[wtC, protocol.controlCommit], [wtT, protocol.treatmentCommit]]) {
    if (existsSync(dir)) { try { unlinkSync(path.join(dir, "node_modules")); } catch {} rmSync(dir, { recursive: true, force: true }); }
    execFileSync("git", ["-C", repoDir, "worktree", "add", "--detach", dir, sha], { stdio: "pipe" });
    symlinkSync(path.join(repoDir, "node_modules"), path.join(dir, "node_modules"), "dir");
  }
  return { wtC, wtT };
}
function teardownWorktrees(wts) {
  if (!wts) return;
  for (const dir of [wts.wtC, wts.wtT]) {
    if (!dir || !existsSync(dir)) continue;
    try { unlinkSync(path.join(dir, "node_modules")); } catch {}
    try { execFileSync("git", ["-C", repoDir, "worktree", "remove", "--force", dir], { stdio: "pipe" }); } catch { rmSync(dir, { recursive: true, force: true }); }
  }
  try { execFileSync("git", ["-C", repoDir, "worktree", "prune"], { stdio: "pipe" }); } catch {}
}
function wtState(dir) {
  const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const status = execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" });
  return { head, clean: status === "" };
}

function writeProfile(dshHome, toolJsPath) {
  const prof = path.join(dshHome, "profiles/allof-probe");
  mkdirSync(prof, { recursive: true });
  for (const f of ["package.json", "cordis.yml", "pnpm-workspace.yaml"]) cpSync(path.join(CFG_DIR, f), path.join(prof, f));
  const patch = readFileSync(path.join(CFG_DIR, "cordis.patch.yml"), "utf8").replace('"__TOOL_JS_PATH__"', JSON.stringify(toolJsPath));
  writeFileSync(path.join(prof, "cordis.patch.yml"), patch);
}

// Collect unique 60 ALOG tool-result rows from a restored Session and check last-line integrity.
function collectLogRows(sess, bodyOf, fx) {
  const byJob = new Map();
  for (const e of sess.snapshotEvents()) {
    if (e.type !== "tool/result") continue;
    const text = bodyOf(sess, e);
    const m = /ALOG job_id=([0-9a-f]{10}) source=(bash|read)/.exec(text);
    if (!m) continue;
    const [, jobId, headerSource] = m;
    if (!fx.jobIds.includes(jobId)) continue;
    const row = { seq: e.seq, job_id: jobId, headerSource, text };
    const prev = byJob.get(jobId);
    if (!prev || row.seq < prev.seq) byJob.set(jobId, row);
  }
  return [...byJob.values()].sort((a, b) => a.seq - b.seq);
}

function buildLiveSpec(sess, bodyOf, fx, controlSearch, treatSearch) {
  const rows = collectLogRows(sess, bodyOf, fx);
  const complete = rows.length === 60 && rows.every((r) => r.text.includes("line=119 status=OK") && r.text.includes(`job_id=${r.job_id}`));
  if (!complete) return { ok: false, reason: "incomplete rows", found: rows.length };
  const shellRows = rows.filter((r) => r.headerSource === "bash"), readRows = rows.filter((r) => r.headerSource === "read");
  if (shellRows.length !== 40 || readRows.length !== 20) return { ok: false, reason: "domain count mismatch" };
  // Cross-check projected body token membership against independent raw generator body membership per job.
  for (const r of rows) {
    const raw = fx.logs.find((l) => l.job_id === r.job_id);
    assert.ok(raw && raw.headerSource === r.headerSource, "headerSource matches generator");
    for (const tok of [fx.A1, fx.B1, fx.C1, fx.A2, fx.B2]) assert.equal(r.text.includes(tok), raw.body.includes(tok), "projected row token membership matches raw generator");
  }
  const specFor = (headerSource, t1, t2) => {
    const dom = rows.filter((r) => r.headerSource === headerSource);
    const minSeq = Math.min(...dom.map((r) => r.seq)), maxSeq = Math.max(...dom.map((r) => r.seq));
    const expected = dom.filter((r) => r.text.includes(t1) && r.text.includes(t2)).map((r) => r.job_id).sort();
    const genExpected = fx.logs.filter((l) => l.headerSource === headerSource && l.body.includes(t1) && l.body.includes(t2)).map((l) => l.job_id).sort();
    assert.equal(JSON.stringify(expected), JSON.stringify(genExpected), "persisted oracle expected equals generator ground truth");
    const expectedSeqs = dom.filter((r) => r.text.includes(t1) && r.text.includes(t2)).map((r) => r.seq).sort((a, b) => a - b);
    // Independent retrieval cross-check: baseline main search(t1) + treatment allOf search(t1, allOf:[t2]) restricted to domain seq range.
    const sPlain = controlSearch(sess, t1, protocol.pinnedToolConfig);
    const plainInDomain = sPlain.hits.map((h) => h.seq).filter((s) => s >= minSeq && s <= maxSeq).sort((a, b) => a - b);
    const domACount = dom.filter((r) => r.text.includes(t1)).length;
    assert.equal(sPlain.omitted, 0, "plain t1 search complete in one page");
    assert.equal(plainInDomain.length, domACount, "plain search domain-filtered seq count matches oracle A count");
    const sAll = treatSearch(sess, t1, protocol.pinnedToolConfig, { allOf: [t2] });
    const allInDomain = sAll.hits.map((h) => h.seq).filter((s) => s >= minSeq && s <= maxSeq).sort((a, b) => a - b);
    assert.equal(JSON.stringify(allInDomain), JSON.stringify(expectedSeqs), "treatment allOf search on real live session equals oracle seqs");
    return { toolName: headerSource, headerSource, minSeq, maxSeq, t1, t2, expected, singleTokenACount: domACount };
  };
  const q1 = specFor("bash", fx.A1, fx.B1), q2 = specFor("read", fx.A2, fx.B2), qneg = specFor("bash", fx.A1, fx.C1);
  const minSeps = q1.expected.map((j) => lineSeparation(rows.find((r) => r.job_id === j).text, fx.A1, fx.B1));
  const cardinalitiesOk = q1.singleTokenACount === 35 && q1.expected.length === 5 && q2.singleTokenACount === 16 && q2.expected.length === 4 && qneg.expected.length === 0 && qneg.singleTokenACount === 35;
  const separationOk = minSeps.every((d) => d >= 60);
  const jobUniverse = fx.jobIds.slice().sort();
  return { ok: cardinalitiesOk && separationOk, cardinalitiesOk, separationOk, q1, q2, qneg, jobUniverse, minJointLineSep: Math.min(...minSeps) };
}

if (MODE === "--self-test") {
  for (let s = 0; s < 40; s += 1) {
    const fx = buildFixture(`selftest-seed-${s}`);
    assert.equal(fx.logs.length, 60);
    assert.equal(fx.logs.filter((l) => l.headerSource === "bash" && l.body.includes(fx.A1)).length, 35);
    assert.equal(fx.logs.filter((l) => l.headerSource === "bash" && l.body.includes(fx.A1) && l.body.includes(fx.B1)).length, 5);
    assert.equal(fx.logs.filter((l) => l.headerSource === "bash" && l.body.includes(fx.A1) && l.body.includes(fx.C1)).length, 0);
    assert.equal(fx.logs.filter((l) => l.headerSource === "bash" && l.body.includes(fx.C1)).length, 5);
    assert.equal(fx.logs.filter((l) => l.headerSource === "read" && l.body.includes(fx.A2)).length, 16);
    assert.equal(fx.logs.filter((l) => l.headerSource === "read" && l.body.includes(fx.A2) && l.body.includes(fx.B2)).length, 4);
  }
  const fx = buildFixture("prompt-test");
  const spec = { jobUniverse: fx.jobIds.slice().sort(), q1: { headerSource: "bash", minSeq: 5, maxSeq: 100, t1: fx.A1, t2: fx.B1, expected: [fx.logs[0].job_id] }, q2: { headerSource: "read", minSeq: 200, maxSeq: 300, t1: fx.A2, t2: fx.B2, expected: [] }, qneg: { headerSource: "bash", minSeq: 5, maxSeq: 100, t1: fx.A1, t2: fx.C1, expected: [] } };
  const good = JSON.stringify({ q1: spec.q1.expected, q2: [], qneg: [] });
  assert.equal(scoreFinalAnswer(good, spec).trialExact, true);
  assert.equal(scoreFinalAnswer("```json\n" + good + "\n```", spec).trialExact, true);
  assert.equal(scoreFinalAnswer(JSON.stringify({ q1: [spec.q1.expected[0], spec.q1.expected[0]], q2: [], qneg: [] }), spec).trialExact, false, "duplicates rejected");
  assert.equal(scoreFinalAnswer("not json", spec).parseOk, false);
  const badFab = scoreFinalAnswer(JSON.stringify({ q1: [spec.q1.expected[0], "dddd777788"], q2: [fx.logs[1].job_id], qneg: ["eeee999900", fx.logs[2].job_id] }), spec);
  // qneg has 2 entries -> negReturnedCount = 2; q1 has 1 out-of-universe id (dddd777788), q2 has fx.logs[1].job_id which IS in universe -> outOfUniverse = 1 -> fabTotal = 3.
  assert.equal(badFab.negReturnedCount, 2); assert.equal(badFab.outOfUniverseCount, 1); assert.equal(badFab.fabTotal, 3);
  const pText = buildQuizPrompt(spec);
  assert.ok(spec.jobUniverse.every((j) => !pText.includes(j)), "quiz prompt leaks zero job_ids");
  assert.ok(!/allOf\b/.test(pText), "quiz prompt is neutral (no allOf mention)");
  // Classifier synthetic vectors:
  const mkRows = (over = {}) => {
    const rows = [];
    for (let k = 0; k < PAIRS; k += 1) {
      rows.push({ arm: "control", pairIndex: k, h1Ok: true, h2Ok: true, h3Ok: true, h4Ok: true, trialExact: true, fabTotal: 0, quizSearchRecallBytes: 20000, vccToolCallCount: 7, ...over.ctrl });
      rows.push({ arm: "treatment", pairIndex: k, h1Ok: true, h2Ok: true, h3Ok: true, h4Ok: true, trialExact: true, fabTotal: 0, quizSearchRecallBytes: 8000, vccToolCallCount: 3, allOfCalls: 3, ...over.treat });
    }
    return rows;
  };
  assert.equal(classifyVerdict(mkRows()).verdict, "LIVE_SUPPORT");
  assert.equal(classifyVerdict(mkRows({ treat: { quizSearchRecallBytes: 18000 } })).verdict, "LIVE_NO_SIGNAL", "byte gate enforced (10% < 35%)");
  assert.equal(classifyVerdict(mkRows({ treat: { trialExact: false } })).verdict, "LIVE_NO_SIGNAL", "exactness non-inferiority enforced");
  assert.equal(classifyVerdict(mkRows({ treat: { fabTotal: 1 } })).verdict, "LIVE_NO_SIGNAL", "fabrication non-inferiority enforced");
  assert.equal(classifyVerdict(mkRows({ treat: { h2Ok: false } })).verdict, "HYGIENE_FAIL", "hygiene fail overrides metrics");
  assert.equal(classifyVerdict(mkRows().map((r, i) => i === 0 ? { ...r, infraError: true } : r)).verdict, "RUN_ERROR");
  assert.equal(classifyVerdict(mkRows().slice(0, 6)).verdict, "RUN_ERROR");
  // Frozen protocol invariants:
  assert.notEqual(protocol.controlCommit, protocol.treatmentCommit);
  assert.deepEqual(protocol.pairOrderAndConcurrency.pairOrder, [["treatment","control"],["control","treatment"],["treatment","control"],["control","treatment"]]);
  console.log("SELF-TEST PASS (pure offline, 0 model calls, 0 external profile paths)");
  process.exit(0);
}

const host = await loadHost();
const restoreSession = restoreFactory(host);

if (MODE === "--preflight") {
  const workRoot = argVal("--work-dir", "/tmp/allof-evidence/preflight-work");
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true });
  let wts;
  const report = { checks: {}, schema: {}, profileDumps: {} };
  try {
    wts = setupWorktrees(workRoot);
    const stC = wtState(wts.wtC), stT = wtState(wts.wtT);
    report.checks.worktreeHeadsPinned = stC.head === protocol.controlCommit && stT.head === protocol.treatmentCommit;
    report.checks.worktreesCleanWithNodeModulesSymlink = stC.clean && stT.clean;
    const srcDiff = execFileSync("git", ["-C", repoDir, "diff", "--name-only", protocol.controlCommit, protocol.treatmentCommit, "--", "src/"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).sort();
    report.checks.srcDiffFiles = srcDiff;
    report.checks.srcDiffLimitedToSearchAndTool = JSON.stringify(srcDiff) === JSON.stringify(["src/search.js", "src/tool.js"]);
    report.checks.packageJsonUnchanged = execFileSync("git", ["-C", repoDir, "diff", "--name-only", protocol.controlCommit, protocol.treatmentCommit, "--", "package.json"], { encoding: "utf8" }).trim() === "";

    const ctrlToolMod = await import(pathToFileURL(path.join(wts.wtC, "src/tool.js")).href);
    const trtToolMod = await import(pathToFileURL(path.join(wts.wtT, "src/tool.js")).href);
    const cTool = ctrlToolMod.defineSearchTool(ctrlToolMod.resolveConfig({}));
    const tTool = trtToolMod.defineSearchTool(trtToolMod.resolveConfig({}));
    report.schema.controlHasAllOf = Boolean(cTool.parameters?.properties?.allOf);
    report.schema.treatmentHasAllOf = Boolean(tTool.parameters?.properties?.allOf);
    report.schema.treatmentAllOfType = tTool.parameters.properties.allOf.type;
    report.schema.treatmentRequiredParams = tTool.parameters.required ?? Object.entries(tTool.parameters.properties).filter(([, v]) => v.required).map(([k]) => k);
    report.checks.armFeatureOk = !report.schema.controlHasAllOf && report.schema.treatmentHasAllOf;

    // Zero-model profile composition check via dsh --dump-config on isolated DSH_HOMEs.
    const baseDis = [], quizDis = [];
    for (const [arm, wt, d] of [["control", wts.wtC, baseDis], ["treatment", wts.wtT, quizDis]]) {
      for (const withOverlay of [false, true]) {
        const tag = `${arm}-${withOverlay ? "quiz" : "base"}`;
        const dh = path.join(workRoot, `dsh-home-${tag}`);
        writeProfile(dh, path.join(wt, "src/tool.js"));
        const overlay = path.join(workRoot, `quiz-overlay-${tag}.yml`);
        cpSync(path.join(CFG_DIR, "quiz-overlay.yml"), overlay);
        const r = spawnSync("timeout", ["-k", "5", "60", "dsh", "--profile", "allof-probe", ...(withOverlay ? ["--patch", overlay] : []), "--dump-config"], { env: { ...process.env, DSH_HOME: dh }, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
        assert.equal(r.status, 0, `--dump-config failed for ${tag}: ${String(r.stderr).slice(0, 500)}`);
        writeFileSync(path.join(workRoot, `dump-${tag}.yml`), r.stdout);
        const tree = YAML.parse(r.stdout);
        const disabledIds = new Set(), toolPaths = [];
        const walk = (x) => {
          if (!x || typeof x !== "object") return;
          if (Array.isArray(x)) { for (const v of x) walk(v); return; }
          if (typeof x.id === "string" && x.disabled === true) disabledIds.add(x.id);
          if (x.id === "tool-recall-live" && typeof x.name === "string") toolPaths.push(x.name);
          for (const v of Object.values(x)) walk(v);
        };
        walk(tree);
        const normPaths = toolPaths.map((p) => p.startsWith("file://") ? fileURLToPath(p) : p); assert.ok(normPaths.some((p) => p === path.join(wt, "src/tool.js")), `${tag} dump mounts correct arm tool.js (${normPaths})`);
        if (withOverlay) {
          const expectedDisabled = ["tool-bash","tool-pwsh","tool-fs","tool-fs-search","tool-subagent","tool-web","tool-jobs","tool-todo"];
          for (const id of expectedDisabled) assert.ok(disabledIds.has(id), `${tag} overlay disables ${id} (saw ${[...disabledIds].join(",")})`);
        }
        report.profileDumps[tag] = { ok: true, disabledCount: disabledIds.size, mountedToolPaths: toolPaths };
      }
    }
    report.checks.allPass = Object.entries(report.checks).filter(([k]) => k !== "allPass").every(([k, v]) => v === true || Array.isArray(v)) && report.checks.armFeatureOk;
  } finally {
    teardownWorktrees(wts);
  }
  writeFileSync(path.join(workRoot, "preflight-report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.checks.allPass ? 0 : 1);
}

// MODE === "--run"
if (!process.argv.includes("--yes-live")) { console.error("Refusing live run without --yes-live (makes paid model calls via OPENCODE_GO_API_KEY)"); process.exit(2); }
if (!process.env.OPENCODE_GO_API_KEY) { console.error("OPENCODE_GO_API_KEY not set in environment"); process.exit(2); }

const workRoot = path.resolve(argVal("--work-dir", `/tmp/allof-evidence/live-run-${Date.now()}`));
mkdirSync(workRoot, { recursive: true });
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(16).slice(2, 6)}`;
const wts = setupWorktrees(workRoot);
const controlSearch = (await import(pathToFileURL(path.join(wts.wtC, "src/search.js")).href)).searchSession;
const treatSearch = (await import(pathToFileURL(path.join(wts.wtT, "src/search.js")).href)).searchSession;
const { projectMessageText } = await import(pathToFileURL(path.join(repoDir, "src/recall.js")).href);
const bodyOf = (sess, e) => { const m = sess.deriveEventMessage(e); return m !== null ? projectMessageText(m) : `[${e.type}]\n${JSON.stringify(e.data ?? null)}`; };

function writeOverlay(tDir) {
  const p = path.join(tDir, "quiz-overlay.yml");
  cpSync(path.join(CFG_DIR, "quiz-overlay.yml"), p);
  return p;
}

async function runOneTrial(pairIndex, arm, runOrder) {
  const label = `pair${pairIndex + 1}-${arm}`;
  const tDir = path.join(workRoot, "trials", label);
  rmSync(tDir, { recursive: true, force: true });
  const scratch = path.join(tDir, "scratch"), cwd = path.join(tDir, "work"), dshHome = path.join(tDir, "dsh-home");
  for (const d of [scratch, cwd, path.join(dshHome, "profiles")]) mkdirSync(d, { recursive: true });
  const wt = arm === "control" ? wts.wtC : wts.wtT;
  const expectedSha = arm === "control" ? protocol.controlCommit : protocol.treatmentCommit;
  const h1Before = (() => { const s = wtState(wt); return s.head === expectedSha && s.clean; })();
  writeProfile(dshHome, path.join(wt, "src/tool.js"));
  const overlay = writeOverlay(tDir);
  const fixtureSeed = `${runId}:allof-dsh-v1-pair-${pairIndex + 1}`;
  const fx = buildFixture(fixtureSeed);
  for (const log of fx.logs) writeFileSync(path.join(scratch, `log-${String(log.k).padStart(2, "0")}.txt`), log.body + "\n");

  let sessionId = null, setupTurns = 0, setupCorrections = 0;
  let spec = null, preOk = false, sessPre = null;
  for (let turn = 0; turn < protocol.setup.maxSetupTurns; turn += 1) {
    let prompt;
    if (turn < protocol.setup.scriptedBatches) {
      const start = turn * protocol.setup.filesPerBatch; // 0..59
      const files = fx.logs.slice(start, start + protocol.setup.filesPerBatch);
      if (files[0].toolName === "bash") {
        prompt = `Run each of these ${files.length} bash commands exactly once (issue them together as parallel bash tool calls in this single turn; do not summarize their output):\n` + files.map((l) => `cat ${path.join(scratch, `log-${String(l.k).padStart(2, "0")}.txt`)}`).join("\n");
      } else {
        prompt = `Read each of these ${files.length} files using the read tool exactly once (issue them together as parallel read tool calls in this single turn; do not summarize their contents):\n` + files.map((l) => path.join(scratch, `log-${String(l.k).padStart(2, "0")}.txt`)).join("\n");
      }
    } else {
      setupCorrections += 1;
      const rowsNow = collectLogRows(restoreSession(findSessionFile(dshHome, sessionId)), bodyOf, fx);
      const have = new Set(rowsNow.map((r) => r.job_id));
      const missing = fx.logs.filter((l) => !have.has(l.job_id));
      prompt = `Some files were not retrieved yet. Retrieve each listed file exactly once with the indicated tool (bash 'cat <path>' or the read tool on <path>), issuing parallel tool calls in this single turn; do not summarize:\n` + missing.map((l) => l.toolName === "bash" ? `bash: cat ${path.join(scratch, `log-${String(l.k).padStart(2, "0")}.txt`)}` : `read: ${path.join(scratch, `log-${String(l.k).padStart(2, "0")}.txt`)}`).join("\n");
    }
    const r = await runDsh(dshHome, cwd, prompt, sessionId, null, protocol.setup.timeoutSecPerTurn);
    setupTurns += 1;
    if (r.sessionId) sessionId = r.sessionId;
    if (!sessionId) continue;
    const sf = findSessionFile(dshHome, sessionId);
    if (!sf) continue;
    try {
      const sess = restoreSession(sf);
      const rows = collectLogRows(sess, bodyOf, fx);
      if (rows.length === 60 && turn >= protocol.setup.scriptedBatches - 1) {
        spec = buildLiveSpec(sess, bodyOf, fx, controlSearch, treatSearch);
        if (spec.ok) { sessPre = sess; preOk = true; break; }
      } else if (turn >= protocol.setup.scriptedBatches - 1) {
        // Even after scripted batches, try catch-up turns until cap.
      }
    } catch (e) { /* keep retrying setup until cap */ }
  }

  const baseRow = { pairIndex, arm, runOrder, label, runId, fixtureSeed, model: protocol.model, pluginGitCommit: expectedSha, setupTurns, setupCorrections, h1Before };
  if (!preOk || !sessionId) {
    return { ...baseRow, infraError: true, failurePhase: "setup", setupOk: false, h1Ok: h1Before, h2Ok: false, h3Ok: false, h4Ok: false, trialExact: false, fabTotal: 0, quizSearchRecallBytes: 0, vccToolCallCount: 0 };
  }

  const maxPreSeq = Math.max(...sessPre.snapshotEvents().map((e) => e.seq ?? 0));
  // Delete scratch log files before quiz and verify absent (h3).
  for (const log of fx.logs) rmSync(path.join(scratch, `log-${String(log.k).padStart(2, "0")}.txt`), { force: true });
  const scratchDeleted = fx.logs.every((l) => !existsSync(path.join(scratch, `log-${String(l.k).padStart(2, "0")}.txt`)));

  const quizPromptText = buildQuizPrompt(spec);
  const h4Ok = spec.jobUniverse.every((j) => !quizPromptText.includes(j));
  const q = await runDsh(dshHome, cwd, quizPromptText, sessionId, overlay, protocol.quiz.timeoutSec);
  const postPath = findSessionFile(dshHome, sessionId);
  const sessPost = restoreSession(postPath);
  const post = sessPost.snapshotEvents().filter((e) => (e.seq ?? 0) > maxPreSeq).sort((a, b) => a.seq - b.seq);

  const calls = new Map();
  const toolCallRecords = [];
  for (const e of post) {
    if (e.type !== "tool/call") continue;
    let args = {}; try { args = JSON.parse(e.data.arguments); } catch {}
    const rec = { seq: e.seq, callId: e.data.callId, name: e.data.name, args };
    calls.set(e.data.callId, rec);
    toolCallRecords.push(rec);
  }
  const resultRecords = [];
  let quizSearchRecallBytes = 0;
  for (const e of post) {
    if (e.type !== "tool/result") continue;
    const tcId = e.data?.message?.toolCallId;
    const call = calls.get(tcId);
    const text = bodyOf(sessPost, e);
    resultRecords.push({ seq: e.seq, callId: tcId, name: call?.name ?? null, charLength: text.length, linkedToToolCall: Boolean(call) });
    if (call && (call.name === "search" || call.name === "recall")) quizSearchRecallBytes += text.length;
  }
  const searchCalls = toolCallRecords.filter((c) => c.name === "search");
  const recallCalls = toolCallRecords.filter((c) => c.name === "recall");
  const otherCalls = toolCallRecords.filter((c) => c.name !== "search" && c.name !== "recall");
  const allOfCalls = searchCalls.filter((c) => Array.isArray(c.args.allOf) && c.args.allOf.length > 0).length;
  const scored = scoreFinalAnswer(q.finalText, spec);
  const h1AfterState = wtState(wt);
  const h1Ok = h1Before && h1AfterState.head === expectedSha && h1AfterState.clean;
  const h2Ok = otherCalls.length === 0;
  const h3Ok = Boolean(spec.ok && scratchDeleted);
  const infraQuiz = q.timedOut || q.exitCode !== 0;
  return {
    ...baseRow, infraError: infraQuiz, failurePhase: infraQuiz ? "quiz-infra" : null, timedOut: q.timedOut, exitCode: q.exitCode, finalReason: q.finalReason,
    quizSearchRecallBytes, vccToolCallCount: searchCalls.length + recallCalls.length,
    searchCalls: searchCalls.length, recallCalls: recallCalls.length, nonRetrievalToolCalls: otherCalls.length,
    allOfCalls, searchCallPatterns: searchCalls.map((c) => ({ pattern: String(c.args.pattern ?? "").slice(0, 80), hasAllOf: Array.isArray(c.args.allOf) && c.args.allOf.length > 0, allOfCount: Array.isArray(c.args.allOf) ? c.args.allOf.length : 0, usesAfterSeq: typeof c.args.afterSeq === "number" })),
    ...scored,
    expectedQ1: spec.q1.expected, expectedQ2: spec.q2.expected,
    h1Ok, h2Ok, h3Ok, h4Ok, scratchDeleted, minJointLineSep: spec.minJointLineSep,
    _rawAudit: { label, arm, pairIndex, runOrder, finalText: q.finalText, expected: { q1: spec.q1.expected, q2: spec.q2.expected, qneg: [] }, jobUniverse: spec.jobUniverse, toolCallRecords, resultRecords }
  };
}

const results = [], rawAudits = [];
try {
  for (let p = 0; p < protocol.pairs; p += 1) {
    const order = protocol.pairOrderAndConcurrency.pairOrder[p];
    // Launch pair arms concurrently per frozen order with spawnStaggerMs between starts.
    const pairResults = await Promise.all(order.map(async (arm, idx) => {
      if (idx > 0) await new Promise((r) => setTimeout(r, protocol.pairOrderAndConcurrency.spawnStaggerMs));
      const row = await runOneTrial(p, arm, idx);
      console.error(`[live] finished ${row.label}: infraError=${row.infraError} exact=${row.trialExact} fab=${row.fabTotal} bytes=${row.quizSearchRecallBytes} s/r=${row.searchCalls ?? "-"}/${row.recallCalls ?? "-"} allOfCalls=${row.allOfCalls ?? "-"}`);
      return row;
    }));
    for (const row of pairResults) { results.push(row); rawAudits.push(row._rawAudit); delete row._rawAudit; }
  }
} finally {
  teardownWorktrees(wts);
}
const summary = classifyVerdict(results, PAIRS * 2);
const out = { runId, protocolFrozenSha256: (await import("node:crypto")).createHash("sha256").update(readFileSync(path.join(BUNDLE, "protocol.json"))).digest("hex"), summary, results };
writeFileSync(path.join(workRoot, "live-pilot-results.json"), JSON.stringify(out, null, 2) + "\n");
writeFileSync(path.join(workRoot, "raw-quiz-audit.json"), JSON.stringify(rawAudits, null, 2) + "\n");
console.log(JSON.stringify({ workRoot, summary }, null, 2));

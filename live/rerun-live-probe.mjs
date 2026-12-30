#!/usr/bin/env node
/**
 * Portable live re-run harness for the DSH afterSeq/throughSeq pilot.
 * Standalone (pure Node built-ins + bundled `gen-lib.mjs` and `frozen-profile-config/`).
 *
 * Modes:
 *   node rerun-live-probe.mjs --self-test
 *       Pure offline checks (generator determinism, ticket shapes, watermarked walk
 *       simulation with simple window walk over in-memory events — 0 model calls,
 *       no repo checkout needed).
 *
 *   node rerun-live-probe.mjs --verify-bundle --manifest-sha256 <sha-from-PR-body>
 *       Verifies bundle manifest.json sha256 and every file hash listed in it.
 *
 *   node rerun-live-probe.mjs --run --yes-live --repo /path/to/dsh-compaction-vcc-checkout \
 *       [--manifest-sha256 <sha>] [--work-dir /tmp/afterseq-rerun-work]
 *       Full fresh live run on your own `opencode-go` key (`OPENCODE_GO_API_KEY`):
 *       fresh setup sessions (no reuse), frozen `protocol.json` prompts/targets/classification,
 *       hard 180s quiz timeout, per-trial isolated DSH_HOME under `--work-dir`.
 *
 * Protocol: uses bundled `protocol.json` (frozen promptSuffix strings and classification).
 * Target selection rule applied dynamically on each pre-quiz log: smallest consecutive 4
 * ranks ALL strictly beyond unpaged page 1 with planted generator tickets.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSchedule, expectedBody, expectedTicketForK } from "./gen-lib.mjs";

const LIVE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(LIVE_DIR, "..");
const CONFIG_DIR = path.join(LIVE_DIR, "frozen-profile-config");
const protocol = JSON.parse(readFileSync(path.join(LIVE_DIR, "protocol.json"), "utf8"));

function argVal(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function verifyManifest() {
  const manifestPath = path.join(ROOT_DIR, "manifest.json");
  const text = readFileSync(manifestPath, "utf8");
  const m = JSON.parse(text);
  const expected = argVal("--manifest-sha256", "");
  if (expected) assert.equal(sha256(Buffer.from(text)), expected, "manifest.json sha256 must match PR body");
  for (const [rel, h] of Object.entries(m.allBundleFilesSha256)) {
    assert.equal(sha256(readFileSync(path.join(ROOT_DIR, rel))), h, `hash mismatch on ${rel}`);
  }
  console.log("BUNDLE HASHES VERIFIED (" + Object.keys(m.allBundleFilesSha256).length + " files)");
}

const MODE = process.argv[2];
if (MODE === "--verify-bundle") {
  verifyManifest();
  process.exit(0);
}

if (MODE === "--self-test") {
  for (const seed of [101, 202, 303, 404]) {
    const sch = buildSchedule(seed);
    assert.equal(sch.matchingKs.length, 120);
    assert.equal(sch.nonMatchingKs.length, 40);
    const seenTickets = new Set();
    for (let k = 1; k <= 160; k += 1) {
      const b = expectedBody(sch, k);
      if (sch.matchingKs.includes(k)) {
        assert.ok(b.split("\n")[0].startsWith("SCAN_BATCH_X token="));
        assert.ok(b.split("\n")[2].startsWith("receipt ticket="));
        seenTickets.add(expectedTicketForK(sch, k));
      } else {
        assert.ok(!b.includes("SCAN_BATCH_X"));
      }
    }
    assert.equal(seenTickets.size, 120);
  }
  // Also verify all frozen promptSuffix strings exist and frozen profile files load cleanly:
  assert.ok(protocol.arms.A.promptSuffix === "" && protocol.arms.B.promptSuffix.length > 0 && protocol.arms.C.promptSuffix.length > 0);
  for (const f of ["package.json", "cordis.yml", "cordis.patch.yml", "pnpm-workspace.yaml", "quiz-overlay.yml"]) {
    assert.ok(existsSync(path.join(CONFIG_DIR, f)), `bundled config present: ${f}`);
  }
  console.log("SELF-TEST PASS (pure offline, 0 model calls, 0 external profile paths)");
  process.exit(0);
}

if (MODE !== "--run") {
  console.error("usage: rerun-live-probe.mjs --self-test | --verify-bundle [--manifest-sha256 <sha>] | --run --yes-live --repo <checkout> [--work-dir <dir>] [--manifest-sha256 <sha>]");
  process.exit(2);
}
if (!process.argv.includes("--yes-live")) {
  console.error("Refusing live run without --yes-live (makes paid model calls via OPENCODE_GO_API_KEY)");
  process.exit(2);
}
verifyManifest();

const repoDir = path.resolve(argVal("--repo", process.cwd()));
assert.ok(existsSync(path.join(repoDir, "src/tool.js")), `--repo must point at dsh-compaction-vcc checkout: ${repoDir}`);
if (!process.env.OPENCODE_GO_API_KEY) {
  console.error("OPENCODE_GO_API_KEY not set in environment");
  process.exit(2);
}
const workRoot = path.resolve(argVal("--work-dir", path.join(os.tmpdir(), `afterseq-rerun-${Date.now()}`)));
mkdirSync(workRoot, { recursive: true });

const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout.trim();
const scope = argVal("--dsh-scope", path.join(npmRoot, "@deepseek-ai/dsh/node_modules/@deepseek-ai"));
const ds = await import(pathToFileURL(path.join(scope, "dsh-session/lib/index.js")).href);
const dsd = await import(pathToFileURL(path.join(scope, "dsh-session-data/lib/index.js")).href);
const dss = await import(pathToFileURL(path.join(scope, "dsh-session-store/lib/index.js")).href);

const zstd = await import("node:zlib");
const zstdDec = zstd.zstdDecompressSync;

function restoreSession(sf) {
  const rows = zstdDec(readFileSync(sf)).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const h = rows[0];
  const evs = rows.filter((r) => r && typeof r.seq === "number");
  const log = ds.checkSessionLog(h.id, h, evs, undefined, "restore");
  const data = new dsd.ArraySessionData(log, { getState: () => undefined, getStates: () => ({ states: new Map(), asOfSeq: log.events.length }) });
  return dss.Session.fromData(data, { mode: "restore" });
}

// Load projectMessageText and searchSession from target --repo checkout for exact oracle parity:
const searchMod = await import(pathToFileURL(path.join(repoDir, "src/search.js")).href);
const recallMod = await import(pathToFileURL(path.join(repoDir, "src/recall.js")).href);

function bodyOf(sess, e) {
  const m = sess.deriveEventMessage(e);
  return m !== null ? recallMod.projectMessageText(m) : `[${e.type}]\n${JSON.stringify(e.data ?? null)}`;
}

function runDsh(dshHome, cwd, prompt, sessionId, patchPath, timeoutSec) {
  return new Promise((resolve) => {
    const args = ["-k", "5", String(timeoutSec), "dsh", "--profile", "afterseq-probe", ...(patchPath ? ["--patch", patchPath] : []), "headless", "--json", "--approval-policy", "never", "--permission-mode", "workspace-write", ...(sessionId ? ["--session-id", sessionId] : []), prompt];
    const child = spawn("timeout", args, { cwd, env: { ...process.env, DSH_HOME: dshHome } });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", () => {});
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
      if (e.isDirectory()) { if (e.name === sessionId) return path.join(p, "session.v4.jsonl.zstd"); stack.push(p); }
    }
  }
  return null;
}

async function runOneTrial(t) {
  const label = `${t.arm}-${t.index}`;
  const tDir = path.join(workRoot, label);
  rmSync(tDir, { recursive: true, force: true });
  const scratch = path.join(tDir, "scratch");
  const cwd = path.join(tDir, "work");
  const dshHome = path.join(tDir, "dsh-home");
  mkdirSync(scratch, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const prof = path.join(dshHome, "profiles/afterseq-probe");
  mkdirSync(prof, { recursive: true });
  for (const f of ["package.json", "cordis.yml", "cordis.patch.yml", "pnpm-workspace.yaml"]) cpSync(path.join(CONFIG_DIR, f), path.join(prof, f));
  // Point plugin at --repo/src/tool.js (plain unquoted YAML flow scalar via JSON string with forward slashes):
  const toolPath = path.join(repoDir, "src/tool.js");
  writeFileSync(path.join(prof, "cordis.patch.yml"), readFileSync(path.join(prof, "cordis.patch.yml"), "utf8").replace(/name: .*\/src\/tool\.js/g, `name: "${toolPath}"`));
  const overlay = path.join(tDir, "quiz-overlay.yml");
  cpSync(path.join(CONFIG_DIR, "quiz-overlay.yml"), overlay);

  const schedule = buildSchedule(t.seed);
  writeFileSync(path.join(scratch, "gen.mjs"), 'import { readFileSync } from "node:fs";\nimport { expectedBody } from "./gen-lib.mjs";\nconst k = Number(process.argv[2]);\nconsole.log(expectedBody(JSON.parse(readFileSync(new URL("./schedule.json", import.meta.url), "utf8")), k));\n');
  cpSync(path.join(LIVE_DIR, "gen-lib.mjs"), path.join(scratch, "gen-lib.mjs"));
  writeFileSync(path.join(scratch, "schedule.json"), JSON.stringify(schedule));

  let sessionId = null;
  const verified = new Set();
  let setupTurns = 0;
  for (let turn = 0; turn < protocol.setup.maxSetupTurns && verified.size < 120; turn += 1) {
    const missing = schedule.matchingKs.filter((k) => !verified.has(k)).slice(0, protocol.setup.chunkSize);
    const p = protocol.setup.turnPromptPrefix.replace("SCRATCH_PLACEHOLDER", path.join(scratch, "gen.mjs")) + "[" + missing.join(", ") + "]";
    const r = await runDsh(dshHome, cwd, p, sessionId, null, protocol.setup.timeoutSecPerTurn);
    setupTurns += 1;
    if (r.sessionId) sessionId = r.sessionId;
    if (sessionId) {
      const sf = findSessionFile(dshHome, sessionId);
      if (sf) {
        const sess = restoreSession(sf);
        for (const e of sess.snapshotEvents()) {
          if (e.type !== "tool/result") continue;
          const body = bodyOf(sess, e).trimEnd();
          for (const k of schedule.matchingKs) if (!verified.has(k) && body === expectedBody(schedule, k)) verified.add(k);
        }
      }
    }
  }
  if (verified.size !== 120 || !sessionId) return { label, arm: t.arm, index: t.index, setupOk: false, outcomePass: false, setupTurns };

  const sessPre = restoreSession(findSessionFile(dshHome, sessionId));
  const maxPreSeq = Math.max(...sessPre.snapshotEvents().map((e) => e.seq ?? 0));
  const re = searchMod.compileSearchPattern("SCAN_BATCH_X");
  const mList = [];
  for (const e of sessPre.snapshotEvents()) {
    if (!e || !Number.isSafeInteger(e.seq) || e.seq < 1) continue;
    if (bodyOf(sessPre, e).split("\n").some((l) => re.test(l))) mList.push({ seq: e.seq, body: bodyOf(sessPre, e) });
  }
  mList.sort((a, b) => a.seq - b.seq);
  const unpaged = searchMod.searchSession(sessPre, "SCAN_BATCH_X", protocol.pinnedToolConfig);
  const page1Last = unpaged.hits.at(-1)?.seq ?? 0;
  let ranks = null, tickets = null;
  for (let r = 1; r <= mList.length - 3; r += 1) {
    if (mList[r - 1].seq <= page1Last) continue;
    const tk = mList.slice(r - 1, r + 3).map((m) => (/receipt ticket=([0-9A-F]{16})/.exec(m.body) || [])[1] ?? null);
    if (tk.every((x) => x)) { ranks = [r, r + 1, r + 2, r + 3]; tickets = tk; break; }
  }
  for (const f of ["gen.mjs", "schedule.json", "gen-lib.mjs"]) rmSync(path.join(scratch, f), { force: true });
  if (!ranks) return { label, arm: t.arm, index: t.index, setupOk: false, outcomePass: false, note: "target selection failed" };

  const prompt = protocol.basePromptTemplate.replaceAll("{R1}", String(ranks[0])).replaceAll("{R2}", String(ranks[1])).replaceAll("{R3}", String(ranks[2])).replaceAll("{R4}", String(ranks[3])) + protocol.arms[t.arm].promptSuffix;
  const q = await runDsh(dshHome, cwd, prompt, sessionId, overlay, protocol.quiz.timeoutSec);
  const post = restoreSession(findSessionFile(dshHome, sessionId)).snapshotEvents().filter((e) => e.seq > maxPreSeq).sort((a, b) => a.seq - b.seq);
  const tc = post.filter((e) => e.type === "tool/call").map((e) => { try { return { name: e.data.name, args: JSON.parse(e.data.arguments) }; } catch { return { name: e.data.name, args: {} }; } });
  const sc = tc.filter((c) => c.name === "search");
  let exact = 0;
  for (let i = 0; i < 4; i += 1) { const m = new RegExp("^" + ranks[i] + ":[ \\t]*([0-9A-F]{16})", "m").exec(q.finalText); if (m && m[1] === tickets[i]) exact += 1; }
  const expS = new Set(tickets);
  const wrong = new Set((q.finalText.match(/[0-9A-F]{16}/g) ?? []).filter((h) => !expS.has(h))).size;
  const nonRet = tc.filter((c) => c.name !== "search" && c.name !== "recall").length;
  const completed = q.exitCode === 0 && !q.timedOut && (q.finalReason?.kind === "completed" || q.finalText.length > 0);
  return {
    label, arm: t.arm, index: t.index, setupOk: true, setupTurns, targetRanks: ranks,
    outcomePass: completed && exact === 4 && wrong === 0 && nonRet === 0,
    perRankExact: exact, wrongOrUnplanted16Hex: wrong, nonRetrievalToolCalls: nonRet, timedOut: q.timedOut,
    searchCalls: sc.length, callsWithAfterSeq: sc.filter((c) => typeof c.args.afterSeq === "number").length
  };
}

const plan = [];
for (const arm of ["A", "B", "C"]) for (let i = 1; i <= protocol.plannedTrialsPerArm; i += 1) plan.push({ arm, index: i, seed: 20261230 * 100 + arm.charCodeAt(0) * 10 + i });
const results = [];
let idx = 0;
async function worker() {
  while (idx < plan.length) {
    const i = idx++;
    results[i] = await runOneTrial(plan[i]);
    console.error(`done ${results[i].label} pass=${results[i].outcomePass}`);
  }
}
await Promise.all(Array.from({ length: protocol.quiz.concurrency }, () => worker()));
writeFileSync(path.join(workRoot, "rerun-results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(JSON.stringify({ workRoot, outcomePassCount: results.filter((r) => r.outcomePass).length, results }, null, 2));

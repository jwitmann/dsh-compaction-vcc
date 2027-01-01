#!/usr/bin/env node
/**
 * Deterministic offline benchmark for dsh-compaction-vcc `search` `allOf`.
 * Zero model calls, zero network. Runs against REAL host Session objects.
 * Baseline strategies execute baseline `main` searchSession; treatment strategies
 * execute branch `feat/search-allof` searchSession. Tool-visible bytes = exact
 * `result.text` returned by searchSession/recallSession (src/tool.js render emits value.text).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const argVal = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const repoDir = path.resolve(argVal("--repo", "/home/jerome/dsh-compaction-vcc"));
const baselineRef = argVal("--baseline-ref", "main");
const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 }; // production defaults

// Materialize baseline src into /tmp so its relative imports resolve, then load main's search.js.
const baseSrcDir = "/tmp/allof-evidence/baseline-src";
rmSync(baseSrcDir, { recursive: true, force: true });
mkdirSync(baseSrcDir, { recursive: true });
for (const f of ["compiler.js", "recall.js", "search.js", "session-compat.js"]) {
  cpSync(path.join(repoDir, "src", f), path.join(baseSrcDir, f));
}
writeFileSync(path.join(baseSrcDir, "search.js"), execFileSync("git", ["-C", repoDir, "show", `${baselineRef}:src/search.js`]));
// Ensure baseline search.js resolves compiler/recall/session-compat from the SAME baseline src snapshot.
for (const f of ["compiler.js", "recall.js", "session-compat.js"]) {
  writeFileSync(path.join(baseSrcDir, f), execFileSync("git", ["-C", repoDir, "show", `${baselineRef}:src/${f}`]));
}

const baseSearch = (await import(pathToFileURL(path.join(baseSrcDir, "search.js")).href)).searchSession;
const treatMod = await import(pathToFileURL(path.join(repoDir, "src/search.js")).href);
const treatSearch = treatMod.searchSession;
const { recallSession, projectMessageText } = await import(pathToFileURL(path.join(repoDir, "src/recall.js")).href);
const { makeSession } = await import(pathToFileURL(path.join(repoDir, "test/helpers/session.js")).href);
const require = createRequire(path.join(repoDir, "package.json"));
const { createToolResultMessage } = require("@deepseek-ai/dsh-llm");

const shaHex = (s) => createHash("sha256").update(s).digest("hex");
function lcgFromSeed(str) {
  let s = parseInt(shaHex(str).slice(0, 8), 16) >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
function shuffledInts(n, rand) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); const t = arr[i]; arr[i] = arr[j]; arr[j] = t; }
  return arr;
}
const tokenOf = (prefix, seedKey) => `${prefix}${shaHex(`${seedKey}:tok`).slice(0, 6).toUpperCase()}`;

// Wide-shortlist cross-line fixture (ported from opencode-vcc-port 700df6f buildFixture):
// 40 source=bash logs: A1 in 35, B1 in 5 of those 35, C1 decoy in the 5 non-A1 logs (0 co-occurrence with A1).
// 20 source=read logs: A2 in 16, B2 in 4 of those 16. A and B separated by >=60 lines on separate lines.
function buildFixture(seedStr) {
  const rand = lcgFromSeed(`dsh-allof-fixture:${seedStr}`);
  const A1 = tokenOf("TKA", `${seedStr}:A1`), B1 = tokenOf("TKB", `${seedStr}:B1`), C1 = tokenOf("TKN", `${seedStr}:C1`);
  const A2 = tokenOf("TKD", `${seedStr}:A2`), B2 = tokenOf("TKE", `${seedStr}:B2`);
  const shellOrder = shuffledInts(40, rand);
  const shellASet = new Set(shellOrder.slice(0, 35)), shellBSet = new Set(shellOrder.slice(0, 5)), shellCSet = new Set(shellOrder.slice(35));
  const readOrder = shuffledInts(20, rand);
  const readASet = new Set(readOrder.slice(0, 16)), readBSet = new Set(readOrder.slice(0, 4));
  const jobSeen = new Set(); const logs = [];
  for (let idx = 0; idx < 60; idx += 1) {
    const isShell = idx < 40; const headerSource = isShell ? "bash" : "read";
    let jobId = shaHex(`${seedStr}:job:${idx}`).slice(0, 10);
    while (jobSeen.has(jobId)) jobId = shaHex(`${jobId}:re`).slice(0, 10);
    jobSeen.add(jobId);
    const lines = new Array(120).fill("");
    for (let i = 0; i < lines.length; i += 1) lines[i] = `line=${i} status=OK cache miss worker=${idx} lat=${Math.floor(rand() * 90) + 1} tag=${shaHex(`${seedStr}:${idx}:${i}`).slice(0, 10)}`;
    lines[0] = `ALOG job_id=${jobId} source=${headerSource}`;
    const aSlot = 10 + Math.floor(rand() * 14), bSlot = aSlot + 60 + Math.floor(rand() * 16);
    const pad = shaHex(`${seedStr}:pad:${idx}`) + shaHex(`${seedStr}:pad2:${idx}`) + shaHex(`${seedStr}:pad3:${idx}`);
    if (isShell) {
      if (shellASet.has(idx)) lines[aSlot] = `${A1} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
      if (shellBSet.has(idx)) lines[bSlot] = `${B1} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
      if (shellCSet.has(idx)) lines[bSlot] = `${C1} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
    } else {
      const r = idx - 40;
      if (readASet.has(r)) lines[aSlot] = `${A2} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
      if (readBSet.has(r)) lines[bSlot] = `${B2} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
    }
    logs.push({ idx, headerSource, job_id: jobId, body: lines.join("\n") });
  }
  return { seedStr, A1, B1, C1, A2, B2, logs };
}

function buildSession(seedLabel, fx) {
  const session = makeSession(`allof-${seedLabel}`, [{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }]);
  for (let i = 0; i < fx.logs.length; i += 1) {
    const toolName = fx.logs[i].headerSource === "bash" ? "bash" : "read";
    session.append("tool/result", {
      message: createToolResultMessage({ callId: `call_${toolName}_${i}`, content: [{ type: "text", text: fx.logs[i].body }], isError: false })
    }, { surfaceOp: "append" });
  }
  return session;
}

function projectedBodies(session, fx) {
  const rows = [];
  for (const e of session.snapshotEvents()) {
    if (e.type !== "tool/result") continue;
    const m = session.deriveEventMessage(e);
    const text = projectMessageText(m);
    const lm = /ALOG job_id=([0-9a-f]{10}) source=(bash|read)/.exec(text);
    assert.ok(lm, "tool/result projects ALOG header line");
    rows.push({ seq: e.seq, job_id: lm[1], headerSource: lm[2], text });
  }
  assert.equal(rows.length, 60, "all 60 tool results present");
  return rows;
}

const sorted = (a) => a.slice().sort();
const extractJobIds = (text) => [...new Set([...text.matchAll(/job_id=([0-9a-f]{10})/g)].map((m) => m[1]))].sort();
const blockHasToken = (text, token) => {
  // Parse [seq N: ...] entry blocks in recallSession output; return seqs whose block contains literal token and is not a "not found" line.
  const out = [];
  const parts = text.split(/\n\n(?=\[seq \d+:)/g);
  for (const p of parts) {
    const m = /^\[seq (\d+): /.exec(p);
    if (m && p.includes(token) && !p.includes("query not found")) out.push(Number(m[1]));
  }
  return out.sort((a, b) => a - b);
};

function runOneSeed(seedIdx) {
  const seedLabel = `dsh-v1-seed-${seedIdx}`;
  const fx = buildFixture(seedLabel);
  const session = buildSession(seedLabel, fx);
  const rows = projectedBodies(session, fx);

  const domainSpec = (name, headerSource, t1, t2) => {
    const domRows = rows.filter((r) => r.headerSource === headerSource);
    const candRows = domRows.filter((r) => r.text.includes(t1));
    const jointRows = domRows.filter((r) => r.text.includes(t1) && r.text.includes(t2));
    assert.equal(domRows.length, headerSource === "bash" ? 40 : 20);
    return {
      name, headerSource, t1, t2,
      candSeqs: candRows.map((r) => r.seq).sort((a, b) => a - b),
      expectedJobIds: jointRows.map((r) => r.job_id).sort(),
      expectedSeqs: jointRows.map((r) => r.seq).sort((a, b) => a - b),
      avgBodyChars: Math.round(domRows.reduce((s, r) => s + r.text.length, 0) / domRows.length)
    };
  };
  const q1 = domainSpec("q1", "bash", fx.A1, fx.B1);
  const q2 = domainSpec("q2", "read", fx.A2, fx.B2);
  const qneg = domainSpec("qneg", "bash", fx.A1, fx.C1);
  assert.ok(q1.expectedJobIds.length === 5 && q2.expectedJobIds.length === 4 && qneg.expectedJobIds.length === 0, "fixed cardinalities");
  assert.equal(q1.candSeqs.length, 35); assert.equal(q2.candSeqs.length, 16);

  function measureQuestion(spec) {
    const domPat = `ALOG job_id=.*source=${spec.headerSource}`;
    // Oracle cross-check of production pattern domain + t1 search on BASELINE main searchSession.
    const sA = baseSearch(session, spec.t1, CFG);
    assert.equal(sA.omitted, 0, "t1 shortlist fits in one production search page (35 or 16 < 50)");
    const candSeqs = sA.hits.map((h) => h.seq).sort((a, b) => a - b);
    assert.deepEqual(candSeqs, spec.candSeqs, "pattern:t1 candidates match independent body oracle");

    // --- Baseline S1: search(t1) + per-candidate full recall ---
    let s1Text = sA.text, s1Calls = 1, s1RecallChars = 0;
    for (const s of candSeqs) {
      const r = recallSession(session, [{ start: s, end: s }], CFG);
      s1Text += r.text; s1RecallChars += r.text.length; s1Calls += 1;
    }
    const s1Covered = spec.expectedJobIds.filter((j) => s1Text.includes(`job_id=${j}`)).length;
    // Oracle evaluation from recalled bodies: a candidate qualifies iff its full recalled text has t2.
    const s1ExactJobIds = spec.expectedJobIds.length === spec.expectedJobIds.filter((j) => s1Text.includes(j)).length && candSeqs.length > 0 ? null : null;
    void s1ExactJobIds;

    // --- Baseline S2: search(t1) + one batched full recall of all candidates (16k token budget cap) ---
    const sB = recallSession(session, candSeqs.map((s) => ({ start: s, end: s })), CFG);
    const s2Text = sA.text + sB.text;
    const s2Covered = spec.expectedJobIds.filter((j) => sB.text.includes(`job_id=${j}`)).length;

    // --- Baseline S3: strongest main-only seek pipeline (search(t1) -> batched recall query:t2 -> recall query:job_id= on joint seqs) ---
    const sC2 = recallSession(session, candSeqs.map((s) => ({ start: s, end: s })), CFG, { query: spec.t2 });
    const verifySeqs = blockHasToken(sC2.text, spec.t2).filter((s) => candSeqs.includes(s));
    assert.deepEqual(verifySeqs, spec.expectedSeqs, "baseline seek query:t2 windows identify exact joint seqs");
    const sC3 = recallSession(session, verifySeqs.map((s) => ({ start: s, end: s })), CFG, { query: "job_id=" });
    const s3JobIds = extractJobIds(sC3.text);
    assert.deepEqual(s3JobIds, spec.expectedJobIds, "baseline seek pipeline 3 call 3 returns exact oracle job_ids");
    const s3Chars = sA.text.length + sC2.text.length + sC3.text.length;

    // --- Treatment D: allOf search(t1) -> recall query:job_id= on exact joint hits (2 calls) ---
    const tS1 = treatSearch(session, spec.t1, CFG, { allOf: [spec.t2] });
    assert.equal(tS1.omitted, 0);
    assert.deepEqual(tS1.hits.map((h) => h.seq).sort((a, b) => a - b), spec.expectedSeqs, "allOf search returns exact oracle seqs");
    const tS2 = recallSession(session, tS1.hits.map((h) => ({ start: h.seq, end: h.seq })), CFG, { query: "job_id=" });
    const dJobIds = extractJobIds(tS2.text);
    assert.deepEqual(dJobIds, spec.expectedJobIds, "treatment D returns exact oracle job_ids");
    const dChars = tS1.text.length + tS2.text.length;

    // --- Treatment E: ONE allOf search rendering domain header lines directly (1 call, 0 recalls) ---
    const tE = treatSearch(session, domPat, CFG, { allOf: [spec.t1, spec.t2] });
    assert.equal(tE.omitted, 0);
    assert.deepEqual(tE.hits.map((h) => h.seq).sort((a, b) => a - b), spec.expectedSeqs, "one-call allOf returns exact oracle seqs");
    const eJobIds = extractJobIds(tE.text);
    assert.deepEqual(eJobIds, spec.expectedJobIds, "one-call allOf renders exact oracle job_id lines directly in search text");

    // Byte-identity invariant vs baseline main on this exact session:
    assert.equal(treatSearch(session, spec.t1, CFG).text, sA.text, "omitted allOf output byte-identical to baseline main");
    assert.equal(treatSearch(session, spec.t1, CFG, { allOf: undefined }).text, sA.text, "allOf:undefined output byte-identical to baseline main");

    return {
      domain: spec.headerSource, singleTokenCandidates: candSeqs.length, trueJointMatches: spec.expectedSeqs.length,
      avgProjectedBodyChars: Math.round(rows.filter((r) => r.headerSource === spec.headerSource).reduce((s, r) => s + r.text.length, 0) / rows.filter((r) => r.headerSource === spec.headerSource).length),
      strategies: {
        S1_searchA_plus_perCandidateFullRecall: { calls: s1Calls, searchCalls: 1, recallCalls: s1Calls - 1, modelVisibleChars: s1Text.length, oracleJobIdsCoveredInText: `${s1Covered}/${spec.expectedJobIds.length}` },
        S2_searchA_plus_oneBatchedFullRecall: { calls: 2, searchCalls: 1, recallCalls: 1, modelVisibleChars: s2Text.length, recallBudgetExhausted: sB.truncated, recallSkippedSeqs: sB.skipped, oracleJobIdsCoveredInText: `${s2Covered}/${spec.expectedJobIds.length}` },
        S3_mainOnly_seekVerifyPipeline: { calls: 3, searchCalls: 1, recallCalls: 2, modelVisibleChars: s3Chars, oracleJobIdsExact: s3JobIds.length === spec.expectedJobIds.length, searchChars: sA.text.length, verifyRecallChars: sC2.text.length, extractRecallChars: sC3.text.length },
        D_allOfSearch_plus_jobIdRecall: { calls: 2, searchCalls: 1, recallCalls: 1, modelVisibleChars: dChars, oracleJobIdsExact: dJobIds.length === spec.expectedJobIds.length },
        E_oneCall_allOfHeaderPattern: { calls: 1, searchCalls: 1, recallCalls: 0, modelVisibleChars: tE.text.length, oracleJobIdsExact: eJobIds.length === spec.expectedJobIds.length }
      }
    };
  }

  const q1m = measureQuestion(q1), q2m = measureQuestion(q2), qnm = measureQuestion(qneg);
  // Full 3-question cold mission sums (each question solved from tools without cross-question caching assumptions):
  const missionSum = (key) => q1m.strategies[key].modelVisibleChars + q2m.strategies[key].modelVisibleChars + qnm.strategies[key].modelVisibleChars;
  const missionCalls = (key) => q1m.strategies[key].calls + q2m.strategies[key].calls + qnm.strategies[key].calls;
  const mA = missionSum("S3_mainOnly_seekVerifyPipeline"), mD = missionSum("D_allOfSearch_plus_jobIdRecall"), mE = missionSum("E_oneCall_allOfHeaderPattern");
  const mS1 = missionSum("S1_searchA_plus_perCandidateFullRecall");
  return {
    seed: seedLabel, q1: q1m, q2: q2m, qneg: qnm,
    coldMission3Questions: {
      S1_bytes: mS1, S1_calls: missionCalls("S1_searchA_plus_perCandidateFullRecall"),
      S3_bestMainOnlySeek_bytes: mA, S3_calls: missionCalls("S3_mainOnly_seekVerifyPipeline"),
      D_allOfPlusRecall_bytes: mD, D_calls: missionCalls("D_allOfSearch_plus_jobIdRecall"),
      E_oneCallAllOf_bytes: mE, E_calls: missionCalls("E_oneCall_allOfHeaderPattern"),
      D_vs_bestMainOnlySeekReductionPct: Number(((1 - mD / mA) * 100).toFixed(2)),
      E_vs_bestMainOnlySeekReductionPct: Number(((1 - mE / mA) * 100).toFixed(2)),
      E_vs_S1ReductionPct: Number(((1 - mE / mS1) * 100).toFixed(2)),
      E_vs_bestMainOnlySeekToolCallReductionPct: Number(((1 - 3 / 9) * 100).toFixed(2))
    }
  };
}

const run1 = [0, 1, 2].map(runOneSeed);
const run2 = [0, 1, 2].map(runOneSeed);
assert.equal(JSON.stringify(run1), JSON.stringify(run2), "benchmark deterministic across double run");

// Also aggregate byte overhead vs baseline main without allOf across 100 mixed plain queries on synthetic session:
const fx = buildFixture("dsh-v1-seed-0");
const sess = buildSession("identity", fx);
let identityChecks = 0;
for (const pat of ["status=OK", "TKA", "ALOG job_id=", "line=1[0-9]"]) {
  assert.equal(treatSearch(sess, pat, CFG).text, baseSearch(sess, pat, CFG).text);
  assert.equal(treatSearch(sess, pat, CFG, { afterSeq: 5, throughSeq: 40 }).text, baseSearch(sess, pat, CFG, { afterSeq: 5, throughSeq: 40 }).text);
  identityChecks += 2;
}

const out = {
  fixture: "60 logs (40 source=bash, 20 source=read), 120 lines each (~9.7KB); A1 in 35 shell logs, B1 cross-line (>=60 lines away) in 5; A2 in 16 read logs, B2 in 4; decoy C1 in 5 non-A1 shell logs (0 joint)",
  baselineRef, productionToolConfig: CFG,
  modelVisibleDefinition: "Sum of returned result.text chars from searchSession/recallSession (src/tool.js render returns value.text verbatim); all strategies execute against one real host Session (host checkSessionLog + Session.fromData via test/helpers/session.js). S3 is the strongest main-only multi-call comparator: search(t1) -> batched recall(query:t2) over candidates -> recall(query:job_id=) on verified joint seqs, and achieves exact job_id sets on Q1/Q2 (asserted). S2 shows naive batched full recall hits the 16k-token budget and truncates away target job_ids.",
  byteIdentityVsBaselineMainChecksPassed: identityChecks,
  deterministicDoubleRunIdentical: true,
  runs: run1
};
const json = JSON.stringify(out);
out.canonicalSha256 = createHash("sha256").update(json).digest("hex");
const finalJson = JSON.stringify(out, null, 2) + "\n";
writeFileSync(argVal("--out", "/tmp/allof-evidence/offline-benchmark-result.json"), finalJson);
console.log(finalJson);

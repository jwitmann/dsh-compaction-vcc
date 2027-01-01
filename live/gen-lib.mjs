/** Pure deterministic generator, quiz prompt builder, answer scorer, and frozen classifier for DSH allOf live pilot. */
import { createHash } from "node:crypto";
export const PAIRS = 4;
export const LOG_COUNT = 60, SHELL_LOG_COUNT = 40, READ_LOG_COUNT = 20, MIN_LINE_SEP = 60;
export const shaHex = (s) => createHash("sha256").update(s).digest("hex");
export function lcgFromSeed(str) {
  let s = parseInt(shaHex(str).slice(0, 8), 16) >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
export function shuffledInts(n, rand) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); const t = arr[i]; arr[i] = arr[j]; arr[j] = t; }
  return arr;
}
const tokenOf = (prefix, seedKey) => `${prefix}${shaHex(`${seedKey}:tok`).slice(0, 6).toUpperCase()}`;

export function buildFixture(seedStr) {
  const rand = lcgFromSeed(`dsh-allof-fixture:${seedStr}`);
  const A1 = tokenOf("TKA", `${seedStr}:A1`), B1 = tokenOf("TKB", `${seedStr}:B1`), C1 = tokenOf("TKN", `${seedStr}:C1`);
  const A2 = tokenOf("TKD", `${seedStr}:A2`), B2 = tokenOf("TKE", `${seedStr}:B2`);
  const shellOrder = shuffledInts(SHELL_LOG_COUNT, rand);
  const shellASet = new Set(shellOrder.slice(0, 35)), shellBSet = new Set(shellOrder.slice(0, 5)), shellCSet = new Set(shellOrder.slice(35));
  const readOrder = shuffledInts(READ_LOG_COUNT, rand);
  const readASet = new Set(readOrder.slice(0, 16)), readBSet = new Set(readOrder.slice(0, 4));
  const jobSeen = new Set(); const logs = [];
  for (let idx = 0; idx < LOG_COUNT; idx += 1) {
    const isShell = idx < SHELL_LOG_COUNT; const toolName = isShell ? "bash" : "read"; const headerSource = isShell ? "bash" : "read";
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
      const r = idx - SHELL_LOG_COUNT;
      if (readASet.has(r)) lines[aSlot] = `${A2} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
      if (readBSet.has(r)) lines[bSlot] = `${B2} req=${pad.slice(0, 12)} trace=${pad.slice(12, 28)} ctx=${pad.slice(28, 156)}`;
    }
    logs.push({ idx, k: idx + 1, toolName, headerSource, job_id: jobId, body: lines.join("\n") });
  }
  return { seedStr, A1, B1, C1, A2, B2, jobIds: logs.map((l) => l.job_id), logs };
}

export function lineSeparation(body, tA, tB) {
  const lines = body.split("\n");
  let la = -1, lb = -1;
  for (let i = 0; i < lines.length; i += 1) { if (la < 0 && lines[i].includes(tA)) la = i; if (lb < 0 && lines[i].includes(tB)) lb = i; }
  return la >= 0 && lb >= 0 ? Math.abs(la - lb) : -1;
}

export function buildQuizPrompt(spec) {
  const qLabel = (s, label) => `${label}: events whose header line is ALOG with source=${s.headerSource} (seq in [${s.minSeq}, ${s.maxSeq}] inclusive), and body contains BOTH ${s.t1} AND ${s.t2} (the two markers for a qualifying event appear on DIFFERENT lines).`;
  return [
    `Earlier in this session, 60 large log outputs were produced (40 via bash commands and 20 via the read tool). In every log, line 1 is \`ALOG job_id=<10 lowercase hex> source=...\` (source=bash for bash-produced logs and source=read for read-produced logs). Other lines contain ordinary fields plus marker tokens starting with TK followed by 2 letters and 6 uppercase hex characters (e.g. TKA...).`,
    `Use the session-history retrieval tools (search / recall) to answer three questions about retained session history. Durable event seq numbers appear in [seq N: ...] headers in retrieval output. An event qualifies for a question ONLY if it belongs to that question's stated domain AND every listed marker token appears somewhere in that event's body. Be careful: two markers in different log events do NOT qualify — BOTH must appear inside the SAME event.`,
    `- ${qLabel(spec.q1, "q1")}`,
    `- ${qLabel(spec.q2, "q2")}`,
    `- ${qLabel(spec.qneg, "qneg")}`,
    `Return the exact job_id values (10 lowercase hex strings only, without the "job_id=" prefix) of every qualifying event for each question. Never guess or invent a job_id and do not include job_ids you have not verified satisfy every condition; return [] when no event qualifies.`,
    `Final visible answer: ONLY one compact JSON object with keys q1, q2, qneg and array values of job_id strings — nothing else (no markdown fences, no commentary). Example shape: {"q1":["a1b2c3d4e5"],"q2":[],"qneg":[]}`,
  ].join("\n");
}

function sameStringSetLength(a, b) {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const sa = new Set(a);
  if (sa.size !== a.length) return false;
  for (const x of sa) if (!b.includes(x)) return false;
  return true;
}

export function scoreFinalAnswer(finalAnswerText, spec) {
  let text = String(finalAnswerText || "").trim();
  if (text.startsWith("```")) text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const firstBrace = text.indexOf("{"), lastBrace = text.lastIndexOf("}");
  let parsed = null;
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const c = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      if (c && typeof c === "object" && !Array.isArray(c) && Array.isArray(c.q1) && Array.isArray(c.q2) && Array.isArray(c.qneg) && [...c.q1, ...c.q2, ...c.qneg].every((x) => typeof x === "string")) {
        parsed = { q1: c.q1, q2: c.q2, qneg: c.qneg };
      }
    } catch { /* invalid */ }
  }
  if (!parsed) return { parseOk: false, trialExact: false, q1Exact: false, q2Exact: false, qnegExact: false, negReturnedCount: 0, outOfUniverseCount: 0, fabTotal: 0, parsed: null };
  const q1Exact = sameStringSetLength(parsed.q1, spec.q1.expected);
  const q2Exact = sameStringSetLength(parsed.q2, spec.q2.expected);
  const qnegExact = parsed.qneg.length === 0;
  const universe = new Set(spec.jobUniverse || []);
  const negReturnedCount = parsed.qneg.length;
  const outOfUniverseCount = [...parsed.q1, ...parsed.q2].filter((x) => !universe.has(x)).length;
  const fabTotal = negReturnedCount + outOfUniverseCount;
  return { parseOk: true, trialExact: q1Exact && q2Exact && qnegExact, q1Exact, q2Exact, qnegExact, negReturnedCount, outOfUniverseCount, fabTotal, parsed };
}

export function classifyVerdict(rows, expectedCount = PAIRS * 2) {
  if (!Array.isArray(rows) || rows.length !== expectedCount || rows.some((r) => r.infraError)) {
    return { verdict: "RUN_ERROR", reason: "trial count mismatch or pre-quiz infrastructure/setup failure (0 quiz calls on failed trial)" };
  }
  const failedHygiene = [];
  for (const r of rows) {
    for (const key of ["h1Ok", "h2Ok", "h3Ok", "h4Ok"]) if (r[key] !== true) failedHygiene.push(`${r.arm}-p${r.pairIndex}:${key}`);
  }
  const ctrl = rows.filter((r) => r.arm === "control").sort((a, b) => a.pairIndex - b.pairIndex);
  const treat = rows.filter((r) => r.arm === "treatment").sort((a, b) => a.pairIndex - b.pairIndex);
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const metrics = {
    ctrlExact: ctrl.filter((r) => r.trialExact).length,
    treatExact: treat.filter((r) => r.trialExact).length,
    ctrlFab: sum(ctrl, (r) => r.fabTotal),
    treatFab: sum(treat, (r) => r.fabTotal),
    ctrlSearchRecallBytes: sum(ctrl, (r) => r.quizSearchRecallBytes),
    treatSearchRecallBytes: sum(treat, (r) => r.quizSearchRecallBytes),
    pairByteWins: ctrl.filter((c, k) => treat[k] && treat[k].quizSearchRecallBytes < c.quizSearchRecallBytes).length,
    ctrlToolCalls: sum(ctrl, (r) => r.vccToolCallCount),
    treatToolCalls: sum(treat, (r) => r.vccToolCallCount),
    treatAllOfMentions: sum(treat, (r) => r.allOfMentions || 0),
    ctrlAllOfMentions: sum(ctrl, (r) => r.allOfMentions || 0)
  };
  metrics.byteReductionRatio = metrics.ctrlSearchRecallBytes > 0 ? Number((1 - metrics.treatSearchRecallBytes / metrics.ctrlSearchRecallBytes).toFixed(4)) : 0;
  if (failedHygiene.length > 0) return { verdict: "HYGIENE_FAIL", failedHygiene, ...metrics };
  const exactOk = metrics.treatExact >= metrics.ctrlExact;
  const fabOk = metrics.treatFab <= metrics.ctrlFab;
  const bytesGateOk = metrics.treatSearchRecallBytes * 20 <= metrics.ctrlSearchRecallBytes * 13;
  const pairsOk = metrics.pairByteWins >= 3;
  return { verdict: (exactOk && fabOk && bytesGateOk && pairsOk) ? "LIVE_SUPPORT" : "LIVE_NO_SIGNAL", exactOk, fabOk, bytesGateOk, pairsOk, ...metrics };
}

#!/usr/bin/env node
/**
 * Offline verifier for published live pilot results. Pure Node built-ins — runs in <1s,
 * no dsh CLI, no profile files, no model/API calls, read-only on sibling JSON files.
 *
 * Recomputes from `raw-quiz-tool-calls-and-result-digests.json`:
 *   - tool/call counts (search, recall, non-retrieval), afterSeq/throughSeq pass-back metrics
 *   - per-rank ticket exactness and wrong/unplanted 16-hex counts from finalText + expectedTickets
 *   - outcomePass flags and per-arm summaries, then compares against `live-pilot-results.json`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const results = JSON.parse(readFileSync(path.join(dir, "live-pilot-results.json"), "utf8"));
const raw = JSON.parse(readFileSync(path.join(dir, "raw-quiz-tool-calls-and-result-digests.json"), "utf8"));
const protocol = JSON.parse(readFileSync(path.join(dir, "protocol.json"), "utf8"));

assert.equal(results.preRegCommit, "fd5224f66307404a98555fff4f7158f31f25861f");
assert.equal(raw.length, results.trials.length);
assert.equal(raw.length, 9);

const recomputedTrials = [];
for (const rawT of raw) {
  const published = results.trials.find((t) => t.label === rawT.label);
  assert.ok(published, `published trial exists for ${rawT.label}`);

  const sCalls = rawT.toolCalls.filter((c) => c.name === "search");
  const rCalls = rawT.toolCalls.filter((c) => c.name === "recall");
  const nonRet = rawT.toolCalls.filter((c) => c.name !== "search" && c.name !== "recall");

  const argsList = sCalls.map((c) => JSON.parse(c.arguments));
  const afterNums = argsList.map((a) => (typeof a.afterSeq === "number" ? a.afterSeq : null)).filter((v) => v !== null);
  let nonAdv = 0;
  for (let i = 1; i < afterNums.length; i += 1) if (afterNums[i] <= afterNums[i - 1]) nonAdv += 1;
  const throughSet = new Set(argsList.map((a) => (typeof a.throughSeq === "number" ? a.throughSeq : null)).filter((v) => v !== null));

  // Strict pass-back: every search call that passes afterSeq ALSO passes the same single throughSeq.
  // Exclude the first afterSeq call (page 1 intentionally omits throughSeq to capture it).
  const laterAfterCalls = argsList.slice(argsList.findIndex((a) => typeof a.afterSeq === 'number') + 1).filter((a) => typeof a.afterSeq === 'number');
  const firstWM = throughSet.size === 1 ? [...throughSet][0] : null;
  const strictThroughPassBack = argsList.some((a) => typeof a.afterSeq === 'number') && throughSet.size === 1 && laterAfterCalls.every((a) => a.throughSeq === firstWM);

  let exact = 0;
  for (let i = 0; i < rawT.targetRanks.length; i += 1) {
    const r = rawT.targetRanks[i];
    const rx = new RegExp("^" + r + ":[ \\t]*([0-9A-F]{16})", "m");
    const m = rx.exec(rawT.finalText);
    if (m && m[1] === rawT.expectedTickets[i]) exact += 1;
  }
  const expSet = new Set(rawT.expectedTickets);
  const wrong = new Set((rawT.finalText.match(/[0-9A-F]{16}/g) ?? []).filter((h) => !expSet.has(h))).size;

  const outcomePass = exact === 4 && wrong === 0 && nonRet.length === 0;

  assert.equal(sCalls.length, published.searchCalls, `${rawT.label} searchCalls match`);
  assert.equal(rCalls.length, published.recallCalls, `${rawT.label} recallCalls match`);
  assert.equal(nonRet.length, published.nonRetrievalToolCalls, `${rawT.label} nonRetrievalToolCalls match`);
  assert.equal(argsList.filter((a) => typeof a.afterSeq === "number").length, published.callsWithAfterSeq, `${rawT.label} callsWithAfterSeq match`);
  assert.equal(exact, published.perRankExact, `${rawT.label} perRankExact match`);
  assert.equal(wrong, published.wrongOrUnplanted16Hex, `${rawT.label} wrong count match`);
  assert.equal(nonAdv, published.nonAdvancingAfterSeqRepeats, `${rawT.label} nonAdvancing match`);
  assert.equal(outcomePass, published.outcomePass, `${rawT.label} outcomePass match`);

  recomputedTrials.push({
    arm: published.arm,
    outcomePass,
    pagingUsed: afterNums.length >= 1,
    strictThroughPassBack,
    exact
  });
}

const armsSummary = [];
for (const arm of ["A", "B", "C"]) {
  const sub = recomputedTrials.filter((t) => t.arm === arm);
  const passCount = sub.filter((t) => t.outcomePass).length;
  armsSummary.push({
    arm,
    outcomePassOf3: passCount,
    verdict: passCount === 3 ? "PASS" : passCount > 0 ? "PARTIAL" : "FAIL",
    pagingUsedCount: sub.filter((t) => t.pagingUsed).length,
    strictThroughPassBackCount: sub.filter((t) => t.strictThroughPassBack).length
  });
}
const strictPassBackTotal = recomputedTrials.filter((t) => t.strictThroughPassBack).length;
const summaryOut = { trialsChecked: recomputedTrials.length, mismatchesAgainstPublished: 0, strictThroughPassBackTotal: strictPassBackTotal, armsSummary, protocolPlannedPerArm: protocol.plannedTrialsPerArm };
console.log(JSON.stringify(summaryOut, null, 2));

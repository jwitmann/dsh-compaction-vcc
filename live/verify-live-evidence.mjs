#!/usr/bin/env node
/**
 * Standalone offline verifier for live-pilot-results.json + raw-quiz-audit.json (<1s, 0 model calls).
 * Usage: node verify-live-evidence.mjs <live-pilot-results.json> <raw-quiz-audit.json>
 * Recomputes quizSearchRecallBytes from per-result charLength rows, tool-call counts from recorded
 * toolCallRecords, and exactness/fabTotal from finalText + expected/jobUniverse via gen-lib scoreFinalAnswer.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scoreFinalAnswer, classifyVerdict } from "./gen-lib.mjs";

const results = JSON.parse(readFileSync(process.argv[2], "utf8"));
const audits = JSON.parse(readFileSync(process.argv[3], "utf8"));
assert.equal(results.results.length, 8, "8 trial rows expected");
assert.equal(audits.length, 8, "8 audit rows expected");
const recomputed = [];
for (const r of results.results) {
  const a = audits.find((x) => x.label === r.label);
  assert.ok(a, `audit found for ${r.label}`);
  if (r.infraError) { recomputed.push(r); continue; }
  const calls = new Map(a.toolCallRecords.map((c) => [c.callId, c]));
  let bytes = 0;
  for (const res of a.resultRecords) if (res.name === "search" || res.name === "recall") { assert.ok(calls.has(res.callId), "linked result has tool/call"); bytes += res.charLength; }
  const searchCalls = a.toolCallRecords.filter((c) => c.name === "search");
  const recallCalls = a.toolCallRecords.filter((c) => c.name === "recall");
  const otherCalls = a.toolCallRecords.filter((c) => c.name !== "search" && c.name !== "recall");
  const allOfCalls = searchCalls.filter((c) => c.args && Array.isArray(c.args.allOf) && c.args.allOf.length > 0).length;
  const spec = { jobUniverse: a.jobUniverse, q1: { expected: a.expected.q1 }, q2: { expected: a.expected.q2 }, qneg: { expected: [] } };
  const sc = scoreFinalAnswer(a.finalText, spec);
  assert.equal(bytes, r.quizSearchRecallBytes, `quizSearchRecallBytes recomputed for ${r.label}`);
  assert.equal(searchCalls.length, r.searchCalls); assert.equal(recallCalls.length, r.recallCalls); assert.equal(otherCalls.length, r.nonRetrievalToolCalls);
  assert.equal(allOfCalls, r.allOfCalls); assert.equal(sc.trialExact, r.trialExact); assert.equal(sc.fabTotal, r.fabTotal);
  assert.equal(otherCalls.length === 0, r.h2Ok);
  recomputed.push({ ...r, ...sc });
}
const summary = classifyVerdict(recomputed, 8);
assert.equal(JSON.stringify(summary), JSON.stringify(results.summary), "classifier verdict recomputes byte-identically");
console.log("LIVE EVIDENCE VERIFIED:", summary.verdict, "byteReductionRatio=", summary.byteReductionRatio, "exact C/T=", summary.ctrlExact + "/" + summary.treatExact);

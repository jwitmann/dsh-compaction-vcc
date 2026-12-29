/**
 * Tests for default prior-checkpoint FRAMING strip (body entries stay verbatim,
 * redundant wrappers/guide/stale boilerplate are removed, no config switch) and
 * the opt-in `elidePriorCheckpoints` switch (default false → recall pointer).
 * @module dsh-compaction-vcc/test/elide-prior-checkpoints
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { makeSession } from "./helpers/session.js";
import { sessionEventAt } from "../src/session-compat.js";
import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
  DEFAULT_NOISE_PATTERNS,
  RECALL_GUIDE,
  compileNoisePatterns,
  compileNodes,
  compileRegion,
  frameCheckpoint,
  stripPriorCheckpointFraming
} from "../src/compiler.js";
import { InstantCompactionEngine, resolveConfig } from "../src/index.js";
import { compactSurfaceRegion } from "../src/region.js";
import { findCheckpointSeqs, resolveRecallReference } from "../src/recall.js";

const BASE_CONFIG = {
  maxTokens: 8192,
  textTokens: 8192,
  userTextTokens: 16384,
  toolCallTokens: 128,
  toolResultExcerptTokens: 256,
  includeReasoning: false,
  stripNoiseXml: true,
  noisePatterns: compileNoisePatterns(DEFAULT_NOISE_PATTERNS),
  toolKeyFields: {},
  toolArgTools: [],
  hideTools: [],
  elidePriorCheckpoints: false
};

const INTRO = "自动压缩: 将 12 个节点 / ~2400 tokens 编译为 5 条目 / ~300 tokens";
const HEADER = "## Compiled checkpoint: 12 nodes (seqs 1-12, ~2400 tokens) — 5 entries, ~300 tokens compiled";
const FOOTER = "尾部原文保留: 2 节点 / ~400 tokens（未被压缩,仍在对话中）";

const ckptNode = (seq, content, extraConfig = {}) => ({
  seq,
  message: { role: "user", source: { kind: "compact-checkpoint", compactionId: `c-${seq}` }, content }
});

test("stripPriorCheckpointFraming removes verified frame, guide and boilerplate, keeping body verbatim", () => {
  const entries = [
    "[user]\n决定 A：数据库表名定为 orders_v2 (seq 4)",
    "[assistant]\n修改 src/db.js，保留索引 `idx_orders_v2` (seq 5)"
  ];
  const framed = frameCheckpoint(entries, HEADER, INTRO, [FOOTER]);
  const out = stripPriorCheckpointFraming(framed);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, entries.join("\n\n"), "body entries stay byte-identical without wrapper/guide/boilerplate");
});

test("stripPriorCheckpointFraming never touches tag/guide text quoted inside body entries", () => {
  const trickyBody = [
    `[user]\n我们讨论一下这段模板原文：\n${CHECKPOINT_OPEN_TAG}\n${RECALL_GUIDE}\n</compacted-checkpoint>\n还有 ${INTRO}`,
    `[assistant]\n收到，这段文字必须原样保留。`
  ];
  const framed = frameCheckpoint(trickyBody, HEADER, INTRO, [FOOTER]);
  const out = stripPriorCheckpointFraming(framed);
  assert.equal(out.length, 1);
  assert.ok(out[0].text.includes(trickyBody[0]), "inner tag/guide quoted inside an entry survives verbatim");
  assert.ok(out[0].text.includes(trickyBody[1]), "second body entry survives");
  assert.ok(!out[0].text.startsWith(RECALL_GUIDE), "only the leading guide line was stripped");
});

test("stripPriorCheckpointFraming is a strict no-op on non-standard or malformed content", () => {
  const plain = [{ type: "text", text: "prior checkpoint body" }];
  assert.equal(stripPriorCheckpointFraming(plain), plain, "plain synthetic body returned untouched");

  const wrongClose = [
    { type: "text", text: `${RECALL_GUIDE}\n\nbody` },
    { type: "text", text: "not-the-close-tag" }
  ];
  const framedBad = [
    frameCheckpoint(["body"])[0],
    { type: "text", text: "body" },
    { type: "text", text: "</wrong-tag>" }
  ];
  assert.deepEqual(stripPriorCheckpointFraming(wrongClose), wrongClose);
  assert.equal(stripPriorCheckpointFraming(framedBad), framedBad, "mismatched close block leaves content untouched");
  const emptyArr = [];
  assert.equal(stripPriorCheckpointFraming(emptyArr), emptyArr);
  assert.equal(stripPriorCheckpointFraming(undefined), undefined);
});

test("default (switch off) carries unframed or legacy prior checkpoints verbatim and strips only real frames", () => {
  const legacy = ckptNode(10, [{ type: "text", text: "prior checkpoint body" }]);
  const user = { seq: 11, message: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "new work" }] } };
  const offDefault = compileNodes([legacy, user], { ...BASE_CONFIG });
  const offExplicit = compileNodes([legacy, user], { ...BASE_CONFIG, elidePriorCheckpoints: false });
  assert.deepEqual(offDefault.entries, offExplicit.entries, "unset and explicit false are identical");
  assert.match(offDefault.entries[0].text, /^\[system\]\nprior checkpoint body/);
  assert.equal(offDefault.stats.checkpoints, 1);

  const realEntries = ["[user]\nSENTINEL_DECISION_A (seq 2)", "[assistant]\nSENTINEL_FIX_B (seq 3)"];
  const framedNode = ckptNode(20, frameCheckpoint(realEntries, HEADER, INTRO, [FOOTER]));
  const { entries, stats } = compileNodes([framedNode, user], { ...BASE_CONFIG });
  const joined = entries.map((e) => e.text).join("\n");
  assert.equal(stats.checkpoints, 1);
  assert.ok(joined.includes("SENTINEL_DECISION_A"), "prior body entry A kept verbatim");
  assert.ok(joined.includes("SENTINEL_FIX_B"), "prior body entry B kept verbatim");
  assert.ok(!joined.includes(RECALL_GUIDE), "no inner RECALL_GUIDE copied");
  assert.ok(!joined.includes("## Compiled checkpoint:"), "no stale inner header copied");
  assert.ok(!joined.includes("自动压缩: 将"), "no stale intro copied");
  assert.ok(!joined.includes("尾部原文保留:"), "no stale retention footer copied");
});

test("default reference pointer for elidePriorCheckpoints:true emits one marker with recall pointer, and durable recall restores original body", () => {
  const sentinel = "ORIGINAL_CHECKPOINT_SENTINEL_XYZ";
  const framed = frameCheckpoint([`[user]\n${sentinel}`], HEADER, INTRO, []);
  const sessionLike = {
    events: [
      { seq: 10, type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "c1" }, content: framed } },
      { seq: 11, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "next turn" }] } }
    ]
  };
  const nodes = [
    { seq: 10, message: { role: "user", source: sessionLike.events[0].data.source, content: framed } },
    { seq: 11, message: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "next turn" }] } }
  ];
  const ordinals = new Map([[10, 1]]);
  const on = compileNodes(nodes, { ...BASE_CONFIG, elidePriorCheckpoints: true, checkpointOrdinals: ordinals });
  assert.equal(on.entries.length, 2);
  assert.equal(on.entries[0].kind, "marker", "pointer must use MARKER_KIND so Phase A/B cap elision protects it");
  assert.equal(on.stats.checkpoints, 1, "stats.checkpoints still counts prior nodes");
  assert.match(on.entries[0].text, /\[checkpoint 1\] prior checkpoint body elided/);
  assert.match(on.entries[0].text, /id:"seq 10"/);
  assert.ok(!on.entries.map((e) => e.text).join("\n").includes(sentinel), "prior checkpoint body text is not carried when opted in");
  assert.ok(!on.entries.map((e) => e.text).join("\n").includes("<compacted-checkpoint>"), "no inner tag emitted");

  // Fallback ref when checkpointOrdinals map is absent.
  const fallback = compileNodes(nodes, { ...BASE_CONFIG, elidePriorCheckpoints: true });
  assert.match(fallback.entries[0].text, /\[checkpoint @ seq 10\]/);

  // Original checkpoint event in the durable log is never mutated: recall still finds ordinal 1 and returns sentinel.
  assert.deepEqual(findCheckpointSeqs(sessionLike), [10]);
  const ref = resolveRecallReference(sessionLike, "checkpoint", "1");
  assert.deepEqual(ref, { selections: [{ start: 10, end: 10 }], errors: [] });
  assert.ok(JSON.stringify(sessionLike.events[0].data.content).includes(sentinel), "durable log body remains intact");
});

test("reference markers survive cap pressure without duplicating dropped-checkpoint blocks (provokes real elision)", () => {
  const framed1 = frameCheckpoint([`[assistant]\nPRIOR_1_BODY ${"x ".repeat(400)}`], HEADER, INTRO, []);
  const nodes = [
    ckptNode(10, framed1),
    ckptNode(20, frameCheckpoint([`[assistant]\nPRIOR_2_BODY ${"y ".repeat(400)}`], HEADER, INTRO, []))
  ];
  // Add 25 large assistant rows so cap elision triggers.
  for (let i = 0; i < 25; i += 1) {
    nodes.push({
      seq: 30 + i,
      message: { role: "assistant", source: { kind: "model" }, content: [{ type: "text", text: `${"z ".repeat(600)} ${i}` }] }
    });
  }
  const { entries, capped, stats } = compileRegion(nodes, {
    ...BASE_CONFIG,
    maxTokens: 300,
    elidePriorCheckpoints: true,
    checkpointOrdinals: new Map([[10, 1], [20, 2]])
  });
  assert.equal(capped, true, "fixture provokes real cap elision");
  assert.ok(stats.elidedRows > 0 || stats.elidedToolRows > 0, "elision actually dropped rows");
  const joined = entries.map((e) => e.text).join("\n");
  assert.ok(joined.includes("[checkpoint 1]"), "reference marker for checkpoint 1 survives cap elision");
  assert.ok(joined.includes("[checkpoint 2]"), "reference marker for checkpoint 2 survives cap elision");
  const droppedRefLines = entries.filter((e) => e.kind === "marker" && e.text.includes("earlier entries elided")).map((e) => e.text).join("\n");
  assert.ok(!/^\[checkpoint \d+\]\s*$/mu.test(droppedRefLines), "no duplicate bare `[checkpoint N]` lines from droppedCheckpoints");
});

test("config validation: elidePriorCheckpoints defaults to false, accepts booleans, rejects non-booleans", () => {
  assert.equal(resolveConfig({}).elidePriorCheckpoints, false);
  assert.equal(resolveConfig({ elidePriorCheckpoints: false }).elidePriorCheckpoints, false);
  assert.equal(resolveConfig({ elidePriorCheckpoints: true }).elidePriorCheckpoints, true);
  for (const bad of ["true", 1, null]) {
    assert.throws(() => resolveConfig({ elidePriorCheckpoints: bad }), /elidePriorCheckpoints must be a boolean/);
  }
});

/**
 * Build a session whose turn 1 contains two sentinel user facts, followed by
 * fresh delta turns. `tokenMeter` prices text length / 4 so shrink checks hold.
 */
function makeMultiRoundSession() {
  const seed = [
    { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }
  ];
  let seqCounter = 1;
  const addTurn = (turn, userText, assistantText) => {
    seed.push({ type: "turn/start", seq: seqCounter, time: seqCounter, data: { turn } });
    seqCounter += 1;
    const u = createUserMessage({ content: [{ type: "text", text: userText }], source: { kind: "user" } });
    const a = createAssistantMessage({ content: [{ type: "text", text: assistantText }], source: { provider: "p", model: "m" } });
    seed.push({ type: "user/message", seq: seqCounter, time: seqCounter, data: u, surfaceOp: "append" });
    seqCounter += 1;
    seed.push({ type: "assistant/message", seq: seqCounter, time: seqCounter, data: { turn, step: 0, stream: [], message: a }, surfaceOp: "append" });
    seqCounter += 1;
    seed.push({ type: "turn/end", seq: seqCounter, time: seqCounter, data: { turn } });
    seqCounter += 1;
  };
  addTurn(1, "FACT_ALPHA: deploy region is cn-hangzhou-a", "Acknowledged FACT_ALPHA and configured deploy pipeline");
  addTurn(2, "FACT_BETA: rollback key is KB-99117", "Recorded FACT_BETA in the release runbook");
  for (let t = 3; t <= 8; t += 1) {
    addTurn(t, `Delta turn ${t}: ${"additional implementation notes and code review findings to make the span substantially heavier. ".repeat(18)}`, `Completed delta step ${t}: ${"verified against tests and updated module docstrings accordingly. ".repeat(14)}`);
  }
  return makeSession("multi-round", seed);
}

test("real sequential compactions with default switch off keep prior body facts verbatim across rounds while frames never nest", async () => {
  const session = makeMultiRoundSession();
  const makeEngine = (extra = {}) => {
    const ctx = new Context();
    ctx.provide("tokenMeter", {
      measure: (target) => ({
        logRevision: 0,
        baseline: { kind: "none", tokens: 0 },
        surfaceDeltaTokens: 0,
        totalTokens: 0,
        surfaceTokens: 0,
        nodes: target.surface.nodes.map((seq) => {
          const ev = sessionEventAt(session, seq);
          const blocks = (ev?.data?.message ?? ev?.data)?.content ?? [];
          const len = Array.isArray(blocks) ? blocks.reduce((acc, b) => acc + (b?.text?.length ?? 0), 0) : 0;
          return { seq, tokens: Math.max(20, Math.ceil(len / 4)) };
        })
      }),
      estimateMessage: (message) => {
        const blocks = message?.content ?? [];
        const len = Array.isArray(blocks) ? blocks.reduce((acc, b) => acc + (b?.text?.length ?? 0), 0) : 0;
        return Math.max(20, Math.ceil(len / 4));
      }
    });
    return new InstantCompactionEngine(ctx, {
    auto: false,
    checkpointCap: 20000,
    textTokens: 128,
    userTextTokens: 256,
    toolCallTokens: 128,
      toolResultExcerptTokens: 64,
      maxTokens: 20000,
      ...extra
    });
  };

  // Round 1: compact the first 6 surface message nodes (turns 1–3; includes FACT_ALPHA and FACT_BETA; keeps turns 4–5 tail on surface).
  const engine1 = makeEngine();
  const firstStart = session.surface.nodes[0];
  const firstEnd = session.surface.nodes[5];
  const r1 = await compactSurfaceRegion(engine1.regionDependencies(), session, firstStart, firstEnd, undefined, { owner: null, stability: "selected-span" }, undefined);
  assert.ok(r1.summarySeq > 0);
  const cp1Event = sessionEventAt(session, r1.summarySeq + 1);
  const cp1Seq = cp1Event.seq;
  assert.ok(JSON.stringify(cp1Event.data.content).includes("FACT_ALPHA"));

  // Surface after round 1 is [cp1Seq, turn3..5 message nodes]. Compact all but the last 2 nodes so cp1Seq is inside the span.
  const round2EndIdx = session.surface.nodes.length - 3;
  const round2EndSeq = session.surface.nodes[round2EndIdx];
  const round2 = await compactSurfaceRegion(makeEngine().regionDependencies(), session, cp1Seq, round2EndSeq, undefined, { owner: null, stability: "selected-span" }, undefined);
  assert.ok(round2.shadowedSeqs.includes(cp1Seq), "round 2 compacts over prior checkpoint node");

  const surfaceAfter2 = session.surface.nodes.map((s) => sessionEventAt(session, s)).filter((e) => e.type === "user/message" && e.data.source?.kind === "compact-checkpoint");
  assert.equal(surfaceAfter2.length, 1, "only one checkpoint lives on the live surface after round 2");
  const cp2Text = surfaceAfter2[0].data.content.map((b) => b.text ?? "").join("\n");
  const tagCount = (cp2Text.match(/<compacted-checkpoint>/g) ?? []).length;
  const guideCount = (cp2Text.match(/RECALL: append-only log/g) ?? []).length;
  assert.equal(tagCount, 1, "only ONE outer <compacted-checkpoint> wrapper after second compaction");
  assert.equal(guideCount, 1, "only ONE RECALL_GUIDE after second compaction");
  assert.ok(cp2Text.includes("FACT_ALPHA"), "FACT_ALPHA body fact still present verbatim in live checkpoint after round 2");
  assert.ok(cp2Text.includes("FACT_BETA"), "FACT_BETA body fact still present verbatim in live checkpoint after round 2");
  assert.ok(!cp2Text.includes("自动压缩: 将 8 个节点"), "old round-1 intro boilerplate not carried");

  // Round 3 with elidePriorCheckpoints: true: prior checkpoint body replaced by pointer, but durable checkpoint 1 still recallable.
  const refEngine = makeEngine({ elidePriorCheckpoints: true });
  const cp2Seq = surfaceAfter2[0].seq;
  const round3EndIdx = session.surface.nodes.length - 1;
  const round3EndSeq = session.surface.nodes[round3EndIdx];
  const round3 = await compactSurfaceRegion(refEngine.regionDependencies(), session, cp2Seq, round3EndSeq, undefined, { owner: null, stability: "selected-span" }, undefined);
  assert.ok(round3.shadowedSeqs.includes(cp2Seq), "round 3 includes checkpoint 2 in span");
  const liveCp3 = session.surface.nodes.map((s) => sessionEventAt(session, s)).find((e) => e.type === "user/message" && e.data.source?.kind === "compact-checkpoint");
  const cp3Text = liveCp3.data.content.map((b) => b.text ?? "").join("\n");
  assert.ok(/\[checkpoint \d+\] prior checkpoint body elided/.test(cp3Text), "reference-mode checkpoint leaves [checkpoint N] prior checkpoint elided recall line");
  assert.ok(cp3Text.includes(`id:"seq ${cp2Seq}"`), "pointer line carries exact durable seq for recall");
  const cp2OriginalText = sessionEventAt(session, cp2Seq).data.content.map((b) => b.text ?? "").join("\n");
  assert.ok(cp2OriginalText.includes("RECALL: append-only log"), "prior checkpoint durable log event still holds its original full body (recoverable via recall)");
  // Durable log still holds all three checkpoint messages with original bodies intact.
  const durableCkpts = findCheckpointSeqs(session);
  assert.ok(durableCkpts.length >= 2, "durable log keeps every prior checkpoint event");
});

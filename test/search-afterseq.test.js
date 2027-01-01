/**
 * Fixed-window `afterSeq`/`throughSeq` cursor paging for `search`:
 * byte-identical unpaged output, watermark-bounded termination under continuous
 * self-matching log appends on real host sessions, header-preserving budget cuts,
 * contiguous-prefix packing, anchored receipt parsing, exact ground-truth counts,
 * tool schema/error contracts, and seeded property walks.
 *
 * @module dsh-compaction-vcc/test/search-afterseq
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createAssistantMessage, createToolResultMessage, createUserMessage, HarnessError } from "@deepseek-ai/dsh-llm";
import { estimateEntryTokens } from "../src/compiler.js";
import { projectMessageText, recallSession, resolveRecallReference } from "../src/recall.js";
import { compileSearchPattern, InvalidSearchCursorError, searchSession } from "../src/search.js";
import { defineRecallCommand, resolveConfig as resolveCommandConfig } from "../src/command.js";
import { defineSearchTool, resolveConfig as resolveToolConfig } from "../src/tool.js";
import { makeSession } from "./helpers/session.js";
import { sessionEventAt, sessionEvents } from "../src/session-compat.js";

const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 };
const ANCHORED_NEXT_RE = /^\[search page: (\d+) listed, (\d+) remaining in seq range \((\d+), (\d+)\]; next afterSeq=(\d+)\]$/gmu;
const HEADER_SEQ_RE = /^\[seq (\d+): /gmu;

function makeStubSession(events) {
  return {
    snapshotEvents: () => events.slice(),
    eventAt: (seq) => events.find((e) => e?.seq === seq),
    deriveEventMessage: (event) => {
      if (event === null || event === undefined) return null;
      if (event.type === "user/message") {
        if (Array.isArray(event.data?.content)) return { role: "user", content: event.data.content };
        return { role: "user", content: [{ type: "text", text: String(event.data?.content) }] };
      }
      if (event.type === "assistant/message") return event.data?.message ?? { role: "assistant", content: event.data?.content ?? [] };
      if (event.type === "tool/result") return event.data?.message ?? null;
      return null;
    }
  };
}

function u(seq, text) {
  return { seq, type: "user/message", data: { content: [{ type: "text", text }] } };
}

function expectedCleanKind(session, event) {
  const msg = session.deriveEventMessage(event);
  const rawKind = msg !== null ? msg.role : event.type;
  return String(rawKind ?? "").replace(/[\r\n\u2028\u2029]+/gu, " ").replace(/\s+/gu, " ");
}

function eventBody(session, event) {
  const msg = session.deriveEventMessage(event);
  return msg !== null ? projectMessageText(msg) : `[${event.type}]\n${JSON.stringify(event.data ?? null)}`;
}

/** Independent ground truth: seq-ascending, seq-deduped matching seqs inside (afterSeq, throughSeq]. */
function groundTruthWindow(session, patternSource, afterSeq, throughSeq) {
  const re = compileSearchPattern(patternSource);
  const seqSet = new Set();
  for (const e of sessionEvents(session)) {
    if (e === null || e === undefined || !Number.isSafeInteger(e.seq)) continue;
    if (e.seq <= afterSeq || e.seq > throughSeq) continue;
    seqSet.add(e.seq);
  }
  const out = [];
  for (const seq of [...seqSet].sort((a, b) => a - b)) {
    const e = sessionEventAt(session, seq);
    if (!e) continue;
    if (eventBody(session, e).split("\n").some((line) => re.test(line))) out.push(seq);
  }
  return out;
}

/** Parse receipts from text using anchored whole-line patterns only. */
function groundTruthEventsWindow(session, patternSource, afterSeq, throughSeq) {
  const re = compileSearchPattern(patternSource);
  const seqSet = new Set();
  for (const e of sessionEvents(session)) {
    if (e === null || e === undefined || !Number.isSafeInteger(e.seq)) continue;
    if (e.seq <= afterSeq || e.seq > throughSeq) continue;
    seqSet.add(e.seq);
  }
  const out = [];
  for (const seq of [...seqSet].sort((a, b) => a - b)) {
    const e = sessionEventAt(session, seq);
    if (!e) continue;
    if (eventBody(session, e).split("\n").some((line) => re.test(line))) out.push(e);
  }
  return out;
}

function parseReceipt(text) {
  const lastPara = text.split("\n\n").at(-1);
  const nextM = /^\[search page: (\d+) listed, (\d+) remaining in seq range \((\d+), (\d+)\]; next afterSeq=(\d+)\]$/.exec(lastPara);
  if (nextM !== null) {
    return { kind: "next", listed: Number(nextM[1]), remaining: Number(nextM[2]), after: Number(nextM[3]), through: Number(nextM[4]), next: Number(nextM[5]) };
  }
  const compM = /^\[search page complete: 0 remaining in seq range \((\d+), (\d+)\]; no next afterSeq\]$/.exec(lastPara);
  if (compM !== null) return { kind: "complete", after: Number(compM[1]), through: Number(compM[2]) };
  const incM = /^\[search page incomplete: (\d+) remaining in seq range \((\d+), (\d+)\]; no next afterSeq\]$/.exec(lastPara);
  if (incM !== null) return { kind: "incomplete", remaining: Number(incM[1]), after: Number(incM[2]), through: Number(incM[3]) };
  assert.fail(`unrecognized final receipt paragraph: ${JSON.stringify(lastPara)}`);
}

/** Walk by nextAfterSeq field, asserting exact ground-truth counts and headers on every page. */
function walkWindow(session, pattern, config, afterSeq, throughSeq) {
  let through = throughSeq;
  let after = afterSeq;
  const seqs = [];
  const pages = [];
  const maxPages = 5000;
  for (let hop = 0; hop < maxPages; hop += 1) {
    const page = searchSession(session, pattern, config, { afterSeq: after, ...(through !== undefined ? { throughSeq: through } : {}) });
    if (through === undefined) through = page.throughSeq;
    assert.equal(page.throughSeq, through);
    const gt = groundTruthWindow(session, pattern, after, through);
    assert.equal(page.totalMatches, gt.length, `page totalMatches equals ground truth in window (${after}, ${through}]`);
    assert.equal(page.omitted, gt.length - page.hits.length, "omitted equals exact ground-truth unlisted count");
    assert.ok(page.tokens <= config.maxRecallTokens || config.maxRecallTokens < 0, `tokens ${page.tokens} <= budget ${config.maxRecallTokens}`);
    for (let i = 0; i < page.hits.length; i += 1) {
      const hit = page.hits[i];
      assert.ok(Number.isSafeInteger(hit.seq) && hit.seq > after && hit.seq <= through && hit.seq >= 1);
      assert.equal(typeof hit.kind, "string");
      const firstLineEnd = hit.text.indexOf("\n");
      assert.ok(firstLineEnd > 0, "hit block has a newline after its header line");
      const headerLine = hit.text.slice(0, firstLineEnd);
      assert.equal(headerLine, `[seq ${hit.seq}: ${hit.kind}]`, "header line equals exact single-line header and closes with ]");
      assert.ok(headerLine.endsWith("]") && !headerLine.slice(1, -1).includes("\r") && !/[\r\u2028\u2029]/u.test(headerLine));
      if (i > 0) assert.ok(hit.seq > page.hits[i - 1].seq, "page seqs strictly ascending");
    }
    // Positional text fidelity: blocks are separated by exact \n\n right after header line.
    const firstHeader = `[search "${page.pattern}": ${page.totalMatches} matching event(s) in seq range (${after}, ${through}]]`;
    assert.ok(page.text.startsWith(firstHeader + "\n\n"));
    let pos = firstHeader.length + 2;
    for (const hit of page.hits) {
      assert.ok(page.text.startsWith(hit.text, pos), "verbatim hit block at expected text position");
      pos += hit.text.length + 2;
    }
    const rc = parseReceipt(page.text);
    assert.equal(rc.after, after);
    assert.equal(rc.through, through);
    pages.push(page);
    seqs.push(...page.hits.map((h) => h.seq));
    if (rc.kind === "next") {
      assert.equal(rc.listed, page.hits.length);
      assert.equal(rc.remaining, page.omitted);
      assert.equal(rc.next, page.nextAfterSeq);
      assert.ok(rc.next > after && rc.next <= through);
      after = rc.next;
      continue;
    }
    assert.equal(page.nextAfterSeq, undefined);
    assert.equal(rc.kind, page.omitted === 0 ? "complete" : "incomplete");
    return { seqs, pages, through, lastReceipt: rc };
  }
  throw new Error("walk exceeded maxPages without terminating");
}

const PIN_CASES = [{"events":[],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":0,"type":"turn/start","data":{"turn":1}},{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha beta"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":0,"type":"user/message","data":{"content":[{"type":"text","text":"alpha zero"}]}},{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha one"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 0 word "}]}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 1 word "}]}},{"seq":5,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 2 word "}]}},{"seq":7,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 3 word "}]}},{"seq":9,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 4 word "}]}},{"seq":11,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 5 word "}]}},{"seq":13,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 6 word "}]}},{"seq":15,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 7 word "}]}},{"seq":17,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 8 word "}]}},{"seq":19,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 9 word "}]}},{"seq":21,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 10 word "}]}},{"seq":23,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 11 word "}]}},{"seq":25,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 12 word "}]}},{"seq":27,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 13 word "}]}},{"seq":29,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 14 word "}]}},{"seq":31,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 15 word "}]}},{"seq":33,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 16 word "}]}},{"seq":35,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 17 word "}]}},{"seq":37,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 18 word "}]}},{"seq":39,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 19 word "}]}},{"seq":41,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 20 word "}]}},{"seq":43,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 21 word "}]}},{"seq":45,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 22 word "}]}},{"seq":47,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 23 word "}]}},{"seq":49,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 24 word "}]}},{"seq":51,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 25 word "}]}},{"seq":53,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 26 word "}]}},{"seq":55,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 27 word "}]}},{"seq":57,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 28 word "}]}},{"seq":59,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 29 word "}]}},{"seq":61,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 30 word "}]}},{"seq":63,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 31 word "}]}},{"seq":65,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 32 word "}]}},{"seq":67,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 33 word "}]}},{"seq":69,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 34 word "}]}},{"seq":71,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 35 word "}]}},{"seq":73,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 36 word "}]}},{"seq":75,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 37 word "}]}},{"seq":77,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 38 word "}]}},{"seq":79,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 39 word "}]}},{"seq":81,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 40 word "}]}},{"seq":83,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 41 word "}]}},{"seq":85,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 42 word "}]}},{"seq":87,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 43 word "}]}},{"seq":89,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 44 word "}]}},{"seq":91,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 45 word "}]}},{"seq":93,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 46 word "}]}},{"seq":95,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 47 word "}]}},{"seq":97,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 48 word "}]}},{"seq":99,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 49 word "}]}},{"seq":101,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 50 word "}]}},{"seq":103,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 51 word "}]}},{"seq":105,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 52 word "}]}},{"seq":107,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 53 word "}]}},{"seq":109,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 54 word "}]}},{"seq":111,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 55 word "}]}},{"seq":113,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 56 word "}]}},{"seq":115,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 57 word "}]}},{"seq":117,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 58 word "}]}},{"seq":119,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 59 word "}]}},{"seq":121,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 60 word "}]}},{"seq":123,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 61 word "}]}},{"seq":125,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 62 word "}]}},{"seq":127,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 63 word "}]}},{"seq":129,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 64 word "}]}},{"seq":131,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 65 word "}]}},{"seq":133,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 66 word "}]}},{"seq":135,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 67 word "}]}},{"seq":137,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 68 word "}]}},{"seq":139,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 69 word "}]}},{"seq":141,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 70 word "}]}},{"seq":143,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 71 word "}]}},{"seq":145,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 72 word "}]}},{"seq":147,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 73 word "}]}},{"seq":149,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 74 word "}]}},{"seq":151,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 75 word "}]}},{"seq":153,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 76 word "}]}},{"seq":155,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 77 word "}]}},{"seq":157,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 78 word "}]}},{"seq":159,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 79 word "}]}},{"seq":161,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 80 word "}]}},{"seq":163,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 81 word "}]}},{"seq":165,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 82 word "}]}},{"seq":167,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 83 word "}]}},{"seq":169,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 84 word "}]}},{"seq":171,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 85 word "}]}},{"seq":173,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 86 word "}]}},{"seq":175,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 87 word "}]}},{"seq":177,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 88 word "}]}},{"seq":179,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 89 word "}]}},{"seq":181,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 90 word "}]}},{"seq":183,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 91 word "}]}},{"seq":185,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 92 word "}]}},{"seq":187,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 93 word "}]}},{"seq":189,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 94 word "}]}},{"seq":191,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 95 word "}]}},{"seq":193,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 96 word "}]}},{"seq":195,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 97 word "}]}},{"seq":197,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 98 word "}]}},{"seq":199,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 99 word "}]}},{"seq":201,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 100 word "}]}},{"seq":203,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 101 word "}]}},{"seq":205,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 102 word "}]}},{"seq":207,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 103 word "}]}},{"seq":209,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 104 word "}]}},{"seq":211,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 105 word "}]}},{"seq":213,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 106 word "}]}},{"seq":215,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 107 word "}]}},{"seq":217,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 108 word "}]}},{"seq":219,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 109 word "}]}},{"seq":221,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 110 word "}]}},{"seq":223,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 111 word "}]}},{"seq":225,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 112 word "}]}},{"seq":227,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 113 word "}]}},{"seq":229,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 114 word "}]}},{"seq":231,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 115 word "}]}},{"seq":233,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 116 word "}]}},{"seq":235,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 117 word "}]}},{"seq":237,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 118 word "}]}},{"seq":239,"type":"user/message","data":{"content":[{"type":"text","text":"alpha item 119 word "}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 0 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 1 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 2 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":4,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 3 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":5,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 4 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":6,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 5 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":7,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 6 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":8,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 7 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":9,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 8 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":10,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 9 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":11,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 10 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":12,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 11 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":13,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 12 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":14,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 13 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":15,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 14 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":16,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 15 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":17,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 16 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":18,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 17 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":19,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 18 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":20,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 19 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":21,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 20 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":22,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 21 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":23,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 22 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":24,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 23 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":25,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 24 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":26,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 25 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":27,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 26 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":28,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 27 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":29,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 28 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}},{"seq":30,"type":"user/message","data":{"content":[{"type":"text","text":"alpha row 29 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":500,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word "}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":10,"maxSearchHits":50}},{"events":[{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"needle"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":5,"type":"user/message","data":{"content":[{"type":"text","text":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxneedleyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"}]}}],"pattern":"needle","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠🧠alpha🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":4,"type":"user/message","data":{"content":[{"type":"text","text":"alpha\nalpha\nbeta\nalpha"}]}},{"seq":9,"type":"tool/call","data":{"arguments":"{\"q\":\"alpha\"}"}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":10,"type":"user/message","data":{"content":[{"type":"text","text":"alpha one"},{"type":"reasoning","text":"alpha reason"},{"type":"tool-call","name":"read","arguments":"{\"path\":\"alpha.ts\"}"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[null,{"seq":7,"type":"user/message","data":{"content":[{"type":"text","text":"alpha"}]}},{"type":"session","data":{}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"alpha"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":2}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"中文阿尔法 alpha"}]}}],"pattern":"阿尔法","cfg":{"maxRecallTokens":30,"maxSearchHits":50}},{"events":[{"seq":10,"type":"user/message","data":{"content":[{"type":"text","text":"beta 0"}]}},{"seq":11,"type":"user/message","data":{"content":[{"type":"text","text":"beta 1"}]}},{"seq":12,"type":"user/message","data":{"content":[{"type":"text","text":"beta 2"}]}},{"seq":13,"type":"user/message","data":{"content":[{"type":"text","text":"beta 3"}]}},{"seq":14,"type":"user/message","data":{"content":[{"type":"text","text":"beta 4"}]}},{"seq":15,"type":"user/message","data":{"content":[{"type":"text","text":"beta 5"}]}},{"seq":16,"type":"user/message","data":{"content":[{"type":"text","text":"beta 6"}]}},{"seq":17,"type":"user/message","data":{"content":[{"type":"text","text":"beta 7"}]}},{"seq":18,"type":"user/message","data":{"content":[{"type":"text","text":"beta 8"}]}},{"seq":19,"type":"user/message","data":{"content":[{"type":"text","text":"beta 9"}]}},{"seq":20,"type":"user/message","data":{"content":[{"type":"text","text":"beta 10"}]}},{"seq":21,"type":"user/message","data":{"content":[{"type":"text","text":"beta 11"}]}},{"seq":22,"type":"user/message","data":{"content":[{"type":"text","text":"beta 12"}]}},{"seq":23,"type":"user/message","data":{"content":[{"type":"text","text":"beta 13"}]}},{"seq":24,"type":"user/message","data":{"content":[{"type":"text","text":"beta 14"}]}},{"seq":25,"type":"user/message","data":{"content":[{"type":"text","text":"beta 15"}]}},{"seq":26,"type":"user/message","data":{"content":[{"type":"text","text":"beta 16"}]}},{"seq":27,"type":"user/message","data":{"content":[{"type":"text","text":"beta 17"}]}},{"seq":28,"type":"user/message","data":{"content":[{"type":"text","text":"beta 18"}]}},{"seq":29,"type":"user/message","data":{"content":[{"type":"text","text":"beta 19"}]}},{"seq":30,"type":"user/message","data":{"content":[{"type":"text","text":"beta 20"}]}},{"seq":31,"type":"user/message","data":{"content":[{"type":"text","text":"beta 21"}]}},{"seq":32,"type":"user/message","data":{"content":[{"type":"text","text":"beta 22"}]}},{"seq":33,"type":"user/message","data":{"content":[{"type":"text","text":"beta 23"}]}},{"seq":34,"type":"user/message","data":{"content":[{"type":"text","text":"beta 24"}]}},{"seq":35,"type":"user/message","data":{"content":[{"type":"text","text":"beta 25"}]}},{"seq":36,"type":"user/message","data":{"content":[{"type":"text","text":"beta 26"}]}},{"seq":37,"type":"user/message","data":{"content":[{"type":"text","text":"beta 27"}]}},{"seq":38,"type":"user/message","data":{"content":[{"type":"text","text":"beta 28"}]}},{"seq":39,"type":"user/message","data":{"content":[{"type":"text","text":"beta 29"}]}},{"seq":40,"type":"user/message","data":{"content":[{"type":"text","text":"beta 30"}]}},{"seq":41,"type":"user/message","data":{"content":[{"type":"text","text":"beta 31"}]}},{"seq":42,"type":"user/message","data":{"content":[{"type":"text","text":"beta 32"}]}},{"seq":43,"type":"user/message","data":{"content":[{"type":"text","text":"beta 33"}]}},{"seq":44,"type":"user/message","data":{"content":[{"type":"text","text":"beta 34"}]}},{"seq":45,"type":"user/message","data":{"content":[{"type":"text","text":"beta 35"}]}},{"seq":46,"type":"user/message","data":{"content":[{"type":"text","text":"beta 36"}]}},{"seq":47,"type":"user/message","data":{"content":[{"type":"text","text":"beta 37"}]}},{"seq":48,"type":"user/message","data":{"content":[{"type":"text","text":"beta 38"}]}},{"seq":49,"type":"user/message","data":{"content":[{"type":"text","text":"beta 39"}]}},{"seq":50,"type":"user/message","data":{"content":[{"type":"text","text":"beta 40"}]}},{"seq":51,"type":"user/message","data":{"content":[{"type":"text","text":"beta 41"}]}},{"seq":52,"type":"user/message","data":{"content":[{"type":"text","text":"beta 42"}]}},{"seq":53,"type":"user/message","data":{"content":[{"type":"text","text":"beta 43"}]}},{"seq":54,"type":"user/message","data":{"content":[{"type":"text","text":"beta 44"}]}},{"seq":55,"type":"user/message","data":{"content":[{"type":"text","text":"beta 45"}]}},{"seq":56,"type":"user/message","data":{"content":[{"type":"text","text":"beta 46"}]}},{"seq":57,"type":"user/message","data":{"content":[{"type":"text","text":"beta 47"}]}},{"seq":58,"type":"user/message","data":{"content":[{"type":"text","text":"beta 48"}]}},{"seq":59,"type":"user/message","data":{"content":[{"type":"text","text":"beta 49"}]}},{"seq":60,"type":"user/message","data":{"content":[{"type":"text","text":"beta 50"}]}},{"seq":61,"type":"user/message","data":{"content":[{"type":"text","text":"beta 51"}]}},{"seq":62,"type":"user/message","data":{"content":[{"type":"text","text":"beta 52"}]}},{"seq":63,"type":"user/message","data":{"content":[{"type":"text","text":"beta 53"}]}},{"seq":64,"type":"user/message","data":{"content":[{"type":"text","text":"beta 54"}]}},{"seq":65,"type":"user/message","data":{"content":[{"type":"text","text":"beta 55"}]}},{"seq":66,"type":"user/message","data":{"content":[{"type":"text","text":"beta 56"}]}},{"seq":67,"type":"user/message","data":{"content":[{"type":"text","text":"beta 57"}]}},{"seq":68,"type":"user/message","data":{"content":[{"type":"text","text":"beta 58"}]}},{"seq":69,"type":"user/message","data":{"content":[{"type":"text","text":"beta 59"}]}},{"seq":70,"type":"user/message","data":{"content":[{"type":"text","text":"beta 60"}]}},{"seq":71,"type":"user/message","data":{"content":[{"type":"text","text":"beta 61"}]}},{"seq":72,"type":"user/message","data":{"content":[{"type":"text","text":"beta 62"}]}},{"seq":73,"type":"user/message","data":{"content":[{"type":"text","text":"beta 63"}]}},{"seq":74,"type":"user/message","data":{"content":[{"type":"text","text":"beta 64"}]}},{"seq":75,"type":"user/message","data":{"content":[{"type":"text","text":"beta 65"}]}},{"seq":76,"type":"user/message","data":{"content":[{"type":"text","text":"beta 66"}]}},{"seq":77,"type":"user/message","data":{"content":[{"type":"text","text":"beta 67"}]}},{"seq":78,"type":"user/message","data":{"content":[{"type":"text","text":"beta 68"}]}},{"seq":79,"type":"user/message","data":{"content":[{"type":"text","text":"beta 69"}]}},{"seq":80,"type":"user/message","data":{"content":[{"type":"text","text":"beta 70"}]}},{"seq":81,"type":"user/message","data":{"content":[{"type":"text","text":"beta 71"}]}},{"seq":82,"type":"user/message","data":{"content":[{"type":"text","text":"beta 72"}]}},{"seq":83,"type":"user/message","data":{"content":[{"type":"text","text":"beta 73"}]}},{"seq":84,"type":"user/message","data":{"content":[{"type":"text","text":"beta 74"}]}},{"seq":85,"type":"user/message","data":{"content":[{"type":"text","text":"beta 75"}]}},{"seq":86,"type":"user/message","data":{"content":[{"type":"text","text":"beta 76"}]}},{"seq":87,"type":"user/message","data":{"content":[{"type":"text","text":"beta 77"}]}},{"seq":88,"type":"user/message","data":{"content":[{"type":"text","text":"beta 78"}]}},{"seq":89,"type":"user/message","data":{"content":[{"type":"text","text":"beta 79"}]}}],"pattern":"beta","cfg":{"maxRecallTokens":16000,"maxSearchHits":20}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha"}]}},{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"beta"}]}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"alpha"}]}}],"pattern":"alpha|beta","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"line1 alpha\nline2 beta\nline3 alpha"}]}}],"pattern":"line2","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"\u001b[31malpha\u001b[0m beta"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"alpha\t\rbeta"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":0,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 0"}]}},{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 1"}]}},{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 2"}]}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 3"}]}},{"seq":4,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 4"}]}},{"seq":5,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 5"}]}},{"seq":6,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 6"}]}},{"seq":7,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 7"}]}},{"seq":8,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 8"}]}},{"seq":9,"type":"user/message","data":{"content":[{"type":"text","text":"common alpha 9"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":25,"maxSearchHits":3}},{"events":[{"seq":20,"type":"user/message","data":{"content":[{"type":"text","text":"alpha"}]}}],"pattern":"ALPHA","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"a.b+c alpha"}]}},{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"axbyc alpha"}]}}],"pattern":"a.b\\+c","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 0"}]}},{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 1"}]}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 2"}]}},{"seq":4,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 3"}]}},{"seq":5,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 4"}]}},{"seq":6,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 5"}]}},{"seq":7,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 6"}]}},{"seq":8,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 7"}]}},{"seq":9,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 8"}]}},{"seq":10,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 9"}]}},{"seq":11,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 10"}]}},{"seq":12,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 11"}]}},{"seq":13,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 12"}]}},{"seq":14,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 13"}]}},{"seq":15,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 14"}]}},{"seq":16,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 15"}]}},{"seq":17,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 16"}]}},{"seq":18,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 17"}]}},{"seq":19,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 18"}]}},{"seq":20,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 19"}]}},{"seq":21,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 20"}]}},{"seq":22,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 21"}]}},{"seq":23,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 22"}]}},{"seq":24,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 23"}]}},{"seq":25,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 24"}]}},{"seq":26,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 25"}]}},{"seq":27,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 26"}]}},{"seq":28,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 27"}]}},{"seq":29,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 28"}]}},{"seq":30,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 29"}]}},{"seq":31,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 30"}]}},{"seq":32,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 31"}]}},{"seq":33,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 32"}]}},{"seq":34,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 33"}]}},{"seq":35,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 34"}]}},{"seq":36,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 35"}]}},{"seq":37,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 36"}]}},{"seq":38,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 37"}]}},{"seq":39,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 38"}]}},{"seq":40,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 39"}]}},{"seq":41,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 40"}]}},{"seq":42,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 41"}]}},{"seq":43,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 42"}]}},{"seq":44,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 43"}]}},{"seq":45,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 44"}]}},{"seq":46,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 45"}]}},{"seq":47,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 46"}]}},{"seq":48,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 47"}]}},{"seq":49,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 48"}]}},{"seq":50,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 49"}]}},{"seq":51,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 50"}]}},{"seq":52,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 51"}]}},{"seq":53,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 52"}]}},{"seq":54,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 53"}]}},{"seq":55,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 54"}]}},{"seq":56,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 55"}]}},{"seq":57,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 56"}]}},{"seq":58,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 57"}]}},{"seq":59,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 58"}]}},{"seq":60,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 59"}]}},{"seq":61,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 60"}]}},{"seq":62,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 61"}]}},{"seq":63,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 62"}]}},{"seq":64,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 63"}]}},{"seq":65,"type":"user/message","data":{"content":[{"type":"text","text":"α alpha 64"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":800,"maxSearchHits":60}},{"events":[{"seq":2,"type":"user/message","data":{"content":"plain string content alpha"}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}},{"events":[{"seq":1,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 0"}]}},{"seq":2,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 1"}]}},{"seq":3,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 2"}]}},{"seq":4,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 3"}]}},{"seq":5,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 4"}]}},{"seq":6,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 5"}]}},{"seq":7,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 6"}]}},{"seq":8,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 7"}]}},{"seq":9,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 8"}]}},{"seq":10,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 9"}]}},{"seq":11,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 10"}]}},{"seq":12,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 11"}]}},{"seq":13,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 12"}]}},{"seq":14,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 13"}]}},{"seq":15,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 14"}]}},{"seq":16,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 15"}]}},{"seq":17,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 16"}]}},{"seq":18,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 17"}]}},{"seq":19,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 18"}]}},{"seq":20,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 19"}]}},{"seq":21,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 20"}]}},{"seq":22,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 21"}]}},{"seq":23,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 22"}]}},{"seq":24,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 23"}]}},{"seq":25,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 24"}]}},{"seq":26,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 25"}]}},{"seq":27,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 26"}]}},{"seq":28,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 27"}]}},{"seq":29,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 28"}]}},{"seq":30,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 29"}]}},{"seq":31,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 30"}]}},{"seq":32,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 31"}]}},{"seq":33,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 32"}]}},{"seq":34,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 33"}]}},{"seq":35,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 34"}]}},{"seq":36,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 35"}]}},{"seq":37,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 36"}]}},{"seq":38,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 37"}]}},{"seq":39,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 38"}]}},{"seq":40,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 39"}]}},{"seq":41,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 40"}]}},{"seq":42,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 41"}]}},{"seq":43,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 42"}]}},{"seq":44,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 43"}]}},{"seq":45,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 44"}]}},{"seq":46,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 45"}]}},{"seq":47,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 46"}]}},{"seq":48,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 47"}]}},{"seq":49,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 48"}]}},{"seq":50,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 49"}]}},{"seq":51,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 50"}]}},{"seq":52,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 51"}]}},{"seq":53,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 52"}]}},{"seq":54,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 53"}]}},{"seq":55,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 54"}]}},{"seq":56,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 55"}]}},{"seq":57,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 56"}]}},{"seq":58,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 57"}]}},{"seq":59,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 58"}]}},{"seq":60,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 59"}]}},{"seq":61,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 60"}]}},{"seq":62,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 61"}]}},{"seq":63,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 62"}]}},{"seq":64,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 63"}]}},{"seq":65,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 64"}]}},{"seq":66,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 65"}]}},{"seq":67,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 66"}]}},{"seq":68,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 67"}]}},{"seq":69,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 68"}]}},{"seq":70,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 69"}]}},{"seq":71,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 70"}]}},{"seq":72,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 71"}]}},{"seq":73,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 72"}]}},{"seq":74,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 73"}]}},{"seq":75,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 74"}]}},{"seq":76,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 75"}]}},{"seq":77,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 76"}]}},{"seq":78,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 77"}]}},{"seq":79,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 78"}]}},{"seq":80,"type":"user/message","data":{"content":[{"type":"text","text":"overflow alpha 79"}]}}],"pattern":"alpha","cfg":{"maxRecallTokens":16000,"maxSearchHits":50}}];
const PIN_HASHES = ["36b65197d433f5a669d26d1bf986a20777bcf0002135e127d1745e64501cfbd9","18faf3b6f952d4fc2f386f8de42dd216fe7c6a1fa34f33deec0b49ddf0a7e295","9a78d5275d32da73bfd080cf9a78f97ddbe744430ec2845dbd2885e9e2c1431e","465e95afabd7065440b623b3f3e5d6c5f0ab288c81549cff92f25b0b43f4d957","ad50ac1fc6f2045e7673a75f74d5356d3dd4083a3b2c607ab255157a60c9ac86","51f3bd08767d0bb3707bf097e83ca3cf0266e1d9fda5169ff50ec6c07d5a344a","36b65197d433f5a669d26d1bf986a20777bcf0002135e127d1745e64501cfbd9","8fe09c0298a002e4cec156b35613316c59a042d8ef599695d7a17770f0f9e660","d773da0cc7e0b58ee40efe9734a97c6ebf639c5c8e1578884b5e162169ecd58a","63558b124710aa8906f768b55fb1754156e7b55814a4f36df7b9451fd5a1add6","c189164d103b8c70698bcd3cdd8bd4602ac7895de9adf96539b7f21b5199ba4d","34478723c8dc1c764162b6d29a7f1bbbedc51481c9a9821092174065392ea5a1","09e1c9024914257bffdc73d7ba1fd561c154c8f2d06b095f13ef69212faf5ba8","7d127476e2388406a4d93881f02d86b97d8a2a029ebc70a167d63c447c1fe368","0431910e027ff242f9592eba1dbf90baeb316335b8b4e1189b43aea27d766879","1bb127fb66078e42f97db79774c302a976a4fc9dc0a1c3aa3b5a00c9e0bef28d","18faf3b6f952d4fc2f386f8de42dd216fe7c6a1fa34f33deec0b49ddf0a7e295","c9e6f55db6f7a776f36c97fcc305913d2a5865d19c23690a84ae72f781572561","25e09807cb80966ef574d50e75f10a5ab3cadeaaed6e5093006c7bb84b2d37b4","8519e995722000520df3d7ced23e9523c7c05672ed31caafcf04538511b57875","8bb06a88f77359253c90fa36052f7eba15cca6f628adf4ff9e66f7d4031ddf11","3735e8aa3b9759936df417162ff68dfacc60d0903b9a48c62e5ac707eb9063bd","ec11cac85f986f18518478476a68e16f6f30f13025d193523a1cfebb2710434d","e94af2366a2d8e1cae6e93df2dcaba38669e1a6810a6f2c7088fb2bdf18b428d"];


test("validates afterSeq and throughSeq independently and defaults cleanly", () => {
  const session = makeStubSession([u(1, "alpha one"), u(2, "alpha two")]);
  const badValues = [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "5", null, true, {}, Symbol("s"), 10n, Object.create(null)];
  for (const bad of badValues) {
    assert.throws(() => searchSession(session, "alpha", CFG, { afterSeq: bad }), (e) => e instanceof InvalidSearchCursorError && /afterSeq/.test(e.message));
    assert.throws(() => searchSession(session, "alpha", CFG, { throughSeq: bad }), (e) => e instanceof InvalidSearchCursorError && /throughSeq/.test(e.message));
    assert.throws(() => searchSession(session, "alpha", CFG, { afterSeq: 0, throughSeq: bad }), InvalidSearchCursorError);
  }
  // Unpaged is taken only when neither cursor field is given.
  const unpaged = searchSession(session, "alpha", CFG);
  for (const opts of [undefined, null, {}, 42, "x"]) {
    assert.deepEqual(searchSession(session, "alpha", CFG, opts), unpaged);
  }
  // throughSeq alone starts paged walk from afterSeq = 0 and bounds seq <= throughSeq.
  const onlyThrough = searchSession(session, "alpha", CFG, { throughSeq: 1 });
  assert.deepEqual(onlyThrough.hits.map((h) => h.seq), [1]);
  assert.equal(onlyThrough.throughSeq, 1);
  assert.equal(onlyThrough.omitted, 0);
  assert.equal(parseReceipt(onlyThrough.text).kind, "complete");
});

test("unpaged searchSession output is byte-identical to main 700df8f across 24 diverse cases (full JSON sha256)", () => {
  PIN_CASES.forEach((c, i) => {
    const result = searchSession(makeStubSession(c.events), c.pattern, c.cfg);
    const sha = createHash("sha256").update(JSON.stringify(result)).digest("hex");
    assert.equal(sha, PIN_HASHES[i], `unpaged pin #${i} must match main byte-for-byte`);
    assert.deepEqual(Object.keys(result).sort(), ["hits", "omitted", "pattern", "text", "tokens", "totalMatches", "truncated"]);
  });
});

test("unpaged tool execute and /recall slash command outputs are unchanged even on >50-hit overflow", async () => {
  const events = Array.from({ length: 70 }, (_, i) => u(i + 1, `overflow row ${i} commonword`));
  const session = makeStubSession(events);
  const tool = defineSearchTool(resolveToolConfig({}));
  const tOut = await tool.execute({ pattern: "commonword" }, { agent: { session } });
  const coreUnpaged = searchSession(session, "commonword", resolveToolConfig({}));
  assert.deepEqual(tOut, {
    text: coreUnpaged.text,
    pattern: coreUnpaged.pattern,
    totalMatches: coreUnpaged.totalMatches,
    omitted: coreUnpaged.omitted,
    truncated: coreUnpaged.truncated,
    tokens: coreUnpaged.tokens
  });
  assert.ok(coreUnpaged.omitted > 0);
  assert.ok(!tOut.text.includes("afterSeq"));

  let appendedText = "";
  const cmdSession = {
    ...session,
    append: async (_type, msg) => {
      appendedText = msg.content.map((b) => b.text ?? "").join("");
      return { seq: 999 };
    }
  };
  const cmd = defineRecallCommand(resolveCommandConfig({}));
  const res = await cmd.handler({ rawInput: "commonword", agent: { session: cmdSession, runMaintenance: (f) => f(new AbortController().signal) }, signal: new AbortController().signal }, {});
  assert.equal(res.kind, "success");
  assert.equal(appendedText, coreUnpaged.text, "/recall appended text byte-identical to main unpaged search output");
  assert.ok(!appendedText.includes("afterSeq"));
});

test("basic paged walk captures throughSeq and enumerates exact ground truth with clean receipts", () => {
  const events = Array.from({ length: 130 }, (_, i) => u(i + 1, `page basic ${i} needle`));
  events.push(u(999, "non-matching far tail"));
  const session = makeStubSession(events);
  const walk = walkWindow(session, "needle", CFG, 0, undefined);
  const expected = groundTruthWindow(session, "needle", 0, 999);
  assert.deepEqual(walk.seqs, expected);
  assert.equal(walk.through, 999);
  assert.equal(walk.lastReceipt.kind, "complete");
  assert.ok(walk.pages.length >= 3, "requires multiple pages");
});

test("watermark bounds live walks on real host Session despite continuous self-matching appends after EVERY page", () => {
  const scenarios = [
    { label: "default", seedCount: 120, linesPerEvent: 1, cfg: { maxSearchHits: 50, maxRecallTokens: 16000 } },
    { label: "v1-limit-cycle-regime", seedCount: 150, linesPerEvent: 12, cfg: { maxSearchHits: 50, maxRecallTokens: 400 } },
    { label: "maxHits2", seedCount: 120, linesPerEvent: 1, cfg: { maxSearchHits: 2, maxRecallTokens: 16000 } },
    { label: "maxHits1", seedCount: 120, linesPerEvent: 1, cfg: { maxSearchHits: 1, maxRecallTokens: 16000 } }
  ];
  for (const sc of scenarios) {
    const seed = [{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }];
    for (let i = 0; i < sc.seedCount; i += 1) {
      const text = Array.from({ length: sc.linesPerEvent }, (_, k) => `needle line ${k} item ${i}`).join("\n");
      seed.push({
        type: "user/message",
        seq: i + 1,
        time: 2 + i,
        data: createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }),
        surfaceOp: "append"
      });
    }
    const session = makeSession(`sess${sc.label.replace(/\W/g, "")}`, seed);
    const firstPage = searchSession(session, "needle", sc.cfg, { afterSeq: 0 });
    const through = firstPage.throughSeq;
    const expected = groundTruthWindow(session, "needle", 0, through);
    assert.equal(expected.length, sc.seedCount);

    const seen = [...firstPage.hits.map((h) => h.seq)];
    let after = firstPage.nextAfterSeq;
    let hops = 1;
    // Append REAL matching tool-call + tool-result rows after EVERY page — never stop appending during loop.
    while (after !== undefined) {
      const prevCallId = `call-${hops}`;
      session.append("assistant/message", { turn: 1, step: 0, stream: [], message: createAssistantMessage({
        content: [{ type: "tool-call", id: prevCallId, name: "search", arguments: JSON.stringify({ pattern: "needle", afterSeq: after, throughSeq: through }) }],
        source: { provider: "p", model: "m" }
      }) }, { surfaceOp: "append" });
      const page = searchSession(session, "needle", sc.cfg, { afterSeq: after, throughSeq: through });
      session.append("tool/result", { message: createToolResultMessage({
        callId: prevCallId,
        content: [{ type: "text", text: page.text }],
        isError: false
      }) }, { surfaceOp: "append" });
      hops += 1;
      assert.ok(hops <= expected.length + 1, `${sc.label}: walk must terminate within ground-truth count + 1 pages`);
      assert.equal(page.throughSeq, through, "throughSeq stays fixed across walk");
      for (const hit of page.hits) {
        assert.ok(hit.seq <= through, `hit seq ${hit.seq} must not exceed watermark ${through}`);
        assert.ok(hit.text.startsWith(`[seq ${hit.seq}: ${hit.kind}]`));
      }
      seen.push(...page.hits.map((h) => h.seq));
      after = page.nextAfterSeq;
      if (after === undefined) {
        assert.equal(page.omitted, 0, "terminal page has 0 remaining in fixed window");
        assert.equal(parseReceipt(page.text).kind, "complete");
      }
    }
    assert.deepEqual(seen, expected, `${sc.label}: exact original window seqs recovered, zero self-trace contamination`);
    const maxLogSeqAfter = Math.max(...session.snapshotEvents().map((e) => e.seq));
    assert.ok(maxLogSeqAfter > through, `${sc.label}: concurrent appends really grew log beyond watermark (${maxLogSeqAfter} > ${through})`);
  }
});

test("throughSeq bounds window explicitly; empty window and throughSeq-only calls behave cleanly", () => {
  const session = makeStubSession(Array.from({ length: 20 }, (_, i) => u(i + 1, "alpha match")));
  const bounded = walkWindow(session, "alpha", CFG, 0, 10);
  assert.deepEqual(bounded.seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const emptyWindow = searchSession(session, "alpha", CFG, { afterSeq: 10, throughSeq: 5 });
  assert.deepEqual(emptyWindow.hits, []);
  assert.equal(emptyWindow.totalMatches, 0);
  assert.equal(emptyWindow.omitted, 0);
  assert.equal(emptyWindow.throughSeq, 5);
  assert.ok(!("nextAfterSeq" in emptyWindow));
  assert.equal(parseReceipt(emptyWindow.text).kind, "complete");
});

test("universal paged invariants sweep across budgets 1..120 and varied block shapes (headers, budgets, exact counts, cut notes)", () => {
  const shapes = [
    () => "needle " + "a".repeat(20), // v1 false-cut fixture
    () => "needle " + "word ".repeat(88),
    () => Array.from({ length: 18 }, (_, k) => `needle multi line ${k}`).join("\n"),
    () => `${"🧠".repeat(450)}needle${"🚀".repeat(450)}`
  ];
  for (let si = 0; si < shapes.length; si += 1) {
    const events = Array.from({ length: 6 }, (_, i) => u(i * 3 + 1, shapes[si]() + ` [item ${i}]`));
    const session = makeStubSession(events);
    for (let budget = 1; budget <= 120; budget += 1) {
      const cfg = { maxRecallTokens: budget, maxSearchHits: 50 };
      const walk = walkWindow(session, "needle", cfg, 0, undefined);
      const gt = groundTruthWindow(session, "needle", 0, walk.through);
      assert.ok(walk.pages.length <= gt.length + 1, `budget ${budget} pages bounded by gt+1`);
      // Walked seqs must be a contiguous prefix of ground truth (zero skips out of order).
      assert.deepEqual(walk.seqs, gt.slice(0, walk.seqs.length), `budget ${budget} walked seqs are exact ground-truth prefix`);
      if (walk.lastReceipt.kind === "complete") {
        assert.deepEqual(walk.seqs, gt, `budget ${budget} complete walk enumerates every ground-truth seq`);
      } else {
        assert.equal(walk.lastReceipt.kind, "incomplete");
        // Incomplete without cursor only allowed when next unlisted match's header exceeds budget (or cap < 1).
        assert.ok(walk.seqs.length === 0, "incomplete walk stops with zero hits on that page (prior pages may have hits)");
        const remainingGt = groundTruthEventsWindow(session, "needle", 0, walk.through);
        const firstUnlisted = remainingGt[0];
        const headerCost = estimateEntryTokens(`[seq ${firstUnlisted.seq}: ${expectedCleanKind(session, firstUnlisted)}]\n`);
        assert.ok(headerCost > budget, `first unlisted header cost ${headerCost} > budget ${budget}`);
      }
      // Cut-note exact biconditional against independently rendered uncapped full blocks:
      const fullProbe = searchSession(session, "needle", { maxRecallTokens: 1000000, maxSearchHits: 500 });
      const fullBySeq = new Map(fullProbe.hits.map((h) => [h.seq, h.text]));
      for (const page of walk.pages) {
        const cutM = /^\[body cut by search budget on seq (\d+) — /mu.exec(page.text);
        const anyBodyCut = page.hits.some((h) => h.text !== fullBySeq.get(h.seq));
        assert.equal(cutM !== null, anyBodyCut, `cut note iff some block body shortened (budget ${budget})`);
        if (cutM !== null) {
          const cutSeqNum = Number(cutM[1]);
          const cutHits = page.hits.filter((h) => h.text !== fullBySeq.get(h.seq));
          assert.equal(cutHits.length, 1, "at most one body-cut block per page");
          const hit = page.hits.find((h) => h.seq === cutSeqNum);
          assert.ok(hit !== undefined && cutHits[0] === hit, "cut note names exactly the shortened block");
          const fullText = fullBySeq.get(cutSeqNum);
          assert.ok(hit.text.length < fullText.length, "cut text is strictly shorter than full block");
          const bodyPart = hit.text.split("...(truncated from search budget)")[0];
          assert.ok(fullText.startsWith(bodyPart), "cut text body is exact prefix of full block");
          assert.ok(page.text.includes(`id:"${cutSeqNum}"`), "cut note gives direct recall id");
        }
      }
    }
  }
  // v1 false-cut exact input at budget 12 must never claim budget-cut for full delivered block:
  const v1 = searchSession(makeStubSession([u(1, "needle " + "a".repeat(20))]), "needle", { maxRecallTokens: 12, maxSearchHits: 50 }, { afterSeq: 0 });
  assert.ok(v1.tokens <= 12);
  const fullBlockText = `[seq 1: user]\n  1: needle ${"a".repeat(20)}`;
  if (v1.text.includes("body cut by search budget")) {
    const bodyPart = v1.hits[0].text.split("...(truncated from search budget)")[0];
    assert.ok(v1.hits[0].text.length < fullBlockText.length && fullBlockText.startsWith(bodyPart));
  } else {
    assert.equal(v1.hits[0].text, fullBlockText, "uncut block never labeled cut");
  }
});

test("contiguous-prefix packing never jumps cursor over a non-fitting middle block to fit a small tail block", () => {
  const e1 = u(10, `SEQPACK a ${"u".repeat(30)}`);
  const e2 = u(20, `SEQPACK b ${"word ".repeat(120)}`);
  const e3 = u(30, `SEQPACK c ${"v".repeat(30)}`);
  const full = searchSession(makeStubSession([e1, e2, e3]), "SEQPACK", { maxRecallTokens: 100000, maxSearchHits: 10 });
  const [b1, b2, b3] = full.hits.map((h) => ({ cost: estimateEntryTokens(h.text), text: h.text }));
  assert.ok(b2.cost > b1.cost + b3.cost, `fixture geometry (${b1.cost}, ${b2.cost}, ${b3.cost})`);
  const budget = b2.cost + 2;
  const session = makeStubSession([e1, e2, e3]);
  const p1 = searchSession(session, "SEQPACK", { maxRecallTokens: budget, maxSearchHits: 50 }, { afterSeq: 0 });
  assert.deepEqual(p1.hits.map((h) => h.seq), [10]);
  assert.equal(p1.nextAfterSeq, 10);
  const p2 = searchSession(session, "SEQPACK", { maxRecallTokens: budget, maxSearchHits: 50 }, { afterSeq: p1.nextAfterSeq, throughSeq: p1.throughSeq });
  assert.equal(p2.hits[0].seq, 20, "middle block is first on next page, not skipped");
  assert.equal(p2.hits[0].text, b2.text, "deferred middle block rendered byte-identically whole");
  const walk = walkWindow(session, "SEQPACK", { maxRecallTokens: budget, maxSearchHits: 50 }, 0, undefined);
  assert.deepEqual(walk.seqs, [10, 20, 30]);
  for (const page of walk.pages) assert.ok(page.tokens <= budget);
});

test("lone oversized blocks are cut with full header, named with recall pointer, and terminate; plain recall restores body", () => {
  const events = Array.from({ length: 5 }, (_, i) => u(10 + i, `GIANT_NEEDLE row ${i} ` + "abcd ".repeat(400) + `TAIL_${i}`));
  const session = makeStubSession(events);
  const cfg = { maxRecallTokens: 150, maxSearchHits: 50 };
  const walk = walkWindow(session, "GIANT_NEEDLE", cfg, 0, undefined);
  assert.deepEqual(walk.seqs, [10, 11, 12, 13, 14]);
  assert.equal(walk.pages.length, 5);
  assert.equal(walk.lastReceipt.kind, "complete");
  for (const page of walk.pages) {
    assert.ok(!page.text.includes("all listed"), "never uses ambiguous bare all listed phrase");
    const m = /^\[body cut by search budget on seq (\d+) — restore full original via recall with type:"seq", id:"(\d+)"\]$/mu.exec(page.text);
    assert.ok(m !== null && m[1] === m[2], "cut note carries matching seq and recall id");
  }
  const { selections } = resolveRecallReference(session, "seq", "12");
  const rec = recallSession(session, selections, CFG);
  assert.equal(rec.missing, 0);
  assert.ok(rec.text.includes("TAIL_2"), "recall restores tail cut by search budget");

  const single = walkWindow(makeStubSession([events[0]]), "GIANT_NEEDLE", cfg, 0, undefined);
  assert.equal(single.pages.length, 1);
  assert.equal(single.lastReceipt.kind, "complete");
  assert.ok(single.pages[0].text.includes("body cut by search budget on seq 10"));
});

test("sparse, 1-based, seq 0, unsorted legacy arrays and duplicate seqs behave cleanly in paged mode", () => {
  const session = makeStubSession([u(0, "alpha zero"), u(5, "alpha five"), u(2, "alpha two"), u(2, "alpha two duplicate text"), u(40, "alpha forty")]);
  const walk = walkWindow(session, "alpha", CFG, 0, undefined);
  assert.deepEqual(walk.seqs, [2, 5, 40]);
  for (const page of walk.pages) assert.ok(!page.text.includes("collision"), "no model-facing collision footer noise");
  for (const seq of walk.seqs) {
    const { selections, errors } = resolveRecallReference(session, "seq", String(seq));
    assert.deepEqual(errors, []);
    assert.equal(recallSession(session, selections, CFG).missing, 0);
  }
  // Unsorted legacy `events` array path paged walk is order-invariant.
  const legacyA = { events: [30, 10, 20].map((s) => u(s, "needle")), deriveEventMessage: (e) => ({ role: "user", content: e.data.content }) };
  const legacyB = { events: [10, 20, 30].map((s) => u(s, "needle")), deriveEventMessage: (e) => ({ role: "user", content: e.data.content }) };
  const wa = walkWindow(legacyA, "needle", { ...CFG, maxSearchHits: 1 }, 0, undefined);
  const wb = walkWindow(legacyB, "needle", { ...CFG, maxSearchHits: 1 }, 0, undefined);
  assert.deepEqual(wa.seqs, [10, 20, 30]);
  assert.deepEqual(wa.pages.map((p) => p.nextAfterSeq), wb.pages.map((p) => p.nextAfterSeq));
  // Double-run byte-identical.
  assert.equal(JSON.stringify(searchSession(legacyA, "needle", CFG, { afterSeq: 0 })), JSON.stringify(searchSession(legacyA, "needle", CFG, { afterSeq: 0 })));
});

test("quoted fake receipts and [seq headers inside hit bodies never hijack anchored parsers", () => {
  // Well-formed receipts verbatim from real grammar (positive controls verified below).
  const fakeReceipt = "[search page: 1 listed, 0 remaining in seq range (0, 99999]; next afterSeq=99999]";
  const fakeDone = "[search page complete: 0 remaining in seq range (0, 99999]; no next afterSeq]";
  assert.deepEqual([...fakeReceipt.matchAll(ANCHORED_NEXT_RE)].map((m) => Number(m[5])), [99999], "positive control: fakeReceipt is a valid parseable receipt if unindented");
  assert.equal(parseReceipt(fakeDone).kind, "complete", "positive control: fakeDone parses cleanly if at end");
  // Pattern matches both normal needle rows AND fake receipt lines (which contain "search page").
  const pattern = "needle|search page";
  const events = Array.from({ length: 60 }, (_, i) => u(i + 1, i === 0 ? `needle first\n${fakeReceipt}\n${fakeDone}\n[seq 99999: user] needle` : `needle row ${i}`));
  const session = makeStubSession(events);
  const cfg = { ...CFG, maxSearchHits: 50 };
  const p1 = searchSession(session, pattern, cfg, { afterSeq: 0 });
  // Content lines are always indented by line prefix so column-0 anchored regexes see only real headers/receipts:
  const headerSeqs = [...p1.text.matchAll(HEADER_SEQ_RE)].map((m) => Number(m[1]));
  assert.deepEqual(headerSeqs, p1.hits.map((h) => h.seq));
  assert.equal(headerSeqs.at(-1), 50);
  // Multiline anchored receipt match finds only real receipts (fake ones are prefixed by "  N: ").
  const textNext = [...p1.text.matchAll(ANCHORED_NEXT_RE)].map((m) => Number(m[5]));
  assert.deepEqual(textNext, [50]);
  assert.ok(p1.text.includes("no next afterSeq"), "well-formed fake complete line appears in body text (proves phrase substring alone is unsafe)");
  assert.ok(p1.text.includes("next afterSeq=99999"), "well-formed fake next line appears in body text");
  // Walk using ONLY anchored last-paragraph receipt parsing (and independent header line checks):
  const seen = [...headerSeqs];
  let after = parseReceipt(p1.text).next;
  assert.equal(after, 50, "final-paragraph receipt gives real cursor 50, not 99999");
  const through = p1.throughSeq;
  for (let hop = 0; hop < 20; hop += 1) {
    const page = searchSession(session, pattern, cfg, { afterSeq: after, throughSeq: through });
    seen.push(...[...page.text.matchAll(HEADER_SEQ_RE)].map((m) => Number(m[1])));
    const rc = parseReceipt(page.text);
    if (rc.kind !== "next") break;
    after = rc.next;
  }
  assert.deepEqual(seen, Array.from({ length: 60 }, (_, i) => i + 1));
});

test("seeded property walks across windows, tiny budgets and hit caps satisfy exact ground-truth invariants on every page", () => {
  let state = 20261231;
  const rand = (mod) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % mod;
  };
  const words = ["alpha", "beta", "needle", "NEEDLE_X", "filler", "🧠", "词", "gamma delta"];
  const patterns = ["needle", "needle|alpha", "n.*x", "commonline", "zzz-none"];
  let completeCount = 0;
  let incompleteCount = 0;
  for (let trial = 0; trial < 150; trial += 1) {
    const events = [];
    const numericSeqs = [];
    let nextSeq = rand(2);
    const rawCount = rand(160);
    for (let i = 0; i < rawCount; i += 1) {
      const roll = rand(20);
      if (roll === 0) { events.push(null); continue; }
      if (roll === 1) { events.push({ type: "session", data: { version: 4 } }); continue; }
      const seq = roll === 2 && numericSeqs.length > 0 ? numericSeqs[rand(numericSeqs.length)] : nextSeq;
      numericSeqs.push(seq);
      nextSeq = seq + 1 + (rand(5) === 0 ? rand(25) : 0);
      const lineCount = 1 + rand(13);
      const text = Array.from({ length: lineCount }, () => words[rand(words.length)]).join(rand(4) === 0 ? "\n" : " ");
      if (rand(2) === 0) events.push(u(seq, text));
      else events.push({ seq, type: "turn/log", data: { payload: text } });
    }
    if (rand(2) === 1) {
      for (let i = events.length - 1; i > 0; i -= 1) {
        const j = rand(i + 1);
        [events[i], events[j]] = [events[j], events[i]];
      }
    }
    const session = makeStubSession(events);
    const maxSeq = Math.max(0, ...events.map((e) => e?.seq ?? 0));
    const cfg = {
      maxSearchHits: [1, 2, 3, 7, 50][rand(5)],
      maxRecallTokens: [1, 2, 5, 7, 12, 16, 20, 29, 60, 150, 16000][rand(11)]
    };
    const pattern = patterns[rand(patterns.length)];
    const afterSeq = [0, rand(maxSeq + 1)][rand(2)];
    const throughSeq = [maxSeq, rand(maxSeq + 1)][rand(2)];
    const walk = walkWindow(session, pattern, cfg, afterSeq, throughSeq);
    const gt = groundTruthWindow(session, pattern, afterSeq, walk.through);
    assert.ok(walk.pages.length <= gt.length + 1);
    assert.deepEqual(walk.seqs, gt.slice(0, walk.seqs.length), "walked seqs are exact contiguous ground-truth prefix");
    if (walk.lastReceipt.kind === "complete") {
      assert.deepEqual(walk.seqs, gt);
      completeCount += 1;
    } else {
      const gtEvents = groundTruthEventsWindow(session, pattern, afterSeq, walk.through);
      assert.ok(gtEvents.length > walk.seqs.length, "incomplete leaves unlisted matches");
      const nextUnlisted = gtEvents[walk.seqs.length];
      const nextHeaderCost = estimateEntryTokens(`[seq ${nextUnlisted.seq}: ${expectedCleanKind(session, nextUnlisted)}]\n`);
      assert.ok(cfg.maxSearchHits < 1 || nextHeaderCost > cfg.maxRecallTokens, `incomplete trigger proven: next header cost ${nextHeaderCost} vs budget ${cfg.maxRecallTokens}`);
      incompleteCount += 1;
    }
  }
  assert.ok(completeCount > 100, `most random configs complete normally (${completeCount} complete, ${incompleteCount} tiny-budget incomplete)`);
});

test("search tool wiring: optional afterSeq/throughSeq, output fields, exact error codes, descriptions, presentCall", async () => {
  const tool = defineSearchTool(resolveToolConfig({}));
  assert.deepEqual(tool.parameters.required, ["pattern"]);
  assert.equal(tool.parameters.properties.afterSeq.type, "integer");
  assert.equal(tool.parameters.properties.throughSeq.type, "integer");
  assert.ok(tool.parameters.properties.afterSeq.description.length > 0);
  assert.ok(tool.parameters.properties.throughSeq.description.length > 0);
  assert.deepEqual(tool.output.schema.required, ["text", "pattern", "totalMatches", "omitted", "truncated", "tokens"]);
  assert.match(tool.description, /afterSeq/u);
  assert.match(tool.description, /throughSeq/u);
  assert.match(tool.description, /no next afterSeq/u);
  assert.match(tool.description, /\[search page \.\.\.\]/u);

  const session = makeStubSession(Array.from({ length: 60 }, (_, i) => u(i + 1, `wire needle ${i}`)));
  const exec = { agent: { session } };
  const p1 = await tool.execute({ pattern: "wire", afterSeq: 0 }, exec);
  assert.equal(p1.throughSeq, 60);
  assert.equal(typeof p1.nextAfterSeq, "number");
  assert.ok(p1.nextAfterSeq < p1.throughSeq || p1.omitted === 0);
  assert.equal(tool.output.render({ pattern: "wire" }, p1)[0].text, p1.text);

  // Model-eye walk via tool.execute structured paged fields AND text receipts:
  const seen = [...p1.text.matchAll(HEADER_SEQ_RE)].map((m) => Number(m[1]));
  let after = p1.nextAfterSeq;
  while (after !== undefined) {
    const page = await tool.execute({ pattern: "wire", afterSeq: after, throughSeq: p1.throughSeq }, exec);
    seen.push(...[...page.text.matchAll(HEADER_SEQ_RE)].map((m) => Number(m[1])));
    after = page.nextAfterSeq;
  }
  assert.deepEqual(seen, Array.from({ length: 60 }, (_, i) => i + 1));

  const term = await tool.execute({ pattern: "wire", afterSeq: 59 }, exec);
  assert.equal(term.throughSeq, 60);
  assert.ok(!("nextAfterSeq" in term));
  const unpaged = await tool.execute({ pattern: "wire" }, exec);
  assert.deepEqual(Object.keys(unpaged).sort(), ["omitted", "pattern", "text", "tokens", "totalMatches", "truncated"]);

  for (const key of ["afterSeq", "throughSeq"]) {
    for (const badInt of [-1, 2 ** 53]) {
      await assert.rejects(tool.execute({ pattern: "wire", [key]: badInt }, exec), (e) => e instanceof HarnessError && e.code === "SEARCH_INVALID_CURSOR");
    }
    for (const badType of [1.5, NaN, Infinity, "5", null]) {
      await assert.rejects(tool.execute({ pattern: "wire", [key]: badType }, exec), (e) => e.code === "INVALID_ARGS");
    }
  }
  await assert.rejects(tool.execute({ pattern: "(unclosed" }, exec), (e) => e instanceof HarnessError && e.code === "SEARCH_INVALID_PATTERN");

  assert.equal(tool.presentCall({ pattern: "wire" }).rawInput, "wire");
  assert.ok(tool.presentCall({ pattern: "wire", afterSeq: 10 }).rawInput.includes("10"));
  assert.ok(tool.presentCall({ pattern: "wire", throughSeq: 50 }).rawInput.includes("throughSeq 50"), "throughSeq-only call distinguished in presentCall");
  assert.ok(tool.presentCall({ pattern: "wire", afterSeq: 10, throughSeq: 50 }).rawInput.includes("50"));
});

test("SF1 regression: cutBodyToFit never emits longer-than-full cut or drops body as budget rises at mode flip", () => {
  // Case A from cold review: 40-char block costing 19 tokens at budget 18.
  const sA = makeStubSession([u(1, "needle a b c d 词词词词词词")]);
  const pA = searchSession(sA, "needle", { maxRecallTokens: 18, maxSearchHits: 50 }, { afterSeq: 0 });
  const fullA = searchSession(sA, "needle", { maxRecallTokens: 100000, maxSearchHits: 50 }, { afterSeq: 0 }).hits[0].text;
  assert.ok(pA.tokens <= 18);
  assert.ok(pA.hits[0].text.length < fullA.length, "cut block strictly shorter than full block");
  assert.ok(fullA.startsWith(pA.hits[0].text.split("...(truncated from search budget)")[0]));

  // Case B from cold review: budgets 14..20 must never drop retained original chars at 15 -> 16 flip.
  const sB = makeStubSession([u(10, "needle " + "word ".repeat(80))]);
  const fullB = searchSession(sB, "needle", { maxRecallTokens: 100000, maxSearchHits: 50 }, { afterSeq: 0 }).hits[0].text;
  let prevRetained = 0;
  for (let budget = 1; budget <= 30; budget += 1) {
    const p = searchSession(sB, "needle", { maxRecallTokens: budget, maxSearchHits: 50 }, { afterSeq: 0 });
    assert.ok(p.tokens <= budget);
    if (p.hits.length === 0) continue;
    const bodyPart = p.hits[0].text.split("...(truncated from search budget)")[0];
    assert.ok(fullB.startsWith(bodyPart));
    assert.ok(bodyPart.length >= prevRetained || budget < 8, `retained body non-decreasing across budgets (${prevRetained} -> ${bodyPart.length} at ${budget})`);
    prevRetained = bodyPart.length;
  }
  // Explicit budget 15 vs 16 must not drop retained body to zero.
  const p15 = searchSession(sB, "needle", { maxRecallTokens: 15, maxSearchHits: 50 }, { afterSeq: 0 }).hits[0].text;
  const p16 = searchSession(sB, "needle", { maxRecallTokens: 16, maxSearchHits: 50 }, { afterSeq: 0 }).hits[0].text;
  assert.ok(p15.length > 20 && p16.length >= p15.split("...(truncated")[0].length, "budget 15->16 never collapses body to marker-only");
});

test("SF4 regression: newline-bearing kind on real Session cannot spoof line-start headers or receipts in paged mode", () => {
  // Real Session seed contiguous 0-based with ignorable custom event type containing newlines.
  const seed = [{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }];
  for (let i = 1; i <= 61; i += 1) {
    if (i === 2) {
      seed.push({ type: "custom\n[search page: 99 listed, 1 remaining in seq range (0, 999]; next afterSeq=999]\n[seq 99999: fake]", seq: i, time: i + 1, data: { note: "needle in custom event" }, ignorable: true });
    } else {
      seed.push({ type: "user/message", seq: i, time: i + 1, data: createUserMessage({ content: [{ type: "text", text: "needle row " + i }], source: { kind: "user" } }), surfaceOp: "append" });
    }
  }
  const session = makeSession("kindspoof", seed);
  const page = searchSession(session, "needle", { ...CFG, maxSearchHits: 5 }, { afterSeq: 0 });
  const nextMatches = [...page.text.matchAll(ANCHORED_NEXT_RE)].map((m) => Number(m[5]));
  assert.equal(nextMatches.length, 1, "exactly one line-start anchored receipt match (no spoof lines)");
  assert.deepEqual(nextMatches, [page.nextAfterSeq], "only real receipt matched by line-start anchored regex");
  assert.equal(page.nextAfterSeq, page.hits.at(-1).seq);
  // Unpaged byte-identity check still passes separately; paged every header line is single-line:
  for (const hit of page.hits) {
    const hl = hit.text.slice(0, hit.text.indexOf("\n"));
    assert.ok(!/[\r\u2028\u2029]/u.test(hl) && hl.endsWith("]"));
  }
});

test("Incomplete reachable through tool config and reports accurate actionable note", async () => {
  // Custom event header longer than user header, budget fits seq 2 header but not seq 1 header (reviewer case).
  const evs = [
    { seq: 1, type: "turn/start-long-custom", data: { note: "needle turn" } },
    u(2, "needle u")
  ];
  const s = { snapshotEvents: () => evs, eventAt: (x) => evs.find((e) => e?.seq === x), deriveEventMessage: (e) => (e.type === "user/message" ? { role: "user", content: e.data.content } : null) };
  const h1 = estimateEntryTokens(`[seq 1: turn/start-long-custom]\n`);
  const h2 = estimateEntryTokens(`[seq 2: user]\n`);
  assert.ok(h1 > h2, "fixture headers ordered");
  const page = searchSession(s, "needle", { maxRecallTokens: h2, maxSearchHits: 50 }, { afterSeq: 0 });
  assert.equal(page.hits.length, 0);
  assert.equal(page.omitted, 2);
  assert.equal(parseReceipt(page.text).kind, "incomplete");
  assert.ok(page.text.includes("next unlisted matching hit's header"), "note names next unlisted hit header accurately");
  assert.ok(!page.text.includes("too small to list a hit on this page"), "no misleading 'too small to list a hit' claim");
  assert.ok(page.text.includes("narrow the pattern"), "model-actionable advice included");
  assert.ok(!page.text.includes("raise maxRecallTokens"), "does not tell model to raise non-parameter config");

  // Through tool with resolveConfig({ maxRecallTokens: 5 }) also reaches incomplete cleanly and passes output schema.
  const tool = defineSearchTool(resolveToolConfig({ maxRecallTokens: 5 }));
  const tPage = await tool.execute({ pattern: "needle", afterSeq: 0 }, { agent: { session: s } });
  assert.ok(!("hits" in tPage), "structured tool result does not expose a hits array key");
  assert.equal(tPage.omitted, 2);
  assert.ok(tPage.text.includes("no next afterSeq"));
});

test("Duplicate-seq canonical resolution matches recall and prototype/own-property cursor hygiene", () => {
  // Legacy events array with duplicate seq where sessionEventAt positional shortcut picks a specific element.
  const evs = Array.from({ length: 6 }, (_, i) => u(i + 1, "filler"));
  evs[0] = u(5, "needle AT-INDEX-0");
  evs[5] = u(5, "needle AT-INDEX-5");
  const s = { events: evs, deriveEventMessage: (e) => ({ role: "user", content: e.data.content }) };
  const p = searchSession(s, "needle", CFG, { afterSeq: 0 });
  assert.equal(p.hits.length, 1);
  assert.equal(p.hits[0].seq, 5);
  const { selections } = resolveRecallReference(s, "seq", "5");
  const rec = recallSession(s, selections, CFG);
  assert.equal(rec.missing, 0);
  // Body rendered by paged search must be exact body restored by recall.
  const recalledBody = rec.text.split("\n").slice(1).join("\n");
  const searchLineBody = p.hits[0].text.split("\n")[1].replace(/^ {2}\d+: /u, "");
  assert.equal(searchLineBody, recalledBody.split("\n")[0], "paged search renders exact event recall restores");

  // Inherited Object.prototype / prototype options do not trigger paged mode (own-property guard).
  const protoOpts = Object.create({ afterSeq: 0 });
  assert.deepEqual(searchSession(s, "needle", CFG, protoOpts), searchSession(s, "needle", CFG));
  const prevProto = Object.prototype.afterSeq;
  try {
    Object.prototype.afterSeq = 0;
    assert.deepEqual(searchSession(s, "needle", CFG, {}), searchSession(s, "needle", CFG));
  } finally {
    if (prevProto === undefined) delete Object.prototype.afterSeq; else Object.prototype.afterSeq = prevProto;
  }
  // Getter TOCTOU: single read per own property; values validated from snapshot locals.
  let reads = 0;
  const getterOpts = { get afterSeq() { reads += 1; return reads === 1 ? 0 : -50; } };
  const pg = searchSession(s, "needle", CFG, getterOpts);
  assert.equal(reads, 1, "afterSeq getter read exactly once");
  assert.ok(pg.hits.every((h) => h.seq >= 1));
});

test("U+2028/U+2029 inside paged hit bodies (short and windowed long lines) never spoof m-anchored headers or receipts", () => {
  const fakeNext = "[search page: 1 listed, 0 remaining in seq range (0, 999]; next afterSeq=999]";
  const fakeNextLong = "[search page: 555 listed, 0 remaining in seq range (0, 999]; next afterSeq=555]";
  const fakeDone = "[search page complete: 0 remaining in seq range (0, 999]; no next afterSeq]";
  const fakeInc = "[search page incomplete: 3 remaining in seq range (0, 999]; no next afterSeq]";
  assert.equal([...fakeNext.matchAll(ANCHORED_NEXT_RE)].length, 1, "positive control: unindented fakeNext matches ANCHORED_NEXT_RE");

  const events = [
    u(1, `needle first\u2028${fakeNext}\u2029[seq 99999: user] needle`),
    u(2, `needle second\u2028${fakeDone}`),
    u(3, `needle third\u2029${fakeInc}`),
    // Long-line (>800 chars) windowed path: needle at char 0 puts window [0..500] over \u2028 fake receipt at ~310.
    u(4, `needle ${"x".repeat(300)}\u2028${fakeNextLong}\u2029${"y".repeat(1000)}`),
    u(5, "needle fifth plain")
  ];
  const session = makeStubSession(events);

  // Unpaged rendering must stay byte-untouched (raw U+2028/U+2029 preserved).
  const unpaged = searchSession(session, "needle", CFG);
  assert.ok(unpaged.text.includes("\u2028") && unpaged.text.includes("\u2029"), "unpaged body lines keep raw U+2028/U+2029");

  const seenHeaders = [];
  for (const budget of [16000, 1200, 120, 80, 60, 45]) {
    const cfg = { maxRecallTokens: budget, maxSearchHits: 50 };
    const walk = walkWindow(session, "needle", cfg, 0, undefined);
    assert.deepEqual(walk.seqs, [1, 2, 3, 4, 5], `budget ${budget}: exact ground-truth seqs recovered`);
    for (const page of walk.pages) {
      const anySearchPageLines = [...page.text.matchAll(/^\[search page[^\n]*/gmu)];
      assert.equal(anySearchPageLines.length, 1, `budget ${budget}: exactly one m-anchored ^[search page line (the real receipt)`);
      assert.equal(anySearchPageLines[0][0], page.text.split("\n\n").at(-1));
      const headerSeqs = [...page.text.matchAll(HEADER_SEQ_RE)].map((m) => Number(m[1]));
      assert.deepEqual(headerSeqs, page.hits.map((h) => h.seq), `budget ${budget}: m-anchored header seqs match exact hit seqs`);
      const textNext = [...page.text.matchAll(ANCHORED_NEXT_RE)].map((m) => Number(m[5]));
      assert.deepEqual(textNext, page.nextAfterSeq !== undefined ? [page.nextAfterSeq] : [], `budget ${budget}: ANCHORED_NEXT_RE only matches real next cursor`);
      assert.ok(!/[\u2028\u2029]/u.test(page.text), "paged text contains no U+2028/U+2029 line terminators");
    }
    seenHeaders.push(...walk.seqs);
  }
  assert.equal(seenHeaders.length, 6 * 5);

  // Also verify cut-prefix pages specifically (lone oversized first block) never spoof anchored regexes.
  for (const budget of [40, 50, 70, 100]) {
    const page = searchSession(session, "needle", { maxRecallTokens: budget, maxSearchHits: 50 }, { afterSeq: 0 });
    assert.equal([...page.text.matchAll(/^\[search page[^\n]*/gmu)].length, 1);
    assert.deepEqual([...page.text.matchAll(HEADER_SEQ_RE)].map((m) => Number(m[1])), page.hits.map((h) => h.seq));
    assert.deepEqual([...page.text.matchAll(ANCHORED_NEXT_RE)].map((m) => Number(m[5])), page.nextAfterSeq !== undefined ? [page.nextAfterSeq] : []);
  }
});

test("paged window re-checks sessionEventAt / bySeq .seq per contract against inconsistent stubs", () => {
  // Case A: snapshotEvents-only stub whose legacy `events` array resolves positional indices to wrong-seq events
  // (and contains no event with .seq === 5 or 6 so sessionEventAt returns the mismatched positional entry).
  const positionalEvents = Array.from({ length: 90 }, (_, i) => u(i + 100, "filler elsewhere"));
  positionalEvents[5] = u(77, "needle OUT OF WINDOW 77");
  positionalEvents[6] = u(88, "needle ALSO OUT OF WINDOW 88");
  const snapOnly = {
    snapshotEvents: () => [u(5, "needle IN SNAPSHOT 5"), u(6, "needle IN SNAPSHOT 6")],
    events: positionalEvents,
    deriveEventMessage: (e) => ({ role: "user", content: e.data.content })
  };
  const pageA = searchSession(snapOnly, "needle", CFG, { afterSeq: 0 });
  assert.equal(pageA.throughSeq, 6);
  assert.deepEqual(pageA.hits.map((h) => h.seq), [5, 6], "never emit wrong-seq events from mismatched sessionEventAt positional fallback");
  assert.equal(pageA.totalMatches, 2);
  assert.equal(pageA.omitted, 0);
  assert.equal(parseReceipt(pageA.text).kind, "complete");

  // Also a snapshot seq outside `events` lookups where eventAt returns an event with seq <= afterSeq.
  const badEventAt = {
    snapshotEvents: () => [u(60, "needle SNAPSHOT 60")],
    eventAt: () => u(20, "needle STALE 20"),
    deriveEventMessage: (e) => ({ role: "user", content: e.data.content })
  };
  const pageB = searchSession(badEventAt, "needle", CFG, { afterSeq: 50, throughSeq: 100 });
  assert.deepEqual(pageB.hits.map((h) => h.seq), [60], "stale eventAt seq 20 never emitted inside (50, 100]");

  // Case B: non-conforming eventAt returning wrong seq for every lookup (out-of-order, duplicates, out-of-window).
  const snap = [1, 2, 3, 4].map((s) => u(s, `needle ${s}`));
  const badAccessor = {
    snapshotEvents: () => snap.slice(),
    eventAt: (s) => (s === 2 ? u(99, "needle 99") : u(3, "needle 3")),
    deriveEventMessage: (e) => ({ role: "user", content: e.data.content })
  };
  const collected = [];
  let after = 0;
  for (let hop = 0; hop < 20; hop += 1) {
    const page = searchSession(badAccessor, "needle", { ...CFG, maxSearchHits: 1 }, { afterSeq: after, throughSeq: 4 });
    for (const h of page.hits) {
      assert.ok(h.seq > after && h.seq <= 4, `every emitted seq ${h.seq} strictly inside (${after}, 4]`);
      assert.ok(page.throughSeq === 4);
      assert.ok(h.text.startsWith(`[seq ${h.seq}: `), "header seq matches hit.seq");
      assert.ok(h.text.includes(`needle ${h.seq}`), "emitted body matches the in-window snapshot event for h.seq");
    }
    collected.push(...page.hits.map((h) => h.seq));
    const rc = parseReceipt(page.text);
    if (rc.kind !== "next") break;
    assert.ok(rc.next > after, "cursor strictly advances even with hostile eventAt");
    after = rc.next;
  }
  assert.deepEqual(collected, [1, 2, 3, 4], "hostile eventAt never causes duplicates, seq jumps, or dropped window events");
});

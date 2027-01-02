/**
 * `search` `contextLines` optional surrounding-line context: byte-identical default
 * (omitted and 0), same-event merged context windows with grep-style `N- ` context
 * prefixes vs `N: ` match prefixes, `allOf` composition, line/budget caps, cursor
 * non-skip paging, long-line windowing and surrogate safety, schema and error codes.
 *
 * @module dsh-compaction-vcc/test/search-context-lines
 */
import assert from "node:assert/strict";
import test from "node:test";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { InvalidSearchContextLinesError, MAX_CONTEXT_LINES, searchSession } from "../src/search.js";
import { defineSearchTool, resolveConfig as resolveToolConfig } from "../src/tool.js";

const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 };

function u(seq, text) {
  return { seq, type: "user/message", data: { content: [{ type: "text", text }] } };
}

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
      if (event.type === "assistant/message") return event.data?.message ?? null;
      return null;
    }
  };
}

function assertNoLoneSurrogates(text) {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      assert.ok(i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff, `lone high surrogate at ${i}`);
      i += 1;
    } else {
      assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `lone low surrogate at ${i}`);
    }
  }
}

test("contextLines omitted and 0 are byte-identical to baseline across plain, allOf, paged, and paged+allOf calls", () => {
  const session = makeStubSession([
    u(1, "alpha one\nbeta two\ngamma three\ndelta four"),
    u(2, "alpha\nbeta\nVALUE=X1"),
    u(3, "alpha other\nbeta\nVALUE=X2"),
    u(4, "alpha\nbeta\nVALUE=X3"),
    u(5, "alpha\nbeta\nVALUE=X4")
  ]);
  const calls = [
    ["VALUE", {}],
    ["VALUE", { allOf: ["beta"] }],
    ["VALUE", { afterSeq: 0 }],
    ["VALUE", { afterSeq: 0, throughSeq: 4 }],
    ["VALUE", { afterSeq: 0, allOf: ["beta"], throughSeq: 4 }]
  ];
  for (const [pattern, baseOpts] of calls) {
    const base = searchSession(session, pattern, CFG, Object.keys(baseOpts).length ? baseOpts : undefined);
    const explicit0 = searchSession(session, pattern, CFG, { ...baseOpts, contextLines: 0 });
    assert.deepEqual(explicit0, base, `contextLines:0 must deep-equal baseline for ${JSON.stringify(baseOpts)}`);
    assert.equal(explicit0.text, base.text);
  }
});

test("contextLines includes surrounding same-event lines with N- prefixes and composes with allOf", () => {
  const body = [
    "record-1",
    "key: alpha-service",
    "scope: PRODUCTION",
    "rev: 4",
    "val: FINAL-CODE-777",
    "status: active"
  ].join("\n");
  const session = makeStubSession([u(7, body)]);
  const narrow = searchSession(session, "FINAL-CODE-777", CFG, { allOf: ["PRODUCTION"] });
  assert.ok(narrow.text.includes("  5: val: FINAL-CODE-777"));
  assert.ok(!narrow.text.includes("scope: PRODUCTION"), "without contextLines, neighbor allOf line stays hidden");

  const wide = searchSession(session, "FINAL-CODE-777", CFG, { allOf: ["PRODUCTION"], contextLines: 2 });
  assert.ok(wide.text.includes("  5: val: FINAL-CODE-777"), "match line keeps N: prefix");
  assert.ok(wide.text.includes("  4- rev: 4"), "previous context line uses N- prefix");
  assert.ok(wide.text.includes("  3- scope: PRODUCTION"), "context line reveals allOf term context");
  assert.ok(wide.text.includes("  6- status: active"), "next context line included");
  assert.ok(!wide.text.includes("  1- "), "context window of 2 must not reach line 1 from match at line 5");
});

test("overlapping context windows merge without duplicate lines and match lines never duplicate as context", () => {
  const session = makeStubSession([
    u(1, "l1 start\nNEEDLE one\nmiddle line\nNEEDLE two\nl5 end")
  ]);
  const res = searchSession(session, "NEEDLE", CFG, { contextLines: 3 });
  const blockLines = res.hits[0].text.split("\n").filter((l) => /^ {2}\d+[:-] /.test(l));
  const lineNos = blockLines.map((l) => Number(l.trim().match(/^\d+/)[0]));
  assert.deepEqual(lineNos, [...new Set(lineNos)].sort((a, b) => a - b), "each event line emitted once, ascending");
  assert.equal(blockLines.filter((l) => l.startsWith("  2: ")).length, 1, "match line 2 emitted once with match prefix");
  assert.equal(blockLines.filter((l) => l.includes("NEEDLE one") && l.startsWith("  2-")).length, 0, "matching line not emitted with context prefix");
});

test("contextLines never crosses event boundaries or exceeds event line count", () => {
  const session = makeStubSession([
    u(10, "ONLY_LINE match-xyz\nsecond line of event 10"),
    u(11, "NEXT_EVENT_SECRET_TOKEN never leak into event 10")
  ]);
  const res = searchSession(session, "match-xyz", CFG, { contextLines: 10 });
  assert.equal(res.hits.length, 1);
  assert.ok(!res.hits[0].text.includes("NEXT_EVENT_SECRET_TOKEN"), "context never includes later events");
  const blockLines = res.hits[0].text.split("\n").filter((l) => /^ {2}\d+[:-] /.test(l));
  assert.equal(blockLines.length, 2, "only the 2 real lines of event 10 appear");
  assert.ok(res.hits[0].text.includes("  2- second line of event 10"));
});

test("MAX_LINES_PER_HIT still bounds match lines and context display stays capped", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `row ${i + 1} NEEDLE payload ${i}`);
  const session = makeStubSession([u(1, lines.join("\n"))]);
  const res = searchSession(session, "NEEDLE", CFG, { contextLines: MAX_CONTEXT_LINES });
  const blockLines = res.hits[0].text.split("\n").filter((l) => /^ {2}\d+[:-] /.test(l));
  const matchLines = blockLines.filter((l) => /^ {2}\d+: /.test(l));
  assert.equal(matchLines.length, 10, "exactly MAX_LINES_PER_HIT match lines shown");
  assert.ok(res.hits[0].text.includes("(20 more matching lines in this event)"));
  assert.ok(blockLines.length <= 30, `context cannot inflate block past display cap (got ${blockLines.length})`);
  const contextOnlyLines = blockLines.filter((l) => /^ {2}\d+- /.test(l));
  for (const l of contextOnlyLines) assert.ok(!l.includes("NEEDLE"), `N- context line must never be a matching line: ${l}`);
});

test("paging with contextLines walks every matching event with zero skips or duplicates and stays within token budget", () => {
  const events = [];
  for (let i = 1; i <= 12; i += 1) {
    events.push(u(i * 2, `prelude line for ${i}\nTARGET_VALUE=${i} in a moderately long line with extra descriptive text for token weight\npostscript line ${i}`));
  }
  const session = makeStubSession(events);
  const full0 = searchSession(session, "TARGET_VALUE", { maxRecallTokens: 520, maxSearchHits: 50 }, { afterSeq: 0, allOf: ["prelude"], contextLines: 0 });
  const full1 = searchSession(session, "TARGET_VALUE", { maxRecallTokens: 520, maxSearchHits: 50 }, { afterSeq: 0, allOf: ["prelude"], contextLines: 2 });
  assert.equal(full1.totalMatches, full0.totalMatches, "contextLines must not change totalMatches");

  const budgetCfg = { maxRecallTokens: 520, maxSearchHits: 50 };
  const seenSeqs = [];
  let afterSeq = 0;
  let throughSeq;
  for (let page = 0; page < 20; page += 1) {
    const opts = { afterSeq, ...(throughSeq !== undefined ? { throughSeq } : {}), allOf: ["prelude"], contextLines: 2 };
    const res = searchSession(session, "TARGET_VALUE", budgetCfg, opts);
    if (throughSeq === undefined) throughSeq = res.throughSeq;
    assert.ok(res.tokens <= budgetCfg.maxRecallTokens, `page tokens ${res.tokens} must fit budget`);
    for (const h of res.hits) {
      assert.ok(h.seq > afterSeq, "hits strictly advance past afterSeq");
      seenSeqs.push(h.seq);
    }
    if (res.nextAfterSeq === undefined) break;
    afterSeq = res.nextAfterSeq;
  }
  assert.deepEqual(seenSeqs, events.map((e) => e.seq), "every matching event visited exactly once in ascending order across pages");
});

test("contextLines long context lines window safely without lone surrogates", () => {
  // Context windowLongLine(clean, 0, 0) cuts raw end at char 500; placing 😀 at UTF-16 499..500 forces avoidSplitEnd to 501.
  const longNeighbor = `${"a".repeat(499)}😀${"b".repeat(3000)}`;
  const session = makeStubSession([u(3, `${longNeighbor}\nMATCH_LINE needle here`)]);
  const res = searchSession(session, "needle", CFG, { contextLines: 1 });
  assertNoLoneSurrogates(res.text);
  const ctxLine = res.text.split("\n").find((l) => l.startsWith("  1- "));
  assert.ok(ctxLine?.endsWith("😀… [chars 0-501 of 3501]"), "context line carries windowed receipt and ends right after full surrogate pair");
  assert.ok(res.text.includes("MATCH_LINE needle here"), "short match line itself is not windowed");
  assert.ok(!res.text.includes("windowed around their first match"), "context-only windowing does not mislabel the match-windowed footer");
});

test("contextLines validates 0..MAX_CONTEXT_LINES integers in core and maps tool errors", async () => {
  const session = makeStubSession([u(1, "line a\nneedle line\nline b")]);
  for (const bad of [-1, 1.5, MAX_CONTEXT_LINES + 1, "2", Number.NaN, Number.POSITIVE_INFINITY, null]) {
    assert.throws(() => searchSession(session, "needle", CFG, { contextLines: bad }), InvalidSearchContextLinesError, `must reject ${String(bad)}`);
  }
  assert.throws(() => searchSession(session, "needle", CFG, { contextLines: -1 }), /invalid contextLines/);

  const explicitUndefined = searchSession(session, "needle", CFG, { contextLines: undefined });
  assert.deepEqual(explicitUndefined, searchSession(session, "needle", CFG, undefined), "contextLines:undefined must equal omitted");

  const tool = defineSearchTool(resolveToolConfig({}));
  assert.equal(tool.parameters.properties.contextLines.type, "integer");
  assert.deepEqual(tool.parameters.required, ["pattern"]);
  const exec = { agent: { session } };
  const ok = await tool.execute({ pattern: "needle", contextLines: 1 }, exec);
  assert.ok(ok.text.includes("  1- line a"));
  const omitted = await tool.execute({ pattern: "needle" }, exec);
  const zero = await tool.execute({ pattern: "needle", contextLines: 0 }, exec);
  assert.deepEqual(zero, omitted, "tool output at contextLines:0 deep-equals omitted");
  await assert.rejects(tool.execute({ pattern: "needle", contextLines: -1 }, exec), (e) => e instanceof HarnessError && e.code === "SEARCH_INVALID_CONTEXT_LINES");
  await assert.rejects(tool.execute({ pattern: "needle", contextLines: MAX_CONTEXT_LINES + 1 }, exec), (e) => e.code === "SEARCH_INVALID_CONTEXT_LINES");
  await assert.rejects(tool.execute({ pattern: "needle", contextLines: 1.5 }, exec), (e) => e.code === "INVALID_ARGS");
});

test("context lines ride along whole-block only when budget fits and N- never includes unshown matching lines", () => {
  const padLine = (tag) => `${tag} ` + "context padding words for token weight ".repeat(12);
  const body = [
    padLine("L1"),
    "needle-match-anchor",
    padLine("L3"),
    padLine("L4"),
    "needle second match in body",
    padLine("L6")
  ].join("\n");
  const session = makeStubSession([u(5, body)]);
  const budgetCfg = { maxRecallTokens: 120, maxSearchHits: 50 };

  const u0 = searchSession(session, "needle", budgetCfg, { contextLines: 0 });
  const u2 = searchSession(session, "needle", budgetCfg, { contextLines: 4 });
  assert.equal(u2.hits.length, u0.hits.length, "context lines must not reduce admitted hit count");
  assert.equal(u2.hits[0].text, u0.hits[0].text, "when context does not fit budget, match-only block emitted uncut");
  assert.equal(u2.truncated, u0.truncated);

  const p0 = searchSession(session, "needle", budgetCfg, { afterSeq: 0, contextLines: 0 });
  const p2 = searchSession(session, "needle", budgetCfg, { afterSeq: 0, contextLines: 4 });
  assert.equal(p2.hits.length, p0.hits.length);
  assert.equal(p2.hits[0].text, p0.hits[0].text, "paged block also prefers match-only over budget-cut context");
  assert.ok(p2.tokens <= budgetCfg.maxRecallTokens);

  const mixed = makeStubSession([u(8, "plain neighbor one\nMATCH line two\nplain neighbor three\nMATCH line four\nplain neighbor five\nMATCH extra six")]);
  const mRes = searchSession(mixed, "MATCH", CFG, { contextLines: 2 });
  const rows = mRes.hits[0].text.split("\n").filter((l) => /^ {2}\d+[:-] /.test(l));
  const ctxRows = rows.filter((l) => /^ {2}\d+- /.test(l));
  for (const r of ctxRows) {
    assert.ok(!r.includes("MATCH"), `N- row must not contain matching pattern text: ${r}`);
  }
  assert.ok(ctxRows.some((r) => r.includes("plain neighbor three")), "true non-matching neighbor shown");
});

test("context window trimming caps rendered rows at 30 while keeping all shown matches and ascending unique order", () => {
  const textLines = [];
  for (let i = 0; i < 320; i += 1) textLines.push(`filler plain row ${i}`);
  const targetLines = [];
  for (let m = 0; m < 14; m += 1) {
    const pos = 2 + m * 23;
    textLines[pos - 1] = `NEEDLE match number ${m} at line ${pos}`;
    targetLines.push(pos);
  }
  const session = makeStubSession([u(1, textLines.join("\n"))]);
  const res = searchSession(session, "NEEDLE", { maxRecallTokens: 32000, maxSearchHits: 50 }, { contextLines: 10 });
  const blockLines = res.hits[0].text.split("\n").slice(1).filter((l) => !l.includes("more matching lines in this event"));
  assert.equal(blockLines.length, 30, "exactly 30 rendered match+context rows after cap trim");
  assert.ok(res.hits[0].text.includes("...(4 more matching lines in this event)"), "cap footer still reflects total matches beyond 10");
  const lineNos = blockLines.map((l) => Number(l.match(/^ {2}(\d+)[-:] /)[1]));
  assert.deepEqual(lineNos, [...lineNos].sort((a, b) => a - b));
  assert.equal(new Set(lineNos).size, 30, "no duplicate lines after trim");
  for (let m = 0; m < 10; m += 1) {
    const ln = targetLines[m];
    assert.ok(blockLines.some((l) => l.startsWith(`  ${ln}: `) && l.includes(`match number ${m} at line`)), `shown match at line ${ln} survives trim`);
  }
});

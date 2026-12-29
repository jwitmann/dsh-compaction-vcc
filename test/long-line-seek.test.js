/**
 * Long-line search windows and `recall` query/offset seeking: ensures content
 * retained in the durable log on one huge line can actually be surfaced, and
 * that sequential `next offset` paging reconstructs exact source text.
 * @module dsh-compaction-vcc/test/long-line-seek
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { makeSession } from "./helpers/session.js";
import { defineRecallCommand, resolveConfig as resolveCommandConfig } from "../src/command.js";
import { projectMessageText, recallSession } from "../src/recall.js";
import { searchSession } from "../src/search.js";
import { defineRecallTool, defineSearchTool, resolveConfig as resolveToolConfig } from "../src/tool.js";
import { sessionEventAt } from "../src/session-compat.js";

const DEFAULT_CFG = { maxRecallTokens: 16000 };
const SEARCH_CFG = { maxRecallTokens: 16000, maxSearchHits: 50 };
const NEEDLE = "CANARY_CODE=ZX-901-ALPHA";
const FULL_FOOTER = "[use recall with a (seq N) pointer to restore any hit's full original content]";

function makeBlobSession(prefix = "a1b2".repeat(40000), needle = NEEDLE, suffix = "c3d4".repeat(40000)) {
  const session = makeSession("long-line-session", [
    { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }
  ]);
  const blob = prefix + needle + suffix;
  const event = session.append("user/message", createUserMessage({
    content: [{ type: "text", text: blob }],
    source: { kind: "user" }
  }), { surfaceOp: "append" });
  return { session, seq: event.seq, blob };
}

function projectFull(session, seq) {
  const event = sessionEventAt(session, seq);
  const message = session.deriveEventMessage(event);
  return { message, full: projectMessageText(message) };
}

function assertNoLoneSurrogates(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${index}`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`lone low surrogate at ${index}`);
    }
  }
}

/** Extract verbatim source body from one seek-mode entry given its known header and trailer. */
function extractSeekSlice(entryText, header) {
  assert.ok(entryText.startsWith(header), `missing expected header ${JSON.stringify(header)}`);
  const trailerIndex = entryText.lastIndexOf("\n[window:");
  assert.ok(trailerIndex >= header.length, `missing [window:] trailer in ${JSON.stringify(entryText)}`);
  return entryText.slice(header.length, trailerIndex);
}

function mulberry32(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("searchSession windows deep literal, regex, and end-anchored matches on one 320KB line", () => {
  const { session } = makeBlobSession();
  for (const pattern of [NEEDLE, "ZX-901"]) {
    const found = searchSession(session, pattern, SEARCH_CFG);
    assert.equal(found.totalMatches, 1);
    const hit = found.hits[0].text;
    assert.ok(hit.includes(NEEDLE), `needle missing for pattern ${pattern}`);
    assert.ok(hit.length < 1500, `expected compact window, got ${hit.length} chars`);
    assert.match(hit, /\[chars (\d+)-(\d+) of (\d+)\]/u);
    const [, start, end, total] = /\[chars (\d+)-(\d+) of (\d+)\]/u.exec(hit);
    assert.equal(Number(total), 320024);
    assert.ok(Number(start) <= 160000 && Number(end) >= 160000 + NEEDLE.length);
    assertNoLoneSurrogates(hit);
  }

  // Wide/greedy regexes whose match spans far exceed the window anchor near match
  // end so the specific suffix literal still appears in the window.
  const greedy = searchSession(session, "^a1b2.*CANARY_CODE=ZX-901-ALPHA", SEARCH_CFG);
  assert.equal(greedy.totalMatches, 1);
  assert.ok(greedy.hits[0].text.length < 1500);
  assert.ok(greedy.hits[0].text.includes(NEEDLE), `wide greedy match tail must show needle: ${greedy.hits[0].text}`);

  const wideBlob = `${"a".repeat(160000)}NEEDLE_XYZ${"b".repeat(160000)}`;
  const wideSession = makeBlobSession("", wideBlob, "");
  const boundedWide = searchSession(wideSession.session, "a+NEEDLE_XYZ", SEARCH_CFG);
  assert.ok(boundedWide.hits[0].text.includes("NEEDLE_XYZ"), `a+NEEDLE_XYZ window lost needle: ${boundedWide.hits[0].text}`);

  // End-anchored regex (no trailing chars after needle): must still locate and show the match.
  const anchored = makeBlobSession("x7".repeat(60000), "TAIL_CODE=Q9-77-OMEGA", "");
  const tailSearch = searchSession(anchored.session, "TAIL_CODE=Q9-77-OMEGA$", SEARCH_CFG);
  assert.equal(tailSearch.totalMatches, 1);
  assert.ok(tailSearch.hits[0].text.includes("TAIL_CODE=Q9-77-OMEGA"), "end-anchored match window lost its match");
  assert.ok(tailSearch.hits[0].text.length < 1500);
});

test("searchSession footer promises full restore only when nothing was windowed or cut", () => {
  const shortSession = makeSession("short-lines", [
    { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } },
    { type: "user/message", seq: 1, time: 2, data: createUserMessage({ content: [{ type: "text", text: "short alpha line" }], source: { kind: "user" } }), surfaceOp: "append" }
  ]);
  const clean = searchSession(shortSession, "alpha", SEARCH_CFG);
  assert.equal(clean.truncated, false);
  assert.ok(clean.text.endsWith(FULL_FOOTER), "uncut short-line search must keep legacy footer");

  const { session } = makeBlobSession();
  const windowed = searchSession(session, NEEDLE, SEARCH_CFG);
  assert.ok(!windowed.text.includes("restore any hit's full original content"), "windowed footer must not promise full restore");
  assert.match(windowed.text, /query/);
  assert.match(windowed.text, /offset/);

  const cut = searchSession(shortSession, "e|alpha", { maxRecallTokens: 4, maxSearchHits: 50 });
  assert.equal(cut.truncated, true);
  assert.match(cut.text, /search budget exhausted/);
  assert.ok(!cut.text.includes("restore any hit's full original content"), "budget-cut footer must not promise full restore");
});

test("searchSession window boundaries never split surrogate pairs", () => {
  const prefix = "a".repeat(798) + "🧠".repeat(30);
  const { session } = makeBlobSession(prefix, NEEDLE, "🧠".repeat(40) + "z".repeat(5000));
  const found = searchSession(session, NEEDLE, SEARCH_CFG);
  assert.equal(found.totalMatches, 1);
  assert.ok(found.hits[0].text.includes(NEEDLE));
  assertNoLoneSurrogates(found.hits[0].text);
});

test("recallSession default calls remain byte-identical and never add [window:] receipts", () => {
  const { session, seq } = makeBlobSession();
  const selections = [{ start: seq, end: seq }];
  const plain = recallSession(session, selections, DEFAULT_CFG);
  const explicitEmpty = recallSession(session, selections, DEFAULT_CFG, {});
  assert.deepEqual(explicitEmpty, plain);
  assert.deepEqual(plain.text.split("\n")[0], `[seq ${seq}: user]`);
  assert.ok(!plain.text.includes("[window:"));
  assert.equal(plain.truncated, true);
});

test("recall query seeks literal regex metacharacters case-insensitively and emits exact char slices", () => {
  const text = `DECOY:aXbYcZ${"q".repeat(3000)}REAL:a.b+c?${"tail-".repeat(200)}`;
  const { session, seq } = makeBlobSession("", text, "");
  const full = projectFull(session, seq).full;
  const matchIndex = full.indexOf("REAL:a.b+c?") + "REAL:".length;
  const res = recallSession(session, [{ start: seq, end: seq }], { maxRecallTokens: 500 }, { query: "A.B+C?" });
  assert.equal(res.recalled, 1);
  assert.match(res.text, /\[window: seq \d+ chars (\d+)-(\d+) of (\d+)[^\]]*\]/u);
  const trailerMatch = /\[window: seq (\d+) chars (\d+)-(\d+) of (\d+)[^\]]*next offset=(\d+)\]/u.exec(res.text);
  assert.ok(trailerMatch, `missing window receipt in ${res.text}`);
  const start = Number(trailerMatch[2]);
  const end = Number(trailerMatch[3]);
  assert.equal(Number(trailerMatch[4]), full.length);
  assert.equal(Number(trailerMatch[5]), end, "next offset equals window exclusive end");
  assert.ok(start <= matchIndex && end >= matchIndex + 6, "window must cover literal match");
  assert.ok(start < matchIndex, "literal match is NOT at head — seek really moved into message");
  const slice = extractSeekSlice(res.entries[0].text, `[seq ${seq}: user]\n`);
  assert.equal(slice, full.slice(start, end), "emitted slice equals exact full.slice(start, end) with no rstrip loss");
  assert.ok(res.tokens <= 500, `tokens ${res.tokens} must respect budget including trailer`);
});

test("recall sequential next-offset paging reconstructs exact source across whitespace runs and surrogates", () => {
  const random = mulberry32(20261229);
  const pieces = ["alpha ", "beta\n", "🧠🚀✨", "   ", "   \n\t", "x".repeat(90), `"q"`, "\\n", "end-piece"];
  for (let trial = 0; trial < 8; trial += 1) {
    let body = "";
    for (let part = 0; part < 60; part += 1) {
      body += pieces[Math.floor(random() * pieces.length)];
      if (part % 7 === 3) body += " ".repeat(120 + Math.floor(random() * 220));
    }
    body += "FINAL_TOKEN_" + trial;
    const { session, seq } = makeBlobSession("", body, "");
    const full = projectFull(session, seq).full;
    const budget = 250 + trial * 35;

    let offset = 0;
    let rebuilt = "";
    let pages = 0;
    for (;;) {
      pages += 1;
      assert.ok(pages < 400, "paging did not converge");
      const res = recallSession(session, [{ start: seq, end: seq }], { maxRecallTokens: budget }, { offset });
      assert.ok(res.tokens <= budget, `page ${pages} tokens ${res.tokens} exceeded budget ${budget}`);
      const entry = res.entries.find((item) => item.seq === seq);
      assert.ok(entry, `page ${pages} missing entry for seq ${seq}: ${res.text}`);
      const wm = /\[window: seq (\d+)(?: chars (\d+)-(\d+) of (\d+))?[^\]]*?next offset=(\d+)\]/u.exec(entry.text);
      assert.ok(wm, `entry lacks parseable [window: ... next offset=] receipt: ${entry.text}`);
      const nextOffset = Number(wm[wm.length - 1]);
      if (wm[2] !== undefined) {
        const start = Number(wm[2]);
        const end = Number(wm[3]);
        assert.equal(Number(wm[4]), full.length);
        assert.ok(start >= offset && end > start && end <= full.length);
        assert.equal(extractSeekSlice(entry.text, `[seq ${seq}: user]\n`), full.slice(start, end));
        if (offset < full.length && start > offset) rebuilt += full.slice(offset, start);
        rebuilt += full.slice(start, end);
      }
      assert.ok(nextOffset >= offset, "next offset must never move backwards");
      offset = nextOffset;
      if (offset >= full.length) break;
    }
    assert.equal(rebuilt, full, `trial ${trial} concatenated pages must equal exact source`);
  }
});

test("recall handles query miss, offset past end, and whitespace-boundary budget pressure without fake ranges", () => {
  const { session, seq } = makeBlobSession("", " ".repeat(3000) + "AFTER_SPACES", "");
  const full = projectFull(session, seq).full;

  const miss = recallSession(session, [{ start: seq, end: seq }], { maxRecallTokens: 400 }, { query: "NO_SUCH_TOKEN" });
  assert.match(miss.text, /query not found/iu);
  assert.ok(!/chars \d+-\d+/u.test(miss.text), "query miss must not claim a source char range");
  assert.match(miss.text, /next offset=\d+/u);

  const past = recallSession(session, [{ start: seq, end: seq }], { maxRecallTokens: 400 }, { offset: full.length + 100 });
  assert.match(past.text, /next offset=\d+/u);
  assert.ok(!/chars \d+-\d+/u.test(past.text), "past-end recall must not claim a non-empty source range");

  // Small budgets force cuts near long pure-whitespace runs (handoff trap #2):
  // emitted range windows must strictly advance next offset, otherwise budget-stop cleanly.
  for (const smallBudget of [25, 60, 120]) {
    let offset = 0;
    let steps = 0;
    while (offset < full.length) {
      steps += 1;
      assert.ok(steps < 500, `small budget ${smallBudget} failed to advance`);
      const res = recallSession(session, [{ start: seq, end: seq }], { maxRecallTokens: smallBudget }, { offset });
      const entry = res.entries.find((item) => item.seq === seq && item.text.includes("[window: seq"));
      if (entry === undefined) {
        assert.equal(res.truncated, true, "budget stop without entry must report truncated");
        break;
      }
      const wm = /next offset=(\d+)\]/u.exec(entry.text);
      assert.ok(wm, "every seek range entry must carry a next offset");
      const nextOffset = Number(wm[1]);
      assert.ok(nextOffset > offset, `emitted window must strictly advance next offset (${nextOffset} > ${offset})`);
      if (nextOffset < full.length) assert.equal(res.truncated, true, "partial message window must report truncated");
      offset = nextOffset;
    }
  }
});

test("recall manual mid-surrogate offset snaps to pair start and emits no lone surrogates", () => {
  const { session, seq } = makeBlobSession("", `a🧠bc${"tail-".repeat(50)}`, "");
  const full = projectFull(session, seq).full;
  const res = recallSession(session, [{ start: seq, end: seq }], { maxRecallTokens: 200 }, { offset: 2 });
  assertNoLoneSurrogates(res.text);
  const entry = res.entries[0];
  const wm = /chars (\d+)-(\d+) of (\d+).*next offset=(\d+)\]/u.exec(entry.text);
  assert.ok(wm);
  assert.equal(Number(wm[1]), 1, "start snaps back to emoji pair start at index 1");
  assert.equal(extractSeekSlice(entry.text, `[seq ${seq}: user]\n`), full.slice(Number(wm[1]), Number(wm[2])));
});

test("recall tool schema and handler accept optional query/offset and reject invalid bounds", async () => {
  const { session, seq } = makeBlobSession();
  const tool = defineRecallTool(resolveToolConfig({}));
  assert.deepEqual(tool.parameters.required, ["type", "id"]);
  assert.equal(tool.parameters.properties.query.type, "string");
  assert.equal(tool.parameters.properties.offset.type, "integer");

  const exec = { agent: { session } };
  const found = await tool.execute({ type: "seq", id: String(seq), query: NEEDLE }, exec);
  assert.deepEqual(Object.keys(found).sort(), ["missing", "recalled", "skipped", "text", "tokens", "truncated"]);
  assert.ok(found.text.includes(NEEDLE));
  assert.match(found.text, /\[window:/u);
  assert.deepEqual(tool.output.render({}, found), [{ type: "text", text: found.text }]);

  const offsetFound = await tool.execute({ type: "seq", id: String(seq), offset: 159950 }, exec);
  assert.ok(offsetFound.text.includes(NEEDLE));

  // Default call is untouched and presenter unchanged.
  const plain = await tool.execute({ type: "seq", id: String(seq) }, exec);
  assert.equal(plain.text, recallSession(session, [{ start: seq, end: seq }], resolveToolConfig({})).text);
  assert.equal(tool.presentCall({ type: "seq", id: String(seq) }).rawInput, `seq ${seq}`);

  for (const bad of [
    { type: "seq", id: String(seq), query: "" },
    { type: "seq", id: String(seq), query: "x".repeat(501) },
    { type: "seq", id: String(seq), offset: -1 },
    { type: "seq", id: String(seq), offset: 2 ** 54 }
  ]) {
    await assert.rejects(() => tool.execute(bad, exec), (error) => error.code === "RECALL_INVALID_SELECTION");
  }
  assert.match(tool.description, /query/);
  assert.match(tool.description, /offset/);
});

test("search tool windows long lines and documents seek follow-up", async () => {
  const { session } = makeBlobSession();
  const tool = defineSearchTool(resolveToolConfig({}));
  const value = await tool.execute({ pattern: NEEDLE }, { agent: { session } });
  const rendered = tool.output.render({ pattern: NEEDLE }, value)[0].text;
  assert.ok(rendered.includes(NEEDLE));
  assert.ok(!rendered.includes("restore any hit's full original content"));
  assert.match(tool.description, /query/);
});

test("/recall slash command appends compact windows containing the needle, not 16KB filler", async () => {
  const { session } = makeBlobSession();
  const command = defineRecallCommand(resolveCommandConfig({}));
  const agent = { session, runMaintenance: (task) => task(new AbortController().signal) };
  const result = await command.handler({ rawInput: NEEDLE, agent, signal: new AbortController().signal }, {});
  assert.equal(result.kind, "success", JSON.stringify(result));
  const appended = session.snapshotEvents().filter((event) => event.type === "user/message" && event.data?.source?.plugin === "recall").at(-1);
  assert.ok(appended, "command appended a recall user message");
  const text = appended.data.content.map((block) => block.text ?? "").join("");
  assert.ok(text.includes(NEEDLE), "appended /recall message contains the canary needle");
  assert.ok(text.length < 5000, `appended /recall message should be compact windows, got ${text.length} chars`);
});

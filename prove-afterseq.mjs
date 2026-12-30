#!/usr/bin/env node
/**
 * Portable offline proof for fixed-window `afterSeq`/`throughSeq` search paging.
 * Zero model calls, zero network writes, read-only session-log decompression,
 * aggregate-only reporting (never prints paths, session IDs, cwd, or text).
 *
 * Usage (from repo root):
 *   node prove-afterseq.mjs [--repo .] [--sessions-dir ~/.dsh/sessions] [--dsh-scope <dir>] [--sample 250] [--runs 1|2] [--out out.json]
 *
 * PASS requires zero invariant failures and minimum case coverage; on small/absent local
 * corpora, deterministic synthetic overflow/stress cases supplement coverage so PASS
 * never depends on local corpus size. Synthetic supplement counts are reported separately.
 *
 * `--dsh-scope` is a node_modules/@deepseek-ai directory containing the host's
 * `dsh-session`, `dsh-session-data`, and `dsh-session-store` packages matching
 * the session log format. Auto-discovered from global dsh install if omitted.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";

function argVal(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const repoDir = path.resolve(argVal("--repo", process.cwd()));
const sessionsDir = path.resolve(argVal("--sessions-dir", path.join(os.homedir(), ".dsh/sessions")));
const SAMPLE_PATHS = Number(argVal("--sample", "250"));
const outPath = argVal("--out", "");
const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 };
// Neutral code/log terms (none come from this plugin's RECALL_GUIDE).
const PATTERNS = ["error", "function", "const", "export", "TODO|FIXME", "import"];

async function loadDsModules() {
  const candidates = [];
  if (argVal("--dsh-scope", "")) candidates.push(argVal("--dsh-scope", ""));
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    candidates.push(path.join(npmRoot, "@deepseek-ai/dsh/node_modules/@deepseek-ai"));
    candidates.push(path.join(npmRoot, "@deepseek-ai"));
  } catch { /* ignore */ }
  for (const scope of candidates) {
    const entry = (pkg) => path.join(scope, pkg, "package.json");
    if (existsSync(entry("dsh-session")) && existsSync(entry("dsh-session-data")) && existsSync(entry("dsh-session-store"))) {
      const load = async (pkg) => {
        const pkgDir = path.dirname(entry(pkg));
        const pj = JSON.parse(readFileSync(entry(pkg), "utf8"));
        const mainRel = typeof pj.exports?.["."] === "string" ? pj.exports["."] : (pj.exports?.["."]?.default ?? pj.main ?? "lib/index.js");
        return import(pathToFileURL(path.join(pkgDir, mainRel)).href);
      };
      return {
        version: JSON.parse(readFileSync(entry("dsh-session"), "utf8")).version,
        ds: await load("dsh-session"),
        dsd: await load("dsh-session-data"),
        dss: await load("dsh-session-store")
      };
    }
  }
  throw new Error("could not locate host dsh-session/dsh-session-data/dsh-session-store; pass --dsh-scope <node_modules/@deepseek-ai>");
}

const { searchSession, compileSearchPattern } = await import(pathToFileURL(path.join(repoDir, "src/search.js")).href);
const { projectMessageText, recallSession, resolveRecallReference } = await import(pathToFileURL(path.join(repoDir, "src/recall.js")).href);
const { estimateEntryTokens } = await import(pathToFileURL(path.join(repoDir, "src/compiler.js")).href);
const host = await loadDsModules();
const repoRequire = createRequire(path.join(repoDir, "package.json"));
const llm = repoRequire("@deepseek-ai/dsh-llm");

const t0 = performance.now();
function listLogs(root) {
  const out = [];
  if (!existsSync(root)) return out;
  for (const d of readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith(".")) continue;
    for (const s of readdirSync(path.join(root, d.name), { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const p = path.join(root, d.name, s.name, "session.v4.jsonl.zstd");
      if (existsSync(p)) out.push(p);
    }
  }
  return out;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function loadSessions() {
  const all = listLogs(sessionsDir);
  const ranked = all.map((f) => ({ f, h: createHash("sha256").update(f).digest("hex") }))
    .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0))
    .slice(0, SAMPLE_PATHS);
  const failReasons = {};
  const restored = [];
  const persistedCounts = [];
  for (const { f } of ranked) {
    try {
      const raw = zstdDecompressSync(readFileSync(f), { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8");
      const rows = raw.split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l));
      const headerRow = rows[0]?.type === "session" ? rows[0] : undefined;
      if (!headerRow) throw new Error("missing session header row");
      const evs = rows.filter((r) => r !== null && typeof r === "object" && typeof r.seq === "number");
      const log = host.ds.checkSessionLog(headerRow.id, headerRow, evs, undefined, "restore");
      const data = new host.dsd.ArraySessionData(log, {
        getState: () => undefined,
        getStates: () => ({ states: new Map(), asOfSeq: log.events.length })
      });
      const sess = host.dss.Session.fromData(data, { mode: "restore" });
      restored.push(sess);
      persistedCounts.push(evs.length);
    } catch (e) {
      const key = String(e?.message ?? e).replace(/\d+/g, "N").slice(0, 90);
      failReasons[key] = (failReasons[key] ?? 0) + 1;
    }
  }
  persistedCounts.sort((a, b) => a - b);
  return {
    info: {
      hostDshSessionVersion: host.version,
      discoveredLogs: all.length,
      sampledPaths: ranked.length,
      restoreOk: restored.length,
      restoreFailed: ranked.length - restored.length,
      restoreFailureReasonsNormalized: failReasons,
      persistedEventCountQuantiles: { min: persistedCounts[0] ?? 0, p25: percentile(persistedCounts, 25), p50: percentile(persistedCounts, 50), p75: percentile(persistedCounts, 75), max: persistedCounts.at(-1) ?? 0 }
    },
    sessions: restored
  };
}

// Precompute projected lines once per session for fast independent ground-truth checks.
function prepareSession(sess) {
  const snap = sess.snapshotEvents();
  const bySeq = new Map();
  for (const e of snap) {
    if (e === null || e === undefined || !Number.isSafeInteger(e.seq)) continue;
    if (bySeq.has(e.seq)) continue;
    const msg = sess.deriveEventMessage(e);
    const body = msg !== null ? projectMessageText(msg) : `[${e.type}]\n${JSON.stringify(e.data ?? null)}`;
    bySeq.set(e.seq, body.split("\n"));
  }
  return { sess, bySeq };
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6D2B79F5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSyntheticOverflowCtx(seed) {
  const rand = mulberry32(seed);
  const events = [{ seq: 0, type: "turn/start", data: { turn: 1 } }];
  let matches = 0;
  for (let i = 0; i < 400 && matches < 140; i += 1) {
    const seq = events.length * 3 + 5; // sparse regular stride with non-matches interleaved below
    if (i % 4 === 3) {
      events.push({ seq, type: "tool/result", data: { content: [{ type: "text", text: `PADROW ${i} ${"neutral text segment ".repeat(10)}` }] } });
    } else {
      matches += 1;
      const line1 = `SCAN_BATCH_X token=${Math.floor(rand() * 0xffffffff).toString(16).padStart(8, "0")}`;
      events.push({ seq, type: "tool/result", data: { content: [{ type: "text", text: `${line1}\n${"segment words neutral content ".repeat(15 + Math.floor(rand() * 40))}` }] } });
    }
  }
  const stubEvents = events.map((e, idx) => ({ ...e, seq: idx * 2 + 1 }));
  const stub = {
    snapshotEvents: () => stubEvents,
    eventAt: (s) => stubEvents.find((e) => e.seq === s),
    deriveEventMessage: (e) => (e.type === "tool/result" ? { role: "tool", content: e.data.content } : null)
  };
  return prepareSession(stub);
}

function gtSorted(ctx, pattern) {
  if (!ctx.gtCache) ctx.gtCache = new Map();
  if (ctx.gtCache.has(pattern)) return ctx.gtCache.get(pattern);
  const re = compileSearchPattern(pattern);
  const arr = [];
  for (const [seq, lines] of ctx.bySeq) {
    if (seq < 1) continue;
    if (lines.some((l) => re.test(l))) arr.push(seq);
  }
  arr.sort((a, b) => a - b);
  ctx.gtCache.set(pattern, arr);
  return arr;
}

function gtAbove(ctx, pattern, after, through) {
  return gtSorted(ctx, pattern).filter((seq) => seq > after && seq <= through);
}

function parseLastReceipt(text) {
  const last = text.split("\n\n").at(-1);
  const m1 = /^\[search page: (\d+) listed, (\d+) remaining in seq range \((\d+), (\d+)\]; next afterSeq=(\d+)\]$/.exec(last);
  if (m1) return { kind: "next", listed: Number(m1[1]), remaining: Number(m1[2]), after: Number(m1[3]), through: Number(m1[4]), next: Number(m1[5]) };
  const m2 = /^\[search page complete: 0 remaining in seq range \((\d+), (\d+)\]; no next afterSeq\]$/.exec(last);
  if (m2) return { kind: "complete", after: Number(m2[1]), through: Number(m2[2]) };
  const m3 = /^\[search page incomplete: (\d+) remaining in seq range \((\d+), (\d+)\]; no next afterSeq\]$/.exec(last);
  if (m3) return { kind: "incomplete", remaining: Number(m3[1]), after: Number(m3[2]), through: Number(m3[3]) };
  throw new Error("unrecognized final receipt");
}

function checkPageIndependent(ctx, page, after, through) {
  assert.equal(page.throughSeq, through);
  const gt = gtAbove(ctx, page.pattern, after, through);
  assert.equal(page.totalMatches, gt.length, "page totalMatches equals independent ground truth");
  assert.equal(page.omitted, gt.length - page.hits.length, "page omitted equals exact unlisted ground-truth count");
  assert.ok(page.tokens <= CFG.maxRecallTokens, `page tokens ${page.tokens} <= ${CFG.maxRecallTokens}`);
  const header = `[search "${page.pattern}": ${page.totalMatches} matching event(s) in seq range (${after}, ${through}]]`;
  assert.ok(page.text.startsWith(header + "\n\n"));
  let pos = header.length + 2;
  for (let i = 0; i < page.hits.length; i += 1) {
    const hit = page.hits[i];
    assert.ok(hit.seq > after && hit.seq <= through && hit.seq >= 1);
    assert.ok(hit.text.startsWith(`[seq ${hit.seq}: ${hit.kind}]`), "block starts with full header");
    if (i > 0) assert.ok(hit.seq > page.hits[i - 1].seq, "strictly ascending seqs on page");
    assert.ok(page.text.startsWith(hit.text, pos), "verbatim hit block at exact position");
    pos += hit.text.length + 2;
  }
  const rc = parseLastReceipt(page.text);
  assert.equal(rc.after, after);
  assert.equal(rc.through, through);
  return { gt, rc };
}

function walkStatic(ctx, pattern, startAfter) {
  let after = startAfter;
  let through;
  const seqs = [];
  let firstListed = 0;
  let searchMs = 0;
  const tStart = performance.now();
  let pages = 0;
  for (; pages < 100000; pages += 1) {
    const tCall = performance.now();
    const page = searchSession(ctx.sess, pattern, CFG, { afterSeq: after, ...(through !== undefined ? { throughSeq: through } : {}) });
    searchMs += performance.now() - tCall;
    if (through === undefined) through = page.throughSeq;
    const { rc } = checkPageIndependent(ctx, page, after, through);
    if (pages === 0) firstListed = page.hits.length;
    seqs.push(...page.hits.map((h) => h.seq));
    if (rc.kind === "next") {
      after = rc.next;
    } else {
      assert.equal(rc.kind, "complete", "default-config walk must finish complete (never incomplete)");
      assert.equal(page.omitted, 0);
      break;
    }
    if (pages >= 99999) throw new Error("static walk failed to terminate");
  }
  return { seqs, through, firstListed, pages: pages + 1, ms: performance.now() - tStart, searchMs };
}

/** Non-tautological early-stopping rank walk: stops as soon as rank r is listed, without using ground truth. */
function seekRank(ctx, pattern, through, rank) {
  let after = 0;
  const listed = [];
  let pages = 0;
  while (pages < 100000 && listed.length < rank) {
    pages += 1;
    const page = searchSession(ctx.sess, pattern, CFG, { afterSeq: after, throughSeq: through });
    const { rc } = checkPageIndependent(ctx, page, after, through);
    listed.push(...page.hits.map((h) => h.seq));
    if (rc.kind !== "next") break;
    after = rc.next;
  }
  return { seq: listed[rank - 1], pages, listedCount: listed.length };
}

function runStaticProof(prepared, syntheticOverflowCtxs) {
  const failures = [];
  const perPattern = [];
  const overflowCases = [];
  for (const pattern of PATTERNS) {
    let withMatches = 0;
    let overflow = 0;
    let budgetDrivenOverflow = 0;
    const totalsOverflow = [];
    for (const ctx of prepared) {
      const totalPos = gtAbove(ctx, pattern, 0, Number.MAX_SAFE_INTEGER).length;
      if (totalPos > 0) withMatches += 1;
      const first = searchSession(ctx.sess, pattern, CFG);
      if (first.omitted > 0) {
        overflow += 1;
        totalsOverflow.push(first.totalMatches);
        if (first.hits.length < CFG.maxSearchHits) budgetDrivenOverflow += 1;
        overflowCases.push({ ctx, pattern, first });
      }
    }
    totalsOverflow.sort((a, b) => a - b);
    perPattern.push({
      pattern,
      sessionsRestored: prepared.length,
      sessionsWithMatches: withMatches,
      unpagedOverflowSessions: overflow,
      unpagedOverflowPct: Math.round((overflow / prepared.length) * 1000) / 10,
      budgetBoundOverflowCasesAmongAll: budgetDrivenOverflow,
      overflowMedianTotalMatches: percentile(totalsOverflow, 50),
      overflowMaxTotalMatches: totalsOverflow.at(-1) ?? 0
    });
  }

  // Walk EVERY overflowing (session, pattern) pair across ALL restored sessions.
  let walkAPass = 0, walkBPass = 0, totalPagesA = 0, totalListingsA = 0;
  let rankTargetsChecked = 0, rankTargetsExactAndRecalled = 0, ranksBeyondPage1ProvenMultiPage = 0, ranksBeyondPage1Count = 0;
  const walkMs = [];
  const searchMsList = [];
  let rankCaseIndex = 0;
  const realOverflowPairs = overflowCases.length;
  const syntheticSupplementCases = Math.max(0, 8 - realOverflowPairs);
  const workCases = [...overflowCases];
  for (let i = 0; i < syntheticSupplementCases; i += 1) {
    const ctx = syntheticOverflowCtxs[i % syntheticOverflowCtxs.length];
    const first = searchSession(ctx.sess, "SCAN_BATCH_X", CFG);
    workCases.push({ ctx, pattern: "SCAN_BATCH_X", first });
  }
  for (const c of workCases) {
    rankCaseIndex += 1;
    try {
      // Walk A from afterSeq:0 to watermark end; ground truth fixed for that watermark.
      const a = walkStatic(c.ctx, c.pattern, 0);
      walkMs.push(a.ms);
      searchMsList.push(a.searchMs);
      totalPagesA += a.pages;
      totalListingsA += a.seqs.length;
      const expectedA = gtAbove(c.ctx, c.pattern, 0, a.through);
      assert.deepEqual(a.seqs, expectedA, "Walk A exact ordered ground-truth seq array");
      walkAPass += 1;

      // Walk B: model reads last seq from unpaged page-1 hits (unpaged text unchanged), then paged window above it.
      const firstLast = c.first.hits.at(-1).seq;
      const bTail = walkStatic(c.ctx, c.pattern, firstLast);
      assert.equal(bTail.through, a.through, "same session max seq gives same watermark");
      assert.deepEqual(bTail.seqs, gtAbove(c.ctx, c.pattern, firstLast, bTail.through), "Walk B tail exact ground truth above unpaged last seq");
      walkBPass += 1;

      // Non-tautological ordinal-rank seeks on early-stopping walks.
      const n = expectedA.length;
      const page1Listed = a.firstListed;
      assert.ok(n > page1Listed, "overflow case must have more positive-seq matches than paged page-1 capacity");
      // One deterministic varied non-page-1 rank per case (cycled across cases) to keep script fast while
      // genuinely requiring >1 cursor pages. Early-stopping walk never reads ground-truth seqs.
      const r = Math.min(n, Math.max(51, 51 + (rankCaseIndex % 97)));
      const rr = r <= page1Listed ? page1Listed + 1 : r;
      const s = seekRank(c.ctx, c.pattern, a.through, rr);
      assert.ok(rr <= n);
      assert.equal(s.seq, expectedA[rr - 1], `rank ${rr} exact seq from early-stopping walk`);
      const { selections, errors } = resolveRecallReference(c.ctx.sess, "seq", String(s.seq));
      assert.deepEqual(errors, []);
      const rec = recallSession(c.ctx.sess, selections, { maxRecallTokens: CFG.maxRecallTokens });
      assert.equal(rec.missing, 0, "recall restores ranked seq with missing=0");
      rankTargetsChecked += 1;
      rankTargetsExactAndRecalled += 1;
      ranksBeyondPage1Count += 1;
      assert.ok(s.pages > 1 && rr > page1Listed, `rank ${rr} above page-1 count ${page1Listed} required multiple pages (${s.pages})`);
      ranksBeyondPage1ProvenMultiPage += 1;
    } catch (e) {
      failures.push(`pattern=${c.pattern} case idx: ${String(e.message).slice(0, 180)}`);
    }
  }
  walkMs.sort((a, b) => a - b);
  searchMsList.sort((a, b) => a - b);
  const r1 = (x) => Math.round(x * 10) / 10;
  return {
    failures,
    summary: {
      realOverflowPairsAcrossAllRestored: realOverflowPairs,
      syntheticSupplementStaticCases: syntheticSupplementCases,
      overflowPairsAcrossAllRestored: realOverflowPairs,
      distinctSessionsWithOverflow: new Set(overflowCases.map((c) => c.ctx.sess)).size,
      walkATotal: workCases.length,
      walkAPass,
      walkBTotal: workCases.length,
      walkBPass,
      walkATotalPages: totalPagesA,
      walkATotalListedPositions: totalListingsA,
      rankTargetsChecked,
      rankTargetsExactAndRecalled,
      ranksBeyondPage1Count,
      ranksBeyondPage1ProvenMultiPage
    },
    walkTimingsMsIncludingOracleChecks: { mean: r1(walkMs.reduce((a, b) => a + b, 0) / Math.max(1, walkMs.length)), p50: r1(percentile(walkMs, 50)), p95: r1(percentile(walkMs, 95)), max: r1(walkMs.at(-1) ?? 0) },
    searchOnlyTimingsMsWalkA: { mean: r1(searchMsList.reduce((a, b) => a + b, 0) / Math.max(1, searchMsList.length)), p50: r1(percentile(searchMsList, 50)), p95: r1(percentile(searchMsList, 95)), max: r1(searchMsList.at(-1) ?? 0) },
    perPattern
  };
}


/** Live real-Session continuous self-matching append stress on real restored sessions. */
function makeHostSessionFromTexts(texts, idLabel) {
  const seed = [{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }];
  texts.forEach((text, i) => {
    seed.push({ type: "user/message", seq: i + 1, time: i + 2, data: llm.createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }), surfaceOp: "append" });
  });
  const log = host.ds.checkSessionLog(idLabel, undefined, seed, undefined, "snapshot");
  const data = new host.dsd.ArraySessionData(log, { getState: () => undefined, getStates: () => ({ states: new Map(), asOfSeq: log.events.length }) });
  return host.dss.Session.fromData(data, { mode: "restore" });
}

function runLiveAppendStress(prepared) {
  // Deterministic selection: first 8 restored sessions with >= 100 positive-seq "error" matches (or all with >= 50).
  const realCtxs = prepared.filter((ctx) => gtAbove(ctx, "error", 0, Number.MAX_SAFE_INTEGER).length >= 100).slice(0, 8);
  const candidateTextSets = realCtxs.map((ctx) => {
    const out = [];
    for (const [seq, lines] of ctx.bySeq) if (seq >= 1 && lines.some((l) => /error/iu.test(l))) out.push(lines.join("\n").slice(0, 2000));
    return out;
  });
  while (candidateTextSets.length < 4) {
    const r = mulberry32(7000 + candidateTextSets.length);
    const synth = [];
    for (let k = 0; k < 130; k += 1) synth.push(`error code E${k} detail ${"words data segment ".repeat(15 + Math.floor(r() * 60))}`);
    candidateTextSets.push(synth);
  }
  const realCandidateSessionsUsed = realCtxs.length;
  const arms = [
    { name: "default-50-16000", cfg: { maxRecallTokens: 16000, maxSearchHits: 50 } },
    { name: "v1-limit-cycle-400-tokens", cfg: { maxRecallTokens: 400, maxSearchHits: 50 } }
  ];
  let runs = 0, passes = 0, totalPages = 0;
  for (let ci = 0; ci < candidateTextSets.length; ci += 1) {
    for (const arm of arms) {
      const realTexts = candidateTextSets[ci];
      runs += 1;
      // Build fresh real host Session with contiguous 0-based seed so we can append freely on real Session.
      // Seed simple contiguous rows from the real session's searchable user/message bodies:
      // Use host Session.fromData over fresh minimal log via checkSessionLog (contiguous seq from 0 requirement: prepend turn/start at seq 0).
      const liveSess = makeHostSessionFromTexts(realTexts, "proof-live-" + ci + "-" + arm.name);
      const originalMatching = [];
      const lre = compileSearchPattern("error");
      for (let i = 1; i <= realTexts.length; i += 1) if (realTexts[i - 1].split("\n").some((l) => lre.test(l))) originalMatching.push(i);

      // Page 1:
      const first = searchSession(liveSess, "error", arm.cfg, { afterSeq: 0 });
      const through = first.throughSeq;
      const seen = [...first.hits.map((h) => h.seq)];
      let after = first.nextAfterSeq;
      let pages = 1;
      // Append after EVERY page (including after last non-terminal page) and never stop appending.
      while (after !== undefined) {
        const callId = `c-${pages}`;
        liveSess.append("assistant/message", { turn: 1, step: pages, stream: [], message: llm.createAssistantMessage({
          content: [{ type: "tool-call", id: callId, name: "search", arguments: JSON.stringify({ pattern: "error", afterSeq: after, throughSeq: through }) }],
          source: { provider: "p", model: "m" }
        }) }, { surfaceOp: "append" });
        const page = searchSession(liveSess, "error", arm.cfg, { afterSeq: after, throughSeq: through });
        liveSess.append("tool/result", { message: llm.createToolResultMessage({
          callId,
          content: [{ type: "text", text: page.text }],
          isError: false
        }) }, { surfaceOp: "append" });
        pages += 1;
        if (pages > originalMatching.length + 5) throw new Error(`live walk failed to terminate (${arm.name})`);
        for (const h of page.hits) assert.ok(h.seq <= through && h.seq >= 1);
        seen.push(...page.hits.map((h) => h.seq));
        after = page.nextAfterSeq;
        if (after === undefined) assert.equal(page.omitted, 0);
      }
      assert.ok(pages >= 2, `stress arm ${arm.name} must be multi-page (${pages})`);
      totalPages += pages;
      assert.deepEqual(seen, originalMatching, "live walk recovered exact original seqs with zero trace contamination");
      const maxAfter = Math.max(...liveSess.snapshotEvents().map((e) => e.seq));
      assert.ok(maxAfter > through, "log really grew past watermark during walk");
      passes += 1;
    }
  }
  return { realCandidateSessionsUsed, syntheticCandidateSessionsUsed: candidateTextSets.length - realCandidateSessionsUsed, candidateSessionsUsed: candidateTextSets.length, runs, passes, totalPagesAcrossRuns: totalPages };
}

const { info: corpusInfo, sessions: rawSessions } = loadSessions();
console.error(`[proof] loaded corpus in ${Math.round(performance.now() - t0)}ms: ${JSON.stringify(corpusInfo)}`);
const prepared = rawSessions.map(prepareSession);
const syntheticOverflowPool = [makeSyntheticOverflowCtx(101), makeSyntheticOverflowCtx(202), makeSyntheticOverflowCtx(303)];
const tS1 = performance.now();
const staticA = runStaticProof(prepared, syntheticOverflowPool);
console.error(`[proof] static run 1 in ${Math.round(performance.now() - tS1)}ms failures=${staticA.failures.length}`);
const runsRequested = Number(argVal("--runs", "2"));
let deterministicDoubleRunIdentical = null;
if (runsRequested >= 2) {
  const tS2 = performance.now();
  const staticB = runStaticProof(prepared, syntheticOverflowPool);
  console.error(`[proof] static run 2 in ${Math.round(performance.now() - tS2)}ms`);
  const stripTiming = (s) => ({ failures: s.failures, summary: s.summary, perPattern: s.perPattern });
  deterministicDoubleRunIdentical = JSON.stringify(stripTiming(staticA)) === JSON.stringify(stripTiming(staticB));
}

const tL = performance.now();
let liveStress, liveErr = null;
try {
  liveStress = runLiveAppendStress(prepared);
} catch (e) {
  liveErr = String(e.message).slice(0, 200);
  liveStress = { runs: 0, passes: 0 };
}
console.error(`[proof] live real-Session append stress in ${Math.round(performance.now() - tL)}ms passes=${liveStress.passes}/${liveStress.runs}`);

const pass = staticA.failures.length === 0
  && (staticA.summary.realOverflowPairsAcrossAllRestored + staticA.summary.syntheticSupplementStaticCases) >= 8
  && staticA.summary.walkAPass === staticA.summary.walkATotal
  && staticA.summary.walkBPass === staticA.summary.walkBTotal
  && staticA.summary.rankTargetsExactAndRecalled === staticA.summary.rankTargetsChecked
  && staticA.summary.ranksBeyondPage1ProvenMultiPage === staticA.summary.ranksBeyondPage1Count
  && deterministicDoubleRunIdentical !== false
  && liveErr === null
  && liveStress.runs >= 8
  && liveStress.passes === liveStress.runs;

const output = {
  kind: "dsh-compaction-vcc-fixed-window-afterSeq-proof",
  config: CFG,
  corpus: corpusInfo,
  runsExecutedForDeterminismCheck: runsRequested >= 2 ? 2 : 1,
  deterministicDoubleRunIdentical,
  failureCount: staticA.failures.length,
  staticFailuresSample: staticA.failures.slice(0, 5),
  liveStressError: liveErr,
  summary: staticA.summary,
  liveSessionContinuousAppendStress: liveStress,
  walkTimingsMsIncludingOracleChecks: staticA.walkTimingsMsIncludingOracleChecks,
  searchOnlyTimingsMsWalkA: staticA.searchOnlyTimingsMsWalkA,
  perPattern: staticA.perPattern,
  verdict: pass ? "PASS" : "FAIL"
};

if (outPath) writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify(output, null, 2));
console.log(`PROOF VERDICT: ${output.verdict}`);
if (!pass) process.exit(1);

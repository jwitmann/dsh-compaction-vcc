// Offline real-log benchmark for `search` contextLines on top of `allOf` (0 model calls).
// Usage:
//   node measure-context-lines.mjs --candidate-dir <repo-checkout> [--base-dir <pr12-checkout>] [--out result.json]
// Both `searchSession` cores are loaded directly from the given git checkouts so baseline and candidate run identical real code.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : undefined;
}

const candidateDir = path.resolve(argOf("--candidate-dir") ?? process.cwd());
const baseDir = argOf("--base-dir") ? path.resolve(argOf("--base-dir")) : candidateDir;
const outPath = argOf("--out") ? path.resolve(argOf("--out")) : undefined;
const label = argOf("--label") ?? "run";

const { searchSession: candSearch } = await import(pathToFileURL(path.join(candidateDir, "src/search.js")).href);
const baseMod = await import(pathToFileURL(path.join(baseDir, "src/search.js")).href);
const { recallSession, parseSeqSpec } = await import(pathToFileURL(path.join(candidateDir, "src/recall.js")).href);

function decodeSourceEventSeqRanges(value) {
  if (!Array.isArray(value)) return value;
  let hasRange = false;
  for (const entry of value) if (Array.isArray(entry)) hasRange = true;
  if (!hasRange) return value;
  const out = [];
  for (const entry of value) {
    if (typeof entry === "number") out.push(entry);
    else if (Array.isArray(entry) && entry.length === 2) {
      for (let s = entry[0]; s <= entry[1]; s += 1) out.push(s);
    } else throw new Error("Malformed packed sourceEventSeqs entry");
  }
  return out;
}

function readSessionFile(filePath) {
  const raw = fs.readFileSync(filePath);
  const text = filePath.endsWith(".zstd") ? zlib.zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8");
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const header = JSON.parse(lines[0]);
  const events = lines.slice(1).map((line) => {
    const ev = JSON.parse(line);
    return Array.isArray(ev.sourceEventSeqs) ? { ...ev, sourceEventSeqs: decodeSourceEventSeqRanges(ev.sourceEventSeqs) } : ev;
  });
  return { header, events };
}

function discoverSessionFiles(rootDir) {
  const found = [];
  if (!fs.existsSync(rootDir)) return found;
  for (const cwdEntry of fs.readdirSync(rootDir).sort()) {
    const cwdDir = path.join(rootDir, cwdEntry);
    if (!fs.statSync(cwdDir).isDirectory()) continue;
    for (const idEntry of fs.readdirSync(cwdDir).sort()) {
      const sessionDir = path.join(cwdDir, idEntry);
      if (!fs.statSync(sessionDir).isDirectory()) continue;
      const candidates = fs.readdirSync(sessionDir).filter((n) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n)).sort();
      if (candidates.length > 0) found.push(path.join(sessionDir, candidates.at(-1)));
    }
  }
  return found;
}

const selfId = process.env.DSH_SESSION_ID ?? "";
const root = argOf("--sessions-root") ? path.resolve(argOf("--sessions-root")) : path.join(process.env.DSH_HOME ?? path.join(process.env.HOME, ".dsh"), "sessions");
const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 }; // stock tool-recall defaults
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// Frozen corpus selection rule (independent of candidate behavior): sorted session paths, exclude self session,
// take first 150 logs with >= 80 events and non-seeded header.
const files = discoverSessionFiles(root).sort();
const samplePaths = [];
const sample = [];
for (const fp of files) {
  if (sample.length >= 150) break;
  try {
    const rec = readSessionFile(fp);
    if (String(rec.header.id) === selfId || rec.header.isSeeded === true || rec.events.length < 80) continue;
    samplePaths.push(path.basename(path.dirname(fp)));
    sample.push(rec);
  } catch { /* skip unreadable */ }
}
// Corpus hash over selected session ids in order so before/after runs can assert identical corpus:
const corpusFingerprint = samplePaths.join("\n");

const realPatterns = new Set();
for (const rec of sample) {
  for (const e of rec.events) {
    if (e.type !== "tool/call" || e.data?.name !== "search") continue;
    try {
      const args = typeof e.data.arguments === "string" ? JSON.parse(e.data.arguments) : e.data.arguments;
      if (typeof args?.pattern === "string" && args.pattern.trim().length > 1) realPatterns.add(args.pattern);
    } catch { /* ignore */ }
  }
}
const genericPatterns = ["contextWindow", "thresholdRatio", "export function", "return \\{", "import ", "Error\\(", "recall", "compaction"];
const allPatterns = [...[...realPatterns].slice(0, 20), ...genericPatterns];

let candByteIdOmitted = 0, candExplicitZeroByteId = 0, candTotal = 0, nonEmptyCalls = 0;
const baseTokens = [], candCtx2Tokens = [], candCtx4Tokens = [], realBaseTok = [], realCtx2Tok = [], recallOneHitTok = [];
let cursorWalksChecked = 0, cursorWalkMismatches = 0;

for (const rec of sample) {
  const evs = rec.events;
  const bySeq = new Map(evs.map((e) => [e.seq, e]));
  const session = {
    snapshotEvents: () => evs,
    eventAt: (seq) => bySeq.get(seq),
    deriveEventMessage: (ev) => {
      if (!ev) return null;
      try {
        if (ev.type === "user/message") return ev.data;
        if (ev.type === "assistant/message") return ev.data?.message ?? null;
        if (ev.type === "tool/result") return ev.data?.message ?? null;
      } catch { return null; }
      return null;
    },
  };
  for (const pattern of allPatterns) {
    let b, z, o, c2, c4;
    try {
      b = baseMod.searchSession(session, pattern, CFG, undefined);
      z = candSearch(session, pattern, CFG, { contextLines: 0 });
      o = candSearch(session, pattern, CFG, undefined);
      c2 = candSearch(session, pattern, CFG, { contextLines: 2 });
      c4 = candSearch(session, pattern, CFG, { contextLines: 4 });
    } catch { continue; }
    candTotal += 1;
    if (JSON.stringify(z) === JSON.stringify(b) && JSON.stringify(o) === JSON.stringify(b)) {
      candByteIdOmitted += 1; // both omitted and explicit 0 equal baseline
    }
    if (JSON.stringify(z) === JSON.stringify(b)) candExplicitZeroByteId += 1;
    if (b.totalMatches === 0) continue;
    nonEmptyCalls += 1;
    baseTokens.push(b.tokens); candCtx2Tokens.push(c2.tokens); candCtx4Tokens.push(c4.tokens);
    if (realPatterns.has(pattern)) { realBaseTok.push(b.tokens); realCtx2Tok.push(c2.tokens); }
    const firstHitSeq = b.hits[0]?.seq;
    if (firstHitSeq !== undefined) {
      const parsed = parseSeqSpec(String(firstHitSeq));
      recallOneHitTok.push(recallSession(session, parsed.selections, CFG).tokens);
    }
  }
  if (nonEmptyCalls > 0 && nonEmptyCalls % 20 < 22 && cursorWalksChecked < 60) {
    for (const pattern of genericPatterns.slice(0, 3)) {
      const walk = (fn, extra) => {
        const seen = []; let afterSeq = 0, throughSeq;
        for (let p = 0; p < 100; p += 1) {
          const opts = { afterSeq, ...(throughSeq !== undefined ? { throughSeq } : {}), ...extra };
          let r;
          try { r = fn(session, pattern, { maxRecallTokens: 1500, maxSearchHits: 50 }, opts); } catch { break; }
          if (throughSeq === undefined) throughSeq = r.throughSeq;
          seen.push(...r.hits.map((h) => h.seq));
          if (r.nextAfterSeq === undefined) break;
          afterSeq = r.nextAfterSeq;
        }
        return seen;
      };
      const s0 = walk(baseMod.searchSession, {});
      const s2 = walk(candSearch, { contextLines: 2 });
      cursorWalksChecked += 1;
      if (JSON.stringify(s0) !== JSON.stringify(s2)) cursorWalkMismatches += 1;
    }
  }
}

const summary = {
  label,
  gitCommit: execSync("git rev-parse HEAD", { cwd: candidateDir }).toString().trim(),
  configUsed: "stock tool-recall defaults { maxRecallTokens: 16000, maxSearchHits: 50 }",
  corpusSessionCount: sample.length,
  corpusSessionIdsSha256: (await import("node:crypto")).createHash("sha256").update(corpusFingerprint).digest("hex"),
  queriesEvaluated: allPatterns.length,
  realHistoricalPatternsFoundInSample: realPatterns.size,
  validQueryRuns: candTotal,
  byteIdentityOmittedAndExplicit0VsBaseline: `${candByteIdOmitted}/${candTotal}`,
  nonEmptyCalls,
  nonEmptyTokens: {
    medianBaseline: median(baseTokens), medianCtx2: median(candCtx2Tokens), medianCtx4: median(candCtx4Tokens),
    medianAddedCtx2: median(candCtx2Tokens.map((v, i) => v - baseTokens[i])),
    meanAddedCtx2: +mean(candCtx2Tokens.map((v, i) => v - baseTokens[i])).toFixed(1),
  },
  realHistoricalSearchPatternsOnly: realBaseTok.length ? {
    nonEmptyCalls: realBaseTok.length,
    medianTokensBaseline: median(realBaseTok), medianTokensCtx2: median(realCtx2Tok),
    medianAddedTokensCtx2: median(realCtx2Tok.map((v, i) => v - realBaseTok[i])),
  } : { nonEmptyCalls: 0 },
  medianOneEventRecallTokensForContext: median(recallOneHitTok),
  pagedCursorWalkChecks: { walksChecked: cursorWalksChecked, mismatches: cursorWalkMismatches },
};

if (outPath) fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));

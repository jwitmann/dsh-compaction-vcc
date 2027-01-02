// Offline real-corpus benchmark for VCC tool-result excerpt budgeting (0 model calls).
// Usage (from evidence/tool-result-excerpt-budget/): node measure-excerpt-budget.mjs --label NAME --out result.json
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const argOf = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
};
const repoRoot = path.resolve(new URL("../../", import.meta.url).pathname);
const compilerPath = argOf("--compiler") ? path.resolve(argOf("--compiler")) : path.join(repoRoot, "src/compiler.js");
const indexPath = argOf("--index") ? path.resolve(argOf("--index")) : path.join(repoRoot, "src/index.js");
const regionPath = argOf("--region") ? path.resolve(argOf("--region")) : path.join(repoRoot, "src/region.js");
const label = argOf("--label") || "local-checkout";
const outPath = argOf("--out") ? path.resolve(argOf("--out")) : path.join(process.cwd(), "measure-result.json");

const compiler = await import(pathToFileURL(compilerPath).href);
const engineMod = await import(pathToFileURL(indexPath).href);
const regionMod = await import(pathToFileURL(regionPath).href);
const { excerptToolResult, compileRegion, countTokens } = compiler;
const { resolveConfig } = engineMod;
const { selectCompactableRange } = regionMod;

const dshBin = fs.realpathSync(execSync("which dsh").toString().trim());
const require = createRequire(dshBin);
const loadPkg = async (name) => import(pathToFileURL(require.resolve(name)).href);
const sessionMod = await loadPkg("@deepseek-ai/dsh-session");
const storeMod = await loadPkg("@deepseek-ai/dsh-session-store");
const estMod = await loadPkg("@deepseek-ai/dsh-token-meter/estimate");
const { foldSurface } = storeMod;
const { deriveEventMessage } = sessionMod;
const { estimateMessage } = estMod;

function expandSeqRanges(value) {
  if (!Array.isArray(value)) return value;
  const out = [];
  for (const entry of value) {
    if (typeof entry === "number") out.push(entry);
    else if (Array.isArray(entry) && entry.length === 2) {
      for (let s = entry[0]; s <= entry[1]; s += 1) out.push(s);
    }
  }
  return out;
}

function discover(rootDir) {
  const found = [];
  if (!fs.existsSync(rootDir)) return found;
  for (const cwdEntry of fs.readdirSync(rootDir).sort()) {
    const cwdDir = path.join(rootDir, cwdEntry);
    if (!fs.statSync(cwdDir).isDirectory()) continue;
    for (const sid of fs.readdirSync(cwdDir).sort()) {
      if (process.env.DSH_SESSION_ID && sid === process.env.DSH_SESSION_ID) continue;
      const dir = path.join(cwdDir, sid);
      if (!fs.statSync(dir).isDirectory()) continue;
      const zstd = path.join(dir, "session.v4.jsonl.zstd");
      const plain = path.join(dir, "session.v4.jsonl");
      if (fs.existsSync(zstd)) found.push(zstd);
      else if (fs.existsSync(plain)) found.push(plain);
    }
  }
  return found;
}

function readEvents(filePath) {
  const raw = fs.readFileSync(filePath);
  const text = filePath.endsWith(".zstd") ? zlib.zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8");
  const lines = text.split("\n").filter(Boolean);
  const events = [];
  for (let i = 1; i < lines.length; i += 1) {
    const ev = JSON.parse(lines[i]);
    if (ev.sourceEventSeqs !== undefined) ev.sourceEventSeqs = expandSeqRanges(ev.sourceEventSeqs);
    if (Array.isArray(ev.data?.sourceEventSeqs)) ev.data = { ...ev.data, sourceEventSeqs: expandSeqRanges(ev.data.sourceEventSeqs) };
    events.push(ev);
  }
  return events;
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = str.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

const cfg = resolveConfig({});
const defaultBudget = cfg.toolResultExcerptTokens;
const files = discover("/home/jerome/.dsh/sessions");

const part1 = {
  budget: defaultBudget,
  toolResultBlocksScanned: 0,
  underBudgetBlocksChecked: 0,
  passthroughFailures: 0,
  overBudgetBlocks: 0,
  overBudgetExceedingBudget: 0,
  adjacentTripleSeamCount: 0,
  ownSeqElidedMarkerExactOne: 0,
  loneSurrogateOutputs: 0,
  sumOutTokens: 0,
  maxOutTokens: 0,
};

const sessionCompiles = [];
let selectionErrorCount = 0;

for (const file of files) {
  let events;
  try {
    events = readEvents(file);
  } catch {
    continue;
  }
  for (const ev of events) {
    if (ev.type !== "tool/result") continue;
    const content = ev.data?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type !== "text" || typeof b.text !== "string") continue;
      part1.toolResultBlocksScanned += 1;
      if (countTokens(b.text) <= defaultBudget && b.text.length <= defaultBudget * 4) {
        part1.underBudgetBlocksChecked += 1;
        if (excerptToolResult(b.text, defaultBudget, `seq ${ev.seq}`) !== b.text) part1.passthroughFailures += 1;
        continue;
      }
      part1.overBudgetBlocks += 1;
      const out = excerptToolResult(b.text, defaultBudget, `seq ${ev.seq}`);
      const tok = countTokens(out);
      part1.sumOutTokens += tok;
      if (tok > part1.maxOutTokens) part1.maxOutTokens = tok;
      if (tok > defaultBudget) part1.overBudgetExceedingBudget += 1;
      if (/\.\.\.\(truncated from [^)]*\)\n\.\.\.\(elided from [^)]*\)\n\.\.\.\(elided before [^)]*\)/u.test(out)) part1.adjacentTripleSeamCount += 1;
      if ((out.match(/\.\.\.\(elided from /gu) ?? []).length === 1) part1.ownSeqElidedMarkerExactOne += 1;
      if (hasLoneSurrogate(out)) part1.loneSurrogateOutputs += 1;
    }
  }

  // End-to-end compileRegion on one stock-default compactable range per session (max 60 sessions sampled deterministically).
  if (sessionCompiles.length >= 60 || events.length < 60) continue;
  try {
    const fold = foldSurface(events);
    if (fold.nodes.length < 10) continue;
    const bySeq = new Map(events.map((e) => [e.seq, e]));
    const sessionLike = {
      surface: { nodes: fold.nodes },
      eventAt: (seq) => bySeq.get(seq),
      snapshotEvents: (from, to) => events.slice(from, to),
    };
    const measurement = {
      nodes: fold.nodes.map((seq) => {
        const msg = deriveEventMessage(bySeq.get(seq));
        return { seq, tokens: msg ? estimateMessage(msg) : 0 };
      }),
    };
    const range = selectCompactableRange(sessionLike, measurement, cfg.retainTurns, cfg.retainTokens);
    if (range === null) continue;
    const nodes = [];
    let take = false;
    for (const seq of fold.nodes) {
      if (seq === range.start) take = true;
      if (take) {
        const ev = bySeq.get(seq);
        const message = deriveEventMessage(ev);
        if (message) nodes.push({ seq, message });
      }
      if (seq === range.end) break;
    }
    if (nodes.length < 4) continue;
    const compileCfg = { ...cfg, maxTokens: cfg.checkpointCap };
    const res = compileRegion(nodes, compileCfg);
    let resultBodyTokens = 0;
    let resultEntries = 0;
    for (const entry of res.entries) {
      if (entry.kind !== "result") continue;
      resultEntries += 1;
      const t = entry.text;
      const body = t.slice(t.indexOf("\n") + 1);
      resultBodyTokens += countTokens(body);
    }
    sessionCompiles.push({
      nodesCompiled: nodes.length,
      statsTokens: res.stats.tokens,
      capped: res.capped,
      resultEntries,
      resultBodyTokens,
    });
  } catch {
    selectionErrorCount += 1;
  }
}

const meanStatsTokens = sessionCompiles.reduce((s, x) => s + x.statsTokens, 0) / sessionCompiles.length;
const meanResultBodyTokens = sessionCompiles.reduce((s, x) => s + x.resultBodyTokens, 0) / sessionCompiles.length;
const summary = {
  label,
  compilerPath,
  gitCommit: execSync("git rev-parse HEAD", { cwd: path.dirname(path.dirname(compilerPath)) }).toString().trim(),
  excludedRunningDriverSession: Boolean(process.env.DSH_SESSION_ID),
  stockConfigDiffVsResolveConfigEmpty: {},
  sessionSelectionErrorCount: selectionErrorCount,
  part1ToolResults: {
    ...part1,
    meanOverBudgetOutTokens: +(part1.sumOutTokens / part1.overBudgetBlocks).toFixed(2),
  },
  part2CompileRegion: {
    sessionsCompiled: sessionCompiles.length,
    totalCompiledNodes: sessionCompiles.reduce((s, x) => s + x.nodesCompiled, 0),
    meanStatsTokens: +meanStatsTokens.toFixed(2),
    meanResultBodyTokens: +meanResultBodyTokens.toFixed(2),
    cappedCount: sessionCompiles.filter((x) => x.capped).length,
  },
};


// Deterministic warm microbenchmark on fixed over-budget sample (3 warmups + 5 measured reps of 1000 calls).
const microSample = [];
for (const file of files) {
  if (microSample.length >= 1000) break;
  let evs; try { evs = readEvents(file); } catch { continue; }
  for (const ev of evs) {
    if (ev.type !== "tool/result") continue;
    const c = ev.data?.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "text" && typeof b.text === "string" && (countTokens(b.text) > defaultBudget || b.text.length > defaultBudget * 4)) {
        if (microSample.length < 1000) microSample.push(b.text);
      }
    }
  }
}
for (let r = 0; r < 3; r++) for (const t of microSample) excerptToolResult(t, defaultBudget, "seq 123");
const microMs = [];
for (let r = 0; r < 5; r++) {
  const t0 = performance.now();
  let sink = 0;
  for (const t of microSample) sink += excerptToolResult(t, defaultBudget, "seq 123").length;
  if (sink === 0) throw new Error("impossible");
  microMs.push(+(performance.now() - t0).toFixed(2));
}
microMs.sort((x, y) => x - y);
summary.microBenchmark1000Calls = { sampleCount: microSample.length, warmupRounds: 3, measuredRounds: 5, medianMs: microMs[2], allRoundsMs: microMs };

fs.writeFileSync(outPath, JSON.stringify({ summary, sessionCompiles }, null, 2));
console.log(JSON.stringify(summary, null, 2));

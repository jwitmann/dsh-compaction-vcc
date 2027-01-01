#!/usr/bin/env node
/**
 * Real-corpus proof on ~/.dsh/sessions restored into genuine host 0.4.0-rc.2 Session.
 * Zero model calls, read-only on stored logs. Verifies omitted-allOf byte-identity against
 * baseline main's search.js, and measures allOf selectivity + honest CPU latency overhead
 * under a fixed non-cherry-picked conjunction grid. Timings excluded from determinism hash.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { zstdDecompressSync } from "node:zlib";

const argVal = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const repoDir = path.resolve(argVal("--repo", "/home/jerome/dsh-compaction-vcc"));
const baseSearch = (await import(pathToFileURL("/tmp/allof-evidence/baseline-src/search.js").href)).searchSession;
const { searchSession: treatSearch } = await import(pathToFileURL(path.join(repoDir, "src/search.js")).href);
const CFG = { maxRecallTokens: 16000, maxSearchHits: 50 };

const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
const scope = argVal("--dsh-scope", path.join(npmRoot, "@deepseek-ai/dsh/node_modules/@deepseek-ai"));
async function loadPkg(pkg) {
  const pkgDir = path.join(scope, pkg);
  const pj = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const mainRel = typeof pj.exports?.["."] === "string" ? pj.exports["."] : (pj.exports?.["."]?.default ?? pj.main ?? "lib/index.js");
  return import(pathToFileURL(path.join(pkgDir, mainRel)).href);
}
const ds = await loadPkg("dsh-session"), dsd = await loadPkg("dsh-session-data"), dss = await loadPkg("dsh-session-store");
const hostVersion = JSON.parse(readFileSync(path.join(scope, "dsh-session/package.json"), "utf8")).version;

const sessionsDir = path.resolve(argVal("--sessions-dir", path.join(os.homedir(), ".dsh/sessions")));
const SAMPLE = Number(argVal("--sample", "250"));
const all = [];
for (const d of readdirSync(sessionsDir, { withFileTypes: true })) {
  if (!d.isDirectory() || d.name.startsWith(".")) continue;
  for (const s of readdirSync(path.join(sessionsDir, d.name), { withFileTypes: true })) {
    if (!s.isDirectory()) continue;
    const p = path.join(sessionsDir, d.name, s.name, "session.v4.jsonl.zstd");
    if (existsSync(p)) all.push(p);
  }
}
const ranked = all.map((f) => ({ f, h: createHash("sha256").update(f).digest("hex") })).sort((a, b) => a.h < b.h ? -1 : a.h > b.h ? 1 : 0).slice(0, SAMPLE);
let restored = 0; const failReasons = {}; const restoredSessions = [];
for (const { f } of ranked) {
  try {
    const raw = zstdDecompressSync(readFileSync(f), { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8");
    const rows = raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const h = rows[0]?.type === "session" ? rows[0] : undefined;
    if (!h) throw new Error("missing header");
    const evs = rows.filter((r) => r && typeof r.seq === "number");
    const log = ds.checkSessionLog(h.id, h, evs, undefined, "restore");
    const data = new dsd.ArraySessionData(log, { getState: () => undefined, getStates: () => ({ states: new Map(), asOfSeq: log.events.length }) });
    restoredSessions.push(dss.Session.fromData(data, { mode: "restore" }));
    restored++;
  } catch (e) { const k = String(e?.message ?? e).slice(0, 80); failReasons[k] = (failReasons[k] ?? 0) + 1; }
}

const PATTERNS = ["error", "function", "const", "export"];
const GRID = { error: ["undefined", "failed"], function: ["return", "async"], const: ["require", "string"], export: ["default", "function"] };
let unpagedChecks = 0, unpagedMismatches = 0, pagedChecks = 0, pagedMismatches = 0;
const baseTimes = [], allOfTimes = [];
const pairs = [];
for (const s of restoredSessions) {
  const evs = s.snapshotEvents();
  const maxSeq = Math.max(0, ...evs.map((e) => e.seq ?? 0));
  for (const pat of PATTERNS) {
    const b = baseSearch(s, pat, CFG);
    const t = treatSearch(s, pat, CFG);
    unpagedChecks++; if (b.text !== t.text) unpagedMismatches++;
    const tp = treatSearch(s, pat, CFG, { allOf: undefined });
    unpagedChecks++; if (b.text !== tp.text) unpagedMismatches++;
    const bp = baseSearch(s, pat, CFG, { afterSeq: 0, throughSeq: maxSeq });
    const ap = treatSearch(s, pat, CFG, { afterSeq: 0, throughSeq: maxSeq });
    pagedChecks++; if (bp.text !== ap.text) pagedMismatches++;

    for (const term of GRID[pat]) {
      if (b.totalMatches === 0) continue;
      // Warmup-free paired timing: run baseline once and allOf once, 2 reps, take best-of-2 per config to reduce jitter.
      let bestB = Infinity, bestA = Infinity;
      for (let r = 0; r < 2; r += 1) {
        const t0 = performance.now(); const rb = treatSearch(s, pat, CFG); const t1 = performance.now();
        const t2 = performance.now(); const ra = treatSearch(s, pat, CFG, { allOf: [term] }); const t3 = performance.now();
        bestB = Math.min(bestB, t1 - t0); bestA = Math.min(bestA, t3 - t2);
        if (r === 0) { unpagedChecks++; if (rb.text !== b.text) unpagedMismatches++; }
      }
      baseTimes.push(bestB); allOfTimes.push(bestA);
      const jointPerHitRatio = rbHits(treatSearch(s, pat, CFG, { allOf: [term] }), b.totalMatches);
      pairs.push({ pattern: pat, term, patternTotalMatches: b.totalMatches, jointTotalMatches: treatSearch(s, pat, CFG, { allOf: [term] }).totalMatches, bestBaselineMs: Number(bestB.toFixed(3)), bestAllOfMs: Number(bestA.toFixed(3)), deltaMs: Number((bestA - bestB).toFixed(3)) });
    }
  }
}
function rbHits(r, denom) { return denom ? r.totalMatches / denom : 0; }
const pct = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a.length ? Number(a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))].toFixed(3)) : 0; };
const mean = (arr) => arr.reduce((s, x) => s + x, 0) / (arr.length || 1);
const ratioSum = (a, b) => Number(((1 - a / b) * 100).toFixed(2));
const totalPat = pairs.reduce((s, p) => s + p.patternTotalMatches, 0), totalJoint = pairs.reduce((s, p) => s + p.jointTotalMatches, 0);
const out = {
  corpus: { root: sessionsDir, totalLogFilesFound: all.length, sampledBySha256Rank: ranked.length, restoredIntoHostSession: restored, restoreFailures: failReasons, hostSessionPackageVersion: hostVersion },
  byteIdentityVsBaselineMain: { unpagedComparisons: unpagedChecks, unpagedMismatches, pagedComparisons: pagedChecks, pagedMismatches },
  realLogConjunctionGrid: {
    rule: "Fixed ex-ante grid pattern->terms: error->[undefined,failed], function->[return,async], const->[require,string], export->[default,function]; no cherry-picking by result size.",
    evaluatedPairs: pairs.length,
    aggregateJointMatchReductionVsPatternAlonePct: ratioSum(totalJoint, totalPat),
    medianPatternMatchesPerSessionPattern: pct(pairs.map((p) => p.patternTotalMatches), 50),
    medianJointMatchesPerPair: pct(pairs.map((p) => p.jointTotalMatches), 50),
    pairsWithZeroJointMatches: pairs.filter((p) => p.jointTotalMatches === 0).length,
    latencyBestOf2PerSessionPatternTermMs: {
      baselineMedian: pct(baseTimes, 50), baselineP95: pct(baseTimes, 95), baselineMean: Number(mean(baseTimes).toFixed(3)),
      allOfMedian: pct(allOfTimes, 50), allOfP95: pct(allOfTimes, 95), allOfMean: Number(mean(allOfTimes).toFixed(3)),
      medianAddedMsPerCall: Number((pct(allOfTimes, 50) - pct(baseTimes, 50)).toFixed(3))
    }
  },
  samplePairsHead10: pairs.slice(0, 10)
};
writeFileSync(argVal("--out", "/tmp/allof-evidence/real-corpus-result.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 2));

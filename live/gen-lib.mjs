// Pure deterministic generator shared by CLI generator and offline audit (no I/O except pure math).
export function mulberry32(a) {
  let t = a >>> 0;
  return function () {
    t = (t + 0x6D2B79F5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashSeed(baseSeed, k) {
  return ((baseSeed >>> 0) ^ Math.imul(k >>> 0, 0x9E3779B1)) >>> 0;
}
function hexOf(rand, n) {
  let s = "";
  const alphabet = "0123456789ABCDEF";
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(rand() * 16)];
  return s;
}
export function buildSchedule(seed) {
  const rand = mulberry32(seed);
  const ids = Array.from({ length: 160 }, (_, i) => i + 1);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  const matchingSet = new Set(ids.slice(0, 120));
  const matchingKs = ids.slice(0, 120).sort((a, b) => a - b);
  const nonMatchingKs = ids.slice(120).sort((a, b) => a - b);
  return { seed, matchingKs, nonMatchingKs, matchingCount: matchingSet.size };
}
export function isMatchingK(schedule, k) {
  return schedule.matchingKs.includes(k);
}
export function expectedBody(schedule, k) {
  if (!Number.isInteger(k) || k < 1 || k > 160) throw new Error("k out of range");
  const rand = mulberry32(hashSeed(schedule.seed, k));
  const match = isMatchingK(schedule, k);
  if (!match) {
    // Non-matching filler never contains SCAN_BATCH_X or 16-hex ticket tokens.
    const targetChars = 300 + Math.floor(rand() * 400);
    const lines = [`BATCH_PAD item ${k} pad=${hexOf(rand, 8)}`];
    let cur = lines[0].length;
    while (cur < targetChars) {
      const line = `neutral filler block ${hexOf(rand, 6)} repeated segment content text`;
      lines.push(line);
      cur += line.length + 1;
    }
    return lines.join("\n");
  }
  const token8 = hexOf(rand, 8);
  const ticket16 = hexOf(rand, 16);
  // Line 1: SCAN_BATCH_X token=<8hex> (no index -> cannot narrow by rank). Line 3: receipt ticket=<16hex>.
  const sizeRoll = rand();
  const targetChars = sizeRoll < 0.55 ? 180 + Math.floor(rand() * 270) : sizeRoll < 0.8 ? 500 + Math.floor(rand() * 700) : 1800 + Math.floor(rand() * 1400);
  const lines = [`SCAN_BATCH_X token=${token8}`, `segment header ${hexOf(rand, 8)}`, `receipt ticket=${ticket16}`];
  let cur = lines[0].length + lines[1].length + lines[2].length + 3;
  while (cur < targetChars) {
    const line = `body segment ${hexOf(rand, 6)} neutral words payload data chunk alpha beta gamma`;
    lines.push(line);
    cur += line.length + 1;
  }
  return lines.join("\n");
}
export function expectedTicketForK(schedule, k) {
  const m = /receipt ticket=([0-9A-F]{16})/.exec(expectedBody(schedule, k));
  return m ? m[1] : null;
}

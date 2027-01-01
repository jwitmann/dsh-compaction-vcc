/**
 * Same-session recall core for `dsh-compaction-vcc`.
 *
 * The lossless counterpart of the VCC-style compiler: compaction checkpoints
 * mark every elision with a `(seq N)` / `(seqs A-B)` pointer into the durable
 * session log; this module expands those pointers back into the exact
 * original content. Because the log is append-only, every token the compiler
 * ever truncated or elided is still present and recoverable — recall closes
 * the loop that makes the compaction engine near-lossless.
 *
 * Shared by the model-facing `recall` tool (`./tool`). Reads any session-shaped
 * value with `events` and `deriveEventMessage`, so it is unit-testable without
 * a running harness.
 *
 * @module dsh-compaction-vcc/recall
 */
import { estimateEntryTokens, isCheckpointSource, projectToolResultText, sanitize, truncateTokens } from "./compiler.js";
import { sessionEventAt, sessionEvents } from "./session-compat.js";

/** Default total budget for one recall operation, in density-aware tokens. */
export const DEFAULT_MAX_RECALL_TOKENS = 16000;
/** Widest single range accepted from one selection, bounding expansion work. */
export const MAX_RECALL_SPAN = 1000;
/**
 * Widest total selection accepted from one input, bounding expansion work.
 * `parseSeqSpec` caps each range at {@link MAX_RECALL_SPAN}, but N ranges of
 * 1000 would still materialize N*1000 entries synchronously in
 * `expandSelections` — model-reachable via the recall tool — so the summed
 * width is capped arithmetically (no materialization) before it can grow.
 */
export const MAX_RECALL_TOTAL = 6000;

/**
 * Parse one seq selection string into ordered inclusive ranges.
 *
 * Accepted forms per comma-separated part: `12`, `3-7`, `seq 12`,
 * `seqs 3-7`, with optional surrounding parentheses — so a model or human
 * can paste a checkpoint marker verbatim.
 * @param input - raw selection text.
 * @returns `{ selections, errors }`; errors are stable human-readable strings.
 */
export function parseSeqSpec(input) {
  const selections = [];
  const errors = [];
  const raw = String(input ?? "").trim();
  if (raw.length === 0) return { selections, errors: ["missing seq selection"] };
  let totalWidth = 0;
  for (const part of raw.split(",")) {
    let token = part.trim();
    if (token.length === 0) continue;
    token = token.replace(/^\((.*)\)$/u, "$1").trim();
    const match = /^(?:seqs?\s+)?(\d+)(?:\s*-\s*(\d+))?$/iu.exec(token);
    if (match === null) {
      errors.push(`invalid seq selection "${part}"`);
      continue;
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    // ⚠️ 2026-11-07 — reject anything outside the safe-integer range BEFORE any
    // arithmetic. A seq at or above 2^53 makes `seq += 1` a no-op in IEEE-754
    // (start + 1 === start), so `expandSelections`'s `for (seq = start; seq <=
    // end; seq += 1)` never terminates and freezes the host synchronously —
    // the tool call never returns and no timer can fire. Both bounds are
    // checked because an out-of-range `end` only needs the loop guard to be
    // true; the pathological case is start === end === 2^53.
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      errors.push(`seq selection "${part}" is outside the safe integer range`);
      continue;
    }
    if (start < 1) {
      errors.push(`invalid seq selection "${part}" (seq starts at 1)`);
      continue;
    }
    if (end < start) {
      errors.push(`invalid seq range "${part}" (end before start)`);
      continue;
    }
    if (end - start + 1 > MAX_RECALL_SPAN) {
      errors.push(`seq range "${part}" is wider than the ${MAX_RECALL_SPAN}-seq limit`);
      continue;
    }
    // Bound the MATERIALIZED total, not just each range: "1-1000" x N is N
    // individually legal ranges whose expansion would freeze the host
    // synchronously. Counted arithmetically here — nothing is expanded — so a
    // hostile input is rejected before `expandSelections` ever runs.
    if (totalWidth + (end - start + 1) > MAX_RECALL_TOTAL) {
      errors.push(`seq selection "${part}" pushes the total past the ${MAX_RECALL_TOTAL}-seq limit`);
      continue;
    }
    totalWidth += end - start + 1;
    selections.push({ start, end });
  }
  return { selections, errors };
}

/**
 * Project one derived message into plain text, keeping everything: text,
 * reasoning, raw tool-call arguments, and nested tool-result content.
 * Recall is the lossless layer, so nothing is elided here except media,
 * which renders as labels (their bytes live in the attachment service).
 * @param message - derived message (`Session.deriveEventMessage` output).
 * @returns full plain-text projection.
 */
export function projectMessageText(message) {
  const parts = [];
  if (!message || !Array.isArray(message.content)) return "";
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text":
        if (block.text !== undefined && block.text.length > 0) parts.push(sanitize(block.text));
        break;
      case "reasoning":
        if (block.text !== undefined && block.text.length > 0) parts.push(`[reasoning]\n${sanitize(block.text)}`);
        break;
      case "tool-call":
        parts.push(`[tool-call ${block.name ?? "unknown"}]\n${sanitize(block.arguments ?? "")}`);
        break;
      case "tool-result":
        parts.push(`[tool-result]\n${projectToolResultText(block.content ?? [])}`);
        break;
      case "image":
        parts.push("[image]");
        break;
      case "document":
        parts.push("[document]");
        break;
      default:
        parts.push(`[${String(block.type)}]`);
    }
  }
  return parts.join("\n");
}

/**
 * Expand ordered selections into a deduplicated ordered seq list.
 * @param selections - parsed inclusive ranges.
 * @returns unique seqs in first-appearance order.
 */
export function expandSelections(selections) {
  const seqs = [];
  const seen = new Set();
  for (const { start, end } of selections) {
    // ⚠️ 2026-11-07 — defensive guard. `parseSeqSpec` already rejects unsafe
    // integers, but this function is exported and reachable with a hand-built
    // selection array. Without the guard, `seq += 1` at 2^53 is a no-op and the
    // loop below never terminates (synchronous host freeze, unrecoverable
    // without a restart). Skipping the range is the only safe failure mode.
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
    for (let seq = start; seq <= end; seq += 1) {
      if (seen.has(seq)) continue;
      seen.add(seq);
      seqs.push(seq);
    }
  }
  return seqs;
}

/**
 * Collect the durable seqs of every landed compaction checkpoint node in one
 * session, oldest first. Each compaction replaces its span with exactly one
 * checkpoint node, so the ordinal (`1` = oldest) counts compactions.
 * @param session - session-shaped value with `eventAt()`/`snapshotEvents()` (or the legacy `events` array).
 * @returns checkpoint node seqs in chronological order.
 */
export function findCheckpointSeqs(session) {
  const seqs = [];
  for (const event of sessionEvents(session)) {
    if (event.type === "user/message" && isCheckpointSource(event.data?.source)) seqs.push(event.seq);
  }
  return seqs;
}

/**
 * Resolve one typed recall reference into inclusive seq ranges.
 *
 *   - `type: "seq"` — `id` is a seq selection: numbers/ranges with the
 *     checkpoint marker forms (`12`, `3-7,15`, `seq 12`, `seqs 3-7`).
 *   - `type: "result"` — `id` names a tool result: the `result N` pointer
 *     from a tool-call one-liner (`result 3`, `seq 3`, or bare `3`); the
 *     resolved seq must be a `tool/result` event.
 *   - `type: "checkpoint"` — `id` is a checkpoint ordinal (`1` = oldest,
 *     as in the `[checkpoint N]` elision marker) or a `seq N` pointer to a
 *     checkpoint node.
 *
 * @param session - session-shaped value with `events` and `deriveEventMessage`.
 * @param type - reference type: `seq`, `result`, or `checkpoint`.
 * @param id - type-dependent reference text.
 * @returns `{ selections, errors }`; errors are stable human-readable strings.
 */
export function resolveRecallReference(session, type, id) {
  const raw = String(id ?? "").trim();
  if (type === "seq") return parseSeqSpec(raw);
  if (type === "result") {
    const token = raw.replace(/^\((.*)\)$/u, "$1").trim().replace(/^(?:result|seq)\s+/iu, "");
    const match = /^(\d+)$/u.exec(token);
    if (match === null) return { selections: [], errors: [`invalid result reference "${id}" (expected a seq like "3" or "result 3")`] };
    const seq = Number(match[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return { selections: [], errors: [`invalid result seq "${id}" (must be a positive safe integer)`] };
    const event = sessionEventAt(session, seq);
    if (event === undefined || event.seq !== seq) return { selections: [], errors: [`result seq ${seq} not found in this session`] };
    if (event.type !== "tool/result") return { selections: [], errors: [`seq ${seq} is not a tool result (it is ${event.type})`] };
    return { selections: [{ start: seq, end: seq }], errors: [] };
  }
  if (type === "checkpoint") {
    const token = raw.replace(/^\((.*)\)$/u, "$1").trim();
    const bySeq = /^seqs?\s+(\d+)$/iu.exec(token);
    if (bySeq !== null) {
      const seq = Number(bySeq[1]);
      if (!Number.isSafeInteger(seq) || seq < 1) return { selections: [], errors: [`invalid checkpoint seq "${id}" (must be a positive safe integer)`] };
      const event = sessionEventAt(session, seq);
      if (event === undefined || event.seq !== seq) return { selections: [], errors: [`checkpoint seq ${seq} not found in this session`] };
      if (!isCheckpointSource(event.data?.source)) return { selections: [], errors: [`seq ${seq} is not a checkpoint node`] };
      return { selections: [{ start: seq, end: seq }], errors: [] };
    }
    const ordinal = token.replace(/^checkpoint\s+/iu, "");
    const match = /^(\d+)$/u.exec(ordinal);
    if (match === null) return { selections: [], errors: [`invalid checkpoint reference "${id}" (expected an ordinal like "1" or "checkpoint 1", or a "seq N" pointer)`] };
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index) || index < 1) return { selections: [], errors: [`invalid checkpoint ordinal "${id}"`] };
    const checkpointSeqs = findCheckpointSeqs(session);
    const seq = checkpointSeqs[index - 1];
    if (seq === undefined) return { selections: [], errors: [`checkpoint ${index} not found (this session has ${checkpointSeqs.length} checkpoint(s))`] };
    return { selections: [{ start: seq, end: seq }], errors: [] };
  }
  return { selections: [], errors: [`invalid recall type "${String(type)}" (expected "seq", "result", or "checkpoint")`] };
}

/**
 * Recall the full original content of the requested seqs from one session's
 * durable log. Message events project through `deriveEventMessage`; log-only
 * events render as a labeled data dump. The total output is bounded by
 * `config.maxRecallTokens`; a cut appends a provenance marker and remaining
 * requested seqs are accounted in `skipped`.
 *
 * With neither `windowOptions.query` nor `windowOptions.offset` set, behavior is
 * byte-identical to legacy recall. When either is set, each message projects
 * once and returns an exact character slice of its projected text
 * (`projectMessageText(message)` for message events, `JSON.stringify` for
 * log-only events; UTF-16 code-unit offsets excluding the header) around the
 * first literal case-insensitive `query` match at/after `offset` and/or starting
 * at `offset`, followed by a `[window: ...; next offset=...]` receipt. Slices
 * are pre-fitted so `truncateTokens` never cuts or rstrip-trims them: reported
 * `chars A-B` and `next offset` always match the exact emitted characters.
 * `seqs`/`recalled` count only entries that emitted source text; budget-stopped
 * requests set `skipped` and `truncated` instead of emitting stalled offsets.
 * @param session - session-shaped value with `events` and `deriveEventMessage`.
 * @param selections - parsed inclusive ranges.
 * @param config - `{ maxRecallTokens }`.
 * @param windowOptions - optional `{ query?: string, offset?: number }`.
 * @returns `{ text, entries, seqs, recalled, missing, skipped, truncated, tokens }`.
 */
export function recallSession(session, selections, config, windowOptions) {
  const hasSeek = windowOptions !== undefined && windowOptions !== null
    && (windowOptions.query !== undefined || windowOptions.offset !== undefined);
  if (hasSeek) return recallSessionSeek(session, selections, config, windowOptions);
  const maxRecallTokens = config.maxRecallTokens;
  const requested = expandSelections(selections);
  const entries = [];
  const seqs = [];
  let budget = maxRecallTokens;
  let truncated = false;
  let missing = 0;
  let skipped = 0;
  for (let index = 0; index < requested.length; index += 1) {
    const seq = requested[index];
    if (budget <= 0) {
      skipped = requested.length - index;
      truncated = true;
      break;
    }
    const event = sessionEventAt(session, seq);
    if (event === undefined || event.seq !== seq) {
      missing += 1;
      entries.push({ seq, text: `[seq ${seq}: not found in this session]` });
      continue;
    }
    const message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(event) : null;
    const body = message !== null
      ? `[seq ${seq}: ${message.role}]\n${projectMessageText(message)}`
      : `[seq ${seq}: ${event.type}]\n${JSON.stringify(event.data ?? null).slice(0, maxRecallTokens * 4)}`;
    const kept = truncateTokens(body, budget, "recall budget");
    budget -= estimateEntryTokens(kept.text);
    if (kept.truncated) truncated = true;
    entries.push({ seq, text: kept.text, truncated: kept.truncated });
    seqs.push(seq);
  }
  if (skipped > 0) {
    entries.push({ seq: requested[requested.length - skipped], text: `[recall budget exhausted: ${skipped} further requested seq(s) not included]` });
  }
  return {
    text: entries.map((entry) => entry.text).join("\n\n"),
    entries,
    seqs,
    recalled: seqs.length,
    missing,
    skipped,
    truncated,
    tokens: entries.reduce((total, entry) => total + estimateEntryTokens(entry.text), 0)
  };
}

/** Longest literal `query` accepted by recall seek mode (UTF-16 code units). */
export const MAX_RECALL_QUERY_CHARS = 500;
/** Target character span of one seek-mode window slice. */
export const SEEK_WINDOW_CHARS = 4800;
/** Characters of context kept before a query match when it sits right after `offset`. */
const SEEK_CONTEXT_BEFORE = 200;
/** Token budget headroom reserved per entry for its `[window: ...]` trailer line. */
const TRAILER_RESERVE_TOKENS = 56;

/** Escape regex metacharacters so `query` is always a literal substring seek. */
function escapeLiteralRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Move a start offset left when it points between a surrogate pair's halves. */
function avoidSplitStart(text, index) {
  if (index > 0 && index < text.length) {
    const prev = text.charCodeAt(index - 1);
    const cur = text.charCodeAt(index);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) return index - 1;
  }
  return index;
}

/** Previous UTF-16 code-point boundary before `end` (never mid-pair). */
function prevCodePointBoundary(text, end) {
  if (end > 1) {
    const last = text.charCodeAt(end - 1);
    const before = text.charCodeAt(end - 2);
    if (last >= 0xdc00 && last <= 0xdfff && before >= 0xd800 && before <= 0xdbff) return end - 2;
  }
  return end - 1;
}

/**
 * Validate and normalize seek options shared by the `recall` tool and direct
 * `recallSession` callers.
 * @param windowOptions - optional `{ query?, offset? }`.
 * @returns `{ query: string|undefined, offset: number }`.
 */
export function validateRecallSeekOptions(windowOptions) {
  const rawQuery = windowOptions?.query;
  const rawOffset = windowOptions?.offset;
  if (rawQuery !== undefined) {
    if (typeof rawQuery !== "string" || rawQuery.length < 1 || rawQuery.length > MAX_RECALL_QUERY_CHARS) {
      throw new Error(`recall query must be a literal string of 1-${MAX_RECALL_QUERY_CHARS} characters`);
    }
  }
  if (rawOffset !== undefined && (!Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
    throw new Error("recall offset must be a non-negative safe integer");
  }
  return { query: rawQuery, offset: rawOffset ?? 0 };
}

/**
 * Seek/window variant of `recallSession`. Every emitted range slice is fitted
 * so `truncateTokens` returns it untouched (`truncated: false`, which skips the
 * trailing-whitespace strip and cut marker entirely), so `chars A-B` and
 * `next offset=B` describe the exact characters written between the known
 * `[seq N: role]\n` header and the `\n[window: ...]` trailer. Every entry's
 * trailer is included in `estimateEntryTokens` budget accounting.
 */
function recallSessionSeek(session, selections, config, windowOptions) {
  const { query, offset } = validateRecallSeekOptions(windowOptions);
  const maxRecallTokens = config.maxRecallTokens;
  const requested = expandSelections(selections);
  const entries = [];
  const seqs = [];
  let budget = maxRecallTokens;
  let truncated = false;
  let missing = 0;
  let skipped = 0;
  let budgetNotice = "";

  for (let index = 0; index < requested.length; index += 1) {
    const seq = requested[index];
    const event = sessionEventAt(session, seq);
    if (event === undefined || event.seq !== seq) {
      missing += 1;
      const missingText = `[seq ${seq}: not found in this session]`;
      const missingCost = estimateEntryTokens(missingText);
      if (missingCost > budget) {
        skipped = requested.length - index;
        truncated = true;
        break;
      }
      budget -= missingCost;
      entries.push({ seq, text: missingText });
      continue;
    }
    if (budget <= 0) {
      skipped = requested.length - index;
      truncated = true;
      break;
    }

    const message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(event) : null;
    const header = message !== null ? `[seq ${seq}: ${message.role}]\n` : `[seq ${seq}: ${event.type}]\n`;
    const full = message !== null ? projectMessageText(message) : (JSON.stringify(event.data ?? null) ?? "");
    const length = full.length;
    const startOffset = avoidSplitStart(full, Math.min(offset, length));

    let candidateText;
    let entryTruncated = false;
    let resultTruncated = false;
    let seqIncluded = true;
    let budgetStalled = false;

    if (query !== undefined) {
      const literalPattern = new RegExp(escapeLiteralRegExp(query), "iu");
      const found = literalPattern.exec(full.slice(startOffset));
      if (found === null) {
        candidateText = `${header}[window: seq ${seq} query not found from char ${startOffset} of ${length}; next offset=${length}]`;
        seqIncluded = false;
      } else {
        const matchStart = startOffset + found.index;
        const matchEnd = matchStart + found[0].length;
        const winStart = Math.max(startOffset, matchStart - SEEK_CONTEXT_BEFORE);
        const targetEnd = Math.min(length, Math.max(matchEnd, winStart + SEEK_WINDOW_CHARS));
        const rangeEnd = fitWindowEnd(winStart, targetEnd, full, (end) => renderSeekRangeEntry(seq, header, full, length, winStart, end, matchStart, matchEnd), budget, entryBudgetFor(budget));
        budgetStalled = rangeEnd <= winStart;
        candidateText = budgetStalled ? "" : renderSeekRangeEntry(seq, header, full, length, winStart, rangeEnd, matchStart, matchEnd);
        entryTruncated = rangeEnd < length;
        resultTruncated = rangeEnd < length;
      }
    } else if (startOffset >= length) {
      candidateText = `${header}[window: seq ${seq} offset ${offset} at/past end of message of ${length} chars; next offset=${length}]`;
      seqIncluded = false;
    } else {
      const winStart = startOffset;
      const targetEnd = Math.min(length, winStart + SEEK_WINDOW_CHARS);
      const rangeEnd = fitWindowEnd(winStart, targetEnd, full, (end) => renderSeekRangeEntry(seq, header, full, length, winStart, end, null, null), budget, entryBudgetFor(budget));
      budgetStalled = rangeEnd <= winStart;
      candidateText = budgetStalled ? "" : renderSeekRangeEntry(seq, header, full, length, winStart, rangeEnd, null, null);
      entryTruncated = rangeEnd < length;
      resultTruncated = rangeEnd < length;
    }

    if (budgetStalled) {
      skipped = requested.length - index;
      truncated = true;
      break;
    }
    const cost = estimateEntryTokens(candidateText);
    if (cost > budget) {
      skipped = requested.length - index;
      truncated = true;
      break;
    }
    budget -= cost;
    entries.push({ seq, text: candidateText, truncated: entryTruncated });
    if (seqIncluded) seqs.push(seq);
    if (resultTruncated) truncated = true;
  }

  if (skipped > 0) {
    const notice = `[recall budget exhausted: ${skipped} further requested seq(s) not included]`;
    const noticeCost = estimateEntryTokens(notice);
    if (noticeCost <= budget) {
      budget -= noticeCost;
      budgetNotice = notice;
    }
  }
  const tokens = entries.reduce((total, entry) => total + estimateEntryTokens(entry.text), 0)
    + (budgetNotice !== "" ? estimateEntryTokens(budgetNotice) : 0);
  return {
    text: [...entries.map((entry) => entry.text), ...(budgetNotice !== "" ? [budgetNotice] : [])].join("\n\n"),
    entries,
    seqs,
    recalled: seqs.length,
    missing,
    skipped,
    truncated,
    tokens
  };
}

function entryBudgetFor(budget) {
  return Math.max(1, budget - TRAILER_RESERVE_TOKENS);
}

function renderSeekRangeEntry(seq, header, full, length, start, end, matchStart, matchEnd) {
  const matchNote = matchStart !== null ? ` (query match at chars ${matchStart}-${matchEnd})` : "";
  const endNote = end >= length ? " (end of message)" : "";
  return `${header}${full.slice(start, end)}\n[window: seq ${seq} chars ${start}-${end} of ${length}${matchNote}${endNote}; next offset=${end}]`;
}

/**
 * Largest `end` in `[winStart, targetEnd]` whose rendered entry survives
 * `truncateTokens` untouched and fits `budget` including its trailer.
 * Surrogate-safe on `end`; falls back to `winStart` (empty slice, emitted as a
 * non-range receipt by the caller) when even one character cannot fit.
 */
function fitWindowEnd(winStart, targetEnd, full, renderEntry, budget, entryBudget) {
  const fits = (end) => {
    if (end <= winStart) return false;
    const entryText = renderEntry(end);
    if (truncateTokens(entryText, entryBudget, "recall budget").truncated) return false;
    return estimateEntryTokens(entryText) <= budget;
  };
  let lo = winStart;
  let hi = targetEnd;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  let cur = lo;
  if (cur > winStart) {
    const prev = full.charCodeAt(cur - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cur -= 1;
  }
  while (cur > winStart && !fits(cur)) cur = prevCodePointBoundary(full, cur);
  return cur;
}

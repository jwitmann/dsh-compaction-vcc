/**
 * Keyword/regex search over the durable session log for `dsh-compaction-vcc`.
 *
 * The retrieval counterpart of the VCC-style compiler's `--grep` view: the
 * append-only session log is the full transcript, so this module scans every
 * event's projected content and returns the matching events with their
 * `(seq N)` pointers. An agent (or the `/recall` command) can then call
 * `recall` with any pointer to restore the exact original tokens.
 *
 * Short hit lines are rendered verbatim; single lines longer than
 * {@link SEARCH_LONG_LINE_CHARS} render a bounded window around their first
 * match (with char offsets into the sanitized line) so a match deep inside a
 * minified blob or base64 run is actually shown instead of being cut away by
 * the shared `maxRecallTokens` budget. Output is bounded by that budget and
 * the per-hit line cap; footer guidance stays honest whenever output was
 * windowed or budget-cut.
 *
 * @module dsh-compaction-vcc/search
 */
import { estimateEntryTokens, sanitize, truncateTokens } from "./compiler.js";
import { projectMessageText } from "./recall.js";
import { sessionEventAt, sessionEvents } from "./session-compat.js";

/** Default cap on the number of matching events shown in one result. */
export const DEFAULT_MAX_SEARCH_HITS = 50;
/** Default cap on shown matching lines per hit event. */
export const MAX_LINES_PER_HIT = 10;
/** Lines longer than this many chars render a match-centered window. */
export const SEARCH_LONG_LINE_CHARS = 800;
/** Characters of context before a long-line match's start in its window. */
const SEARCH_WINDOW_BEFORE = 200;
/** Target character span of one long-line window. */
const SEARCH_WINDOW_SPAN = 500;
/** Matches longer than this anchor the window near match end (where suffix literals sit). */
const SEARCH_WIDE_MATCH_CHARS = 300;

function avoidSplitStart(text, index) {
  if (index > 0 && index < text.length) {
    const prev = text.charCodeAt(index - 1);
    const cur = text.charCodeAt(index);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) return index - 1;
  }
  return index;
}

function avoidSplitEnd(text, index) {
  if (index > 0 && index < text.length) {
    const prev = text.charCodeAt(index - 1);
    const cur = text.charCodeAt(index);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) return index + 1;
  }
  return index;
}

/**
 * Render a bounded, surrogate-safe window around one match on a long sanitized
 * line using its exact match start index and length (never `indexOf(pattern.source)`
 * and never re-matching relabeled text).
 */
function windowLongLine(cleanLine, anchorIndex, matchLength) {
  // For wide/greedy spans (e.g. `a.*NEEDLE`), the specific literal usually sits at
  // the END of the match; place window end 120 chars past match end so both the
  // match tail and following context stay visible. Narrow matches anchor on start.
  const wide = matchLength > SEARCH_WIDE_MATCH_CHARS;
  const maxStart = Math.max(0, cleanLine.length - SEARCH_WINDOW_SPAN);
  const desiredStart = wide ? anchorIndex + matchLength + 120 - SEARCH_WINDOW_SPAN : anchorIndex - SEARCH_WINDOW_BEFORE;
  const rawStart = Math.min(maxStart, Math.max(0, desiredStart));
  const start = avoidSplitStart(cleanLine, rawStart);
  const end = avoidSplitEnd(cleanLine, Math.min(cleanLine.length, rawStart + SEARCH_WINDOW_SPAN));
  return `${start > 0 ? "…" : ""}${cleanLine.slice(start, end)}${end < cleanLine.length ? "…" : ""} [chars ${start}-${end} of ${cleanLine.length}]`;
}

/** A search pattern that cannot be compiled into a regular expression. */
export class InvalidSearchPatternError extends Error {
  /**
   * @param source - the raw pattern the user supplied.
   * @param reason - the regex compiler's message.
   */
  constructor(source, reason) {
    super(`invalid search pattern ${JSON.stringify(String(source))}: ${reason}`);
    this.source = String(source);
  }
}

/**
 * Compile one search pattern: case-insensitive, Unicode-aware, treated as a
 * regular expression (VCC `--grep` semantics) so keywords work as-is and
 * regexes work when escaped.
 * @param source - raw pattern text.
 * @returns the compiled pattern.
 * @throws InvalidSearchPatternError when empty or not compilable.
 */
export function compileSearchPattern(source) {
  const trimmed = String(source ?? "").trim();
  if (trimmed.length === 0) throw new InvalidSearchPatternError(source, "pattern is empty");
  try {
    return new RegExp(trimmed, "iu");
  } catch (error) {
    throw new InvalidSearchPatternError(source, error instanceof Error ? error.message : String(error));
  }
}

/** One search hit: the durable seq, its kind, and the rendered matched lines. */
export function searchSession(session, patternSource, config) {
  const pattern = compileSearchPattern(patternSource);
  const maxHits = config.maxSearchHits;
  const maxTokens = config.maxRecallTokens;
  const events = sessionEvents(session);
  const hits = [];
  let totalMatches = 0;
  let budget = maxTokens;
  let truncated = false;
  let windowedShown = false;
  const positionPattern = new RegExp(pattern.source, "iu");
  for (const event of events) {
    if (event === null || event === undefined || !Number.isInteger(event.seq)) continue;
    const seq = event.seq;
    const message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(event) : null;
    const body = message !== null
      ? projectMessageText(message)
      : `[${event.type}]\n${JSON.stringify(event.data ?? null)}`;
    const lines = body.split("\n");
    const matched = [];
    for (let index = 0; index < lines.length; index += 1) {
      const match = pattern.exec(lines[index]);
      if (match === null) continue;
      const clean = sanitize(lines[index]);
      if (clean.length > SEARCH_LONG_LINE_CHARS) {
        // sanitize() only deletes characters; equal length proves clean === raw line
        // so the single-pass match index carries over without a second regex scan.
        const cleanIndex = clean.length === lines[index].length
          ? match.index
          : (positionPattern.exec(clean)?.index ?? 0);
        matched.push({ line: index + 1, text: windowLongLine(clean, cleanIndex, match[0].length), windowed: true });
      } else {
        matched.push({ line: index + 1, text: clean, windowed: false });
      }
    }
    if (matched.length === 0) continue;
    totalMatches += 1;
    if (hits.length >= maxHits || budget <= 0) {
      truncated = true;
      continue;
    }
    const header = `[seq ${seq}: ${message !== null ? message.role : event.type}]`;
    const shown = matched.slice(0, MAX_LINES_PER_HIT);
    const more = matched.length - shown.length;
    const block = [
      header,
      ...shown.map((match) => `  ${match.line}: ${match.text}`),
      ...(more > 0 ? [`  ...(${more} more matching lines in this event)`] : [])
    ].join("\n");
    const kept = truncateTokens(block, budget, "search budget");
    budget -= estimateEntryTokens(kept.text);
    if (kept.truncated) truncated = true;
    if (shown.some((match) => match.windowed)) windowedShown = true;
    hits.push({ seq, kind: message !== null ? message.role : event.type, text: kept.text });
  }
  const omitted = totalMatches - hits.length;
  const lines = [
    `[search "${pattern.source}": ${totalMatches} matching event(s)]`,
    ...hits.map((hit) => hit.text),
    ...(omitted > 0 ? [`[${omitted} more matching event(s) omitted — narrow the pattern or use recall]`] : []),
    ...(truncated ? ["[search budget exhausted; some hits were cut]"] : [])
  ];
  if (hits.length > 0) {
    lines.push(truncated || windowedShown
      ? '[some hit lines were windowed around their first match or cut by budget; call recall with type:"seq", id:"<seq>" and optional query:"<literal text>" or offset:<char offset> (follow [window:] next offset to page)]'
      : "[use recall with a (seq N) pointer to restore any hit's full original content]");
  }
  const text = lines.join("\n\n");
  return {
    pattern: pattern.source,
    totalMatches,
    hits,
    omitted,
    truncated,
    tokens: hits.reduce((total, hit) => total + estimateEntryTokens(hit.text), 0),
    text
  };
}

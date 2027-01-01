/**
 * Automatic preset takeover for `dsh-compaction-vcc`.
 *
 * Host 0.3.0+ moved compaction INSIDE each agent preset's isolated realm, so a
 * host-plane engine row can never replace a preset's summarizer row, and the
 * alias install stopped reaching presets. The official patch dialect cannot
 * target a single row inside a preset either: a preset is one declaration row
 * whose `config.plugins` is replaced wholesale, so a bundle patch has to
 * restate the whole preset and drifts on every host upgrade.
 *
 * This module takes the one path that needs no preset edits at all. When the
 * host loads this plugin, it wraps `ctx.agentPresets.register` — the method
 * every preset declaration calls while registering (the shipped presets call
 * it at startup, before plugins that merely inject other services are
 * applied). For every declaration it walks the preset's own plugin tree and
 * swaps the row that mounts the built-in summarizer (`@deepseek-ai/dsh-compaction-basic`)
 * for this engine (`dsh-compaction-vcc`). Every other row, and every other
 * field of the declaration, is left untouched. Because the declaration is the
 * live object the host just parsed from its own shipped patch files, a host
 * upgrade that adds or removes preset rows is followed automatically — nothing
 * is copied from a version we would have to keep in sync.
 *
 * What it deliberately does NOT do:
 *   - It never writes any file. The swap lives in memory for this process only.
 *   - It never changes the row `id` (the compaction group's `isolate` realms
 *     and the `version 1` preset row ids stay valid).
 *   - It leaves a row alone when it is not the shipped summarizer, is
 *     disabled, already names this engine, or carries conditions it does not
 *     recognise (`!!js` etc. stay as parsed — only `name` and `config` change).
 *   - On a host shape it does not recognise it does nothing and logs once;
 *     it never throws into preset registration.
 *
 * The swap is idempotent: a declaration already pointing at this engine is
 * returned unchanged, so a re-registration (preset reload, `acquireScope`)
 * is safe.
 *
 * @module dsh-compaction-vcc/preset-takeover
 */

/** Package name this engine ships under. */
export const ENGINE_PACKAGE = "dsh-compaction-vcc";
/** Bare name the shipped presets declare for the official summarizer row. */
export const BASIC_PACKAGE = "@deepseek-ai/dsh-compaction-basic";

/** Row ids the shipped presets use for their compaction engine. */
const ENGINE_ROW_IDS = new Set(["compaction-basic"]);

/**
 * Whether one preset row mounts the built-in summarizer engine.
 *
 * Matching is deliberately narrow: only the official package name, optionally
 * under a subpath. A row renamed to another engine, a disabled row, or a
 * non-string `name` is not ours to touch.
 *
 * @param row - a row from a preset declaration's plugin tree.
 * @returns true when this row is the shipped summarizer engine.
 */
export function isBasicEngineRow(row) {
  if (row === null || typeof row !== "object") return false;
  if (typeof row.name !== "string") return false;
  return row.name === BASIC_PACKAGE || row.name.startsWith(`${BASIC_PACKAGE}/`);
}

/**
 * Walk a preset's plugin tree in declaration order, descending into
 * `cordis:group` rows (`group: true` / `name: cordis:group`) whose `config` is
 * a nested row list — the same walk `flattenRows` in preset-check.js does.
 *
 * @param rows - top-level preset rows (or a nested list).
 * @returns every row in declaration order.
 */
export function flattenPresetRows(rows) {
  const out = [];
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const row of list) {
      if (row === null || typeof row !== "object") continue;
      out.push(row);
      if (Array.isArray(row.config)) walk(row.config);
    }
  };
  walk(rows);
  return out;
}

/**
 * Build the engine configuration a taken-over row should carry.
 *
 * The official row usually carries no configuration of its own, so the engine
 * runs on its own defaults (`auto: true`, thresholdRatio 0.5, ...). The
 * takeover therefore sets the config to `{}` rather than copying the
 * summarizer's config keys (which include settings this engine does not
 * accept, such as `headroomTokens`). Whatever the host or a profile patch set
 * on the row is deliberately dropped: the row's config belonged to a different
 * engine. A row that already names this engine keeps its config untouched.
 *
 * A deployment that wants the taken-over engine rows to start with tuned
 * options (for example the `elideCheckpointInjectedBodies` / `checkpointCap`
 * values a desktop profile previously set on each preset) can give this
 * plugin row an `engineConfig` mapping; it is shallow-cloned onto every
 * swapped row. The engine validates it at activation like any row config.
 *
 * @param engineConfig - optional plain object from the plugin row's config.
 * @returns a fresh config object for the swapped row.
 */
export function takeoverConfig(engineConfig) {
  return isPlainRecord(engineConfig) ? { ...engineConfig } : {};
}

/**
 * Read this plugin row's supported options from the Cordis entry config.
 *
 * Only `engineConfig` is recognised today; anything else is ignored (the host
 * may pass schema-normalised extras such as injected empty arrays).
 *
 * @param config - the plugin row config, or undefined.
 * @returns `{ engineConfig }` where engineConfig is a plain object or undefined.
 */
export function resolveTakeoverOptions(config) {
  if (!isPlainRecord(config)) return { engineConfig: undefined };
  return { engineConfig: isPlainRecord(config.engineConfig) ? config.engineConfig : undefined };
}

/** True for a non-null non-array object. */
function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Swap every built-in summarizer row in one preset declaration for this engine.
 *
 * Mutates `definition.plugins` in place (the registry receives the same
 * object) and returns what was changed. Only `name` and `config` of the
 * matched row are written; the row `id`, its position, `group`/`isolate`
 * fields and every sibling row are preserved.
 *
 * @param definition - a preset declaration `{ id, plugins, ... }`.
 * @param engineConfig - optional config copied onto each swapped row.
 * @returns `{ presetId, swapped }` where `swapped` counts rows changed.
 */
export function takeOverPreset(definition, engineConfig) {
  if (definition === null || typeof definition !== "object") return { presetId: "", swapped: 0 };
  const presetId = typeof definition.id === "string" ? definition.id : "";
  let swapped = 0;
  for (const row of flattenPresetRows(definition.plugins)) {
    if (!isBasicEngineRow(row)) continue;
    if (row.disabled === true) continue;
    // Already ours: leave its config alone (the idempotent branch).
    if (row.name === ENGINE_PACKAGE) continue;
    row.name = ENGINE_PACKAGE;
    row.config = takeoverConfig(engineConfig);
    swapped += 1;
  }
  return { presetId, swapped };
}

/**
 * Wrap `ctx.agentPresets.register` so every preset declaration is taken over
 * on its way in.
 *
 * The wrap is installed synchronously in `apply` (the plugin injects
 * `agentPresets`, so it runs as soon as the registry exists and, as measured on
 * host 0.4.1-alpha.1, before the shipped preset rows register). It is
 * defensive: any failure inside the swap is caught and logged once, and the
 * original `register` is still called with the untouched definition.
 *
 * @param ctx - plugin context with `agentPresets`.
 * @param logger - logger with `warn`/`info` (may be undefined in tests).
 * @param engineConfig - optional config copied onto each swapped row.
 * @returns a disposer restoring the original method, or undefined when the
 *   host has no preset registry.
 */
export function installPresetTakeover(ctx, logger, engineConfig) {
  const registry = ctx?.agentPresets;
  if (registry === undefined || registry === null) return undefined;
  if (typeof registry.register !== "function") return undefined;
  // Already wrapped (double mount in one process): do not wrap twice.
  if (registry[TAKEOVER_FLAG] === true) return undefined;

  const original = registry.register;
  let warned = false;
  const warnOnce = (message) => {
    if (warned) return;
    warned = true;
    try { logger?.warn?.("compaction-vcc: preset takeover: " + message); } catch { /* logging must never break the wrap */ }
  };

  const wrapped = async function registerWithTakeover(definition) {
    let result;
    try {
      result = takeOverPreset(definition, engineConfig);
      if (result.swapped > 0 && typeof logger?.info === "function") {
        logger.info(`compaction-vcc: preset takeover: preset "${result.presetId}" now mounts ${ENGINE_PACKAGE} (${result.swapped} engine row(s) swapped)`);
      }
    } catch (error) {
      warnOnce(`could not inspect preset "${definition?.id ?? "?"}" (${error instanceof Error ? error.message : String(error)}); it keeps its declared engine`);
    }
    return original.call(this, definition);
  };
  try {
    registry.register = wrapped;
    registry[TAKEOVER_FLAG] = true;
  } catch (error) {
    warnOnce(`host refused to wrap agentPresets.register (${error instanceof Error ? error.message : String(error)}); presets keep their declared engine`);
    return undefined;
  }
  return () => {
    try {
      if (registry.register === wrapped) registry.register = original;
      delete registry[TAKEOVER_FLAG];
    } catch { /* disposal must never throw */ }
  };
}

/** Internal marker for a wrapped registry (non-enumerable in practice). */
const TAKEOVER_FLAG = Symbol.for("dsh-compaction-vcc.presetTakeover");

/**
 * Cordis plugin entry: take over every agent preset's compaction engine at
 * declaration time.
 *
 * This row is inserted by the bundle patch and injects only `agentPresets`, so
 * the host applies it as soon as the preset registry exists — before the
 * shipped preset declarations register (measured on 0.4.1-alpha.1: the wrap
 * sees ptc, chat, standard and minimal). It installs no services and writes
 * no files.
 *
 * Its optional row config accepts `engineConfig` (a mapping copied onto each
 * swapped engine row); everything else is ignored.
 */
export const name = "compaction-vcc-preset-takeover";
export const inject = ["agentPresets"];

/** Plugin apply: install the register wrap once for this process. */
export function apply(ctx, config) {
  const options = resolveTakeoverOptions(config);
  installPresetTakeover(ctx, ctx?.logger, options.engineConfig);
}

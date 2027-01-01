/**
 * Automatic preset-takeover types.
 *
 * The bundle patch mounts this module as a plugin row; when the host loads it
 * (it injects only `agentPresets`), it wraps `agentPresets.register` and swaps
 * each preset's built-in summarizer engine row for this package, in memory,
 * at declaration time. No file is written and no other row is touched.
 *
 * @module dsh-compaction-vcc/preset-takeover
 */

/** Package name this engine ships under. */
export declare const ENGINE_PACKAGE: "dsh-compaction-vcc";
/** Bare name the shipped presets declare for the official summarizer row. */
export declare const BASIC_PACKAGE: "@deepseek-ai/dsh-compaction-basic";

/** One row from a preset declaration's plugin tree. */
export interface PresetRow {
  id?: string;
  name?: unknown;
  config?: unknown;
  disabled?: boolean;
  group?: boolean;
  [key: string]: unknown;
}

/** A preset declaration as `agentPresets.register` receives it. */
export interface PresetDefinitionLike {
  id: string;
  plugins?: PresetRow[];
  [key: string]: unknown;
}

/** Whether one row mounts the built-in summarizer engine. */
export declare function isBasicEngineRow(row: unknown): boolean;

/** Flatten a preset plugin tree in declaration order (descends into groups). */
export declare function flattenPresetRows(rows: unknown): PresetRow[];

/** Configuration a taken-over row carries: shallow clone of `engineConfig` when it is a plain object, else `{}` (engine defaults). */
export declare function takeoverConfig(engineConfig?: unknown): Record<string, unknown>;

/** Read the plugin row options (`engineConfig`) from a row config. */
export declare function resolveTakeoverOptions(config?: unknown): { engineConfig: Record<string, unknown> | undefined };

/**
 * Swap every built-in summarizer row in one preset declaration for this
 * engine, in place. Returns how many rows were changed.
 */
export declare function takeOverPreset(definition: PresetDefinitionLike | undefined, engineConfig?: unknown): { presetId: string; swapped: number };

/**
 * Wrap `ctx.agentPresets.register` so every preset declaration is taken over
 * on its way in. Returns a disposer restoring the original method, or
 * undefined when the host has no preset registry.
 */
export declare function installPresetTakeover(ctx: unknown, logger?: { warn?: (message: string) => void; info?: (message: string) => void }, engineConfig?: unknown): (() => void) | undefined;

/** Cordis plugin metadata. */
export declare const name: "compaction-vcc-preset-takeover";
export declare const inject: ["agentPresets"];
/** Plugin apply. */
export declare function apply(ctx: unknown, config?: unknown): void;

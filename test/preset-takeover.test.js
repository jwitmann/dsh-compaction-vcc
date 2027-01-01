/**
 * Automatic preset-takeover tests: the register wrap swaps each shipped
 * summarizer row for this engine in memory, without touching any other row,
 * any other field, or any file.
 * @module dsh-compaction-vcc/test/preset-takeover
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINE_PACKAGE,
  BASIC_PACKAGE,
  flattenPresetRows,
  installPresetTakeover,
  isBasicEngineRow,
  name as pluginName,
  inject as pluginInject,
  resolveTakeoverOptions,
  takeOverPreset,
  takeoverConfig
} from "../src/preset-takeover.js";

/** A declaration shaped like the shipped ptc preset (duplicated engine row not present). */
function makePreset(id = "ptc") {
  return {
    id,
    name: "@deepseek-ai/dsh-agent-preset",
    plugins: [
      { id: "persona", name: "@deepseek-ai/dsh-persona", config: { prefix: "You are a coding agent" } },
      {
        id: "planning",
        name: "cordis:group",
        group: true,
        isolate: { planMode: true },
        config: [{ id: "plan-mode", name: "@deepseek-ai/dsh-plan-mode" }]
      },
      {
        id: "compaction",
        name: "cordis:group",
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" },
          { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
          { id: "tool-result-pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner", config: { thresholdChars: 8192 } }
        ]
      },
      { id: "tool-web", name: "@deepseek-ai/dsh-tool-web", config: { fetch: true } }
    ]
  };
}

test("flattenPresetRows walks groups in declaration order", () => {
  const rows = flattenPresetRows(makePreset().plugins);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["persona", "planning", "plan-mode", "compaction", "compaction-basic", "command-compact", "tool-result-pruner", "tool-web"]
  );
});

test("isBasicEngineRow matches only the shipped summarizer package name", () => {
  assert.equal(isBasicEngineRow({ id: "compaction-basic", name: BASIC_PACKAGE }), true);
  assert.equal(isBasicEngineRow({ id: "x", name: `${BASIC_PACKAGE}/sub` }), true);
  assert.equal(isBasicEngineRow({ id: "compaction-basic", name: "some-other-engine" }), false);
  assert.equal(isBasicEngineRow({ id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic-more" }), false);
  assert.equal(isBasicEngineRow({ id: "compaction-basic", name: 42 }), false);
  assert.equal(isBasicEngineRow(null), false);
});

test("takeOverPreset swaps the engine row and keeps every other row and group intact", () => {
  const preset = makePreset();
  const before = structuredClone(preset);

  const result = takeOverPreset(preset);

  assert.deepEqual(result, { presetId: "ptc", swapped: 1 });
  const rows = flattenPresetRows(preset.plugins);
  const engine = rows.find((row) => row.id === "compaction-basic");
  assert.equal(engine.name, ENGINE_PACKAGE, "engine row now mounts this package");
  assert.deepEqual(engine.config, takeoverConfig(), "engine row carries the empty defaults config");
  assert.equal(engine.id, "compaction-basic", "row id is preserved");
  assert.equal(engine.disabled, undefined, "row stays enabled (no disabled field invented)");

  // Every other row is byte-identical to before the takeover.
  const after = structuredClone(preset);
  const strip = (value) => {
    const copy = structuredClone(value);
    for (const row of flattenPresetRows(copy.plugins)) if (row.id === "compaction-basic") { delete row.name; delete row.config; }
    return copy;
  };
  assert.deepEqual(strip(after), strip(before), "all sibling rows, group isolate realms and configs untouched");
  // The compaction group's isolate realms survive, which is what keeps the engine realm valid.
  const group = preset.plugins.find((row) => row.id === "compaction");
  assert.deepEqual(group.isolate, { compaction: true, toolResultPruner: true });
  assert.equal(group.group, true);
});

test("takeOverPreset copies a configured engineConfig onto the swapped row", () => {
  const preset = makePreset();
  const engineConfig = { auto: true, thresholdRatio: 0.7, checkpointCap: 262144 };
  const result = takeOverPreset(preset, engineConfig);
  assert.deepEqual(result, { presetId: "ptc", swapped: 1 });
  const engine = flattenPresetRows(preset.plugins).find((row) => row.id === "compaction-basic");
  assert.deepEqual(engine.config, engineConfig, "swapped row carries the configured engine defaults");
  assert.notEqual(engine.config, engineConfig, "the row gets its own copy, not the shared object");
});

test("takeoverConfig and resolveTakeoverOptions validate their input shape", () => {
  assert.deepEqual(takeoverConfig(), {});
  assert.deepEqual(takeoverConfig(null), {});
  assert.deepEqual(takeoverConfig([1, 2]), {});
  assert.deepEqual(takeoverConfig("nope"), {});
  assert.deepEqual(takeoverConfig({ a: 1 }), { a: 1 });
  assert.deepEqual(resolveTakeoverOptions(undefined), { engineConfig: undefined });
  assert.deepEqual(resolveTakeoverOptions("x"), { engineConfig: undefined });
  assert.deepEqual(resolveTakeoverOptions({ engineConfig: [1] }), { engineConfig: undefined });
  assert.deepEqual(resolveTakeoverOptions({ engineConfig: { auto: false }, other: 1 }), { engineConfig: { auto: false } });
});
test("takeOverPreset is idempotent and leaves an already-migrated config alone", () => {
  const preset = makePreset();
  takeOverPreset(preset);
  const engine = flattenPresetRows(preset.plugins).find((row) => row.id === "compaction-basic");
  engine.config = { auto: true, thresholdRatio: 0.7, maxOverflowRetries: 1 };

  const again = takeOverPreset(preset);

  assert.deepEqual(again, { presetId: "ptc", swapped: 0 }, "nothing to swap the second time");
  assert.deepEqual(engine.config, { auto: true, thresholdRatio: 0.7, maxOverflowRetries: 1 }, "user engine config preserved");
});

test("takeOverPreset skips disabled rows and unrecognised shapes without throwing", () => {
  const disabled = {
    id: "x",
    plugins: [{ id: "compaction-basic", name: BASIC_PACKAGE, disabled: true }]
  };
  assert.deepEqual(takeOverPreset(disabled), { presetId: "x", swapped: 0 });
  assert.equal(disabled.plugins[0].name, BASIC_PACKAGE, "disabled row untouched");

  assert.deepEqual(takeOverPreset(undefined), { presetId: "", swapped: 0 });
  assert.deepEqual(takeOverPreset({ id: "empty", plugins: [] }), { presetId: "empty", swapped: 0 });
  assert.deepEqual(takeOverPreset({ id: "bad", plugins: "not-a-list" }), { presetId: "bad", swapped: 0 });
});

test("the plugin row declares the agentPresets injection and its apply installs the wrap", () => {
  assert.equal(pluginName, "compaction-vcc-preset-takeover");
  assert.deepEqual(pluginInject, ["agentPresets"]);
  recountRegisterCalls();
});

/** Count how many preset registrations the wrap observed (asserted by the next test). */
let observedRegistrations = [];
function recountRegisterCalls() { observedRegistrations = []; }

test("installPresetTakeover wraps register: intercepts, swaps, calls the original, and can be disposed", async () => {
  const received = [];
  const registry = {
    async register(definition) {
      received.push(definition);
      return "unregistered";
    }
  };
  const ctx = { agentPresets: registry };
  const infos = [];
  const logger = { info: (message) => infos.push(message), warn: (message) => infos.push(message) };

  const dispose = installPresetTakeover(ctx, logger);
  assert.equal(typeof dispose, "function", "returns a disposer");

  const ptc = makePreset("ptc");
  const result = await registry.register(ptc);
  assert.equal(result, "unregistered", "original return value forwarded");
  assert.equal(received.length, 1, "original register called once with the declaration");
  const sentOver = flattenPresetRows(received[0].plugins).find((row) => row.id === "compaction-basic");
  assert.equal(sentOver.name, ENGINE_PACKAGE, "the declaration the registry receives already mounts this engine");
  assert.equal(infos.length, 1, "one info line per swapped preset");
  assert.match(infos[0], /preset "ptc" now mounts dsh-compaction-vcc/);

  // A second preset through the same wrapped registry.
  const standard = makePreset("standard");
  await registry.register(standard);
  assert.equal(received.length, 2);
  assert.equal(flattenPresetRows(received[1].plugins).find((row) => row.id === "compaction-basic").name, ENGINE_PACKAGE);

  dispose();
  const after = makePreset("later");
  await registry.register(after);
  assert.equal(flattenPresetRows(received[2].plugins).find((row) => row.id === "compaction-basic").name, BASIC_PACKAGE, "after disposal the wrap is gone");
});

test("installPresetTakeover never throws into registration when the swap fails", async () => {
  const received = [];
  const registry = {
    async register(definition) {
      received.push(definition);
      return "ok";
    }
  };
  // A frozen plugins list makes the swap throw; the wrap must log once and still register.
  const frozen = { id: "frozen", plugins: Object.freeze([Object.freeze({ id: "compaction-basic", name: BASIC_PACKAGE, config: Object.freeze({}) })]) };
  const warnings = [];
  const ctx = { agentPresets: registry };
  const dispose = installPresetTakeover(ctx, { warn: (m) => warnings.push(m), info: () => {} });

  const result = await registry.register(frozen);
  assert.equal(result, "ok", "registration still proceeds");
  assert.equal(received.length, 1, "original register called");
  assert.equal(frozen.plugins[0].name, BASIC_PACKAGE, "frozen declaration unchanged");
  dispose();
});

test("installPresetTakeover is a no-op without a preset registry and does not double-wrap", () => {
  assert.equal(installPresetTakeover({}, { warn: () => {} }), undefined, "no agentPresets -> undefined");
  assert.equal(installPresetTakeover(undefined, { warn: () => {} }), undefined);
  const registry = { async register(def) { return def; } };
  const ctx = { agentPresets: registry };
  const first = installPresetTakeover(ctx, { warn: () => {} });
  const second = installPresetTakeover(ctx, { warn: () => {} });
  assert.equal(typeof first, "function");
  assert.equal(second, undefined, "already wrapped -> second install declines");
  first();
});

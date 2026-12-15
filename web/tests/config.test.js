// Replays tests/golden/config.json (written by the real Python schema: tests/gen_config_golden.py).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseConfig, dumpConfig, validateConfig, ConfigError, getPluginByUri } from "../src/core/config.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const golden = JSON.parse(readFileSync(process.env.CONFIG_GOLDEN || root + "tests/golden/config.json", "utf8"));
const textOf = (c) => (c.file ? readFileSync(root + c.file, "utf8") : c.text);

for (const c of golden.cases) {
  test(`config: ${c.name}`, () => {
    const text = textOf(c), exp = c.expected;
    if (exp.error === "toml") return assert.throws(() => parseConfig(text), (e) => !(e instanceof ConfigError));
    if (exp.error === "schema") return assert.throws(() => parseConfig(text), (e) => e instanceof ConfigError && e.path === exp.loc);
    const cfg = parseConfig(text);
    assert.deepEqual(cfg, exp.config);                         // same value, same key order for the dump
    assert.equal(dumpConfig(cfg), exp.toml);                   // the text Config.to_toml() writes
    assert.deepEqual(parseConfig(dumpConfig(cfg)), cfg);       // and it reads back
  });
}

test("validateConfig takes parsed JSON (what the router / the config endpoint sends)", () => {
  const cfg = validateConfig({ rack: { routing_mode: "patchbay" }, plugins: [{ name: "G", uri: "u", join_inputs: true }] });
  assert.equal(cfg.rack.routing_mode, "patchbay");
  assert.equal(cfg.rack.filter_gui_controls, true);
  assert.equal(getPluginByUri(cfg, "u").join_inputs, true);
  assert.equal(getPluginByUri(cfg, "x"), undefined);
  assert.throws(() => validateConfig([]), ConfigError);
});

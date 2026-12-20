import test from "node:test";
import assert from "node:assert/strict";
import { diffConfig, describeChanges, outsideWhitelist, pluginFromInstalled } from "../src/core/config-edit.ts";
import { validateConfig } from "../src/core/config.ts";

const plugin = (name, extra = {}) => ({ name, uri: `u:${name}`, category: ["x"], disable_ports: [], join_inputs: false, join_outputs: false, ...extra });
const cfg = () => validateConfig({ hardware: { disable_ports: [], join_inputs: false, join_outputs: false }, rack: { routing_mode: "hard_bypass", filter_gui_controls: true }, plugins: [plugin("A"), plugin("B", { disable_ports: ["out"] })] });

test("no change, no commands", () => {
  assert.deepEqual(diffConfig(cfg(), cfg()), []);
  assert.deepEqual(describeChanges(cfg(), cfg()), []);
});

test("commands in sending order, only the fields that differ", () => {
  const base = cfg(), d = cfg();
  d.rack.routing_mode = "patchbay";
  d.hardware.disable_ports = ["capture_2"]; d.hardware.join_inputs = true;
  d.plugins = d.plugins.filter((p) => p.name !== "A");
  d.plugins.push(plugin("C"));
  d.plugins.find((p) => p.name === "B").join_outputs = true;
  assert.deepEqual(diffConfig(base, d), [
    { cmd: "config_set", rack: { routing_mode: "patchbay" } },
    { cmd: "config_set", hardware: { disable_ports: ["capture_2"], join_inputs: true } },
    { cmd: "plugin_deny", uri: "u:A" },
    { cmd: "plugin_allow", plugin: plugin("C") },
    { cmd: "plugin_set", uri: "u:B", fields: { join_outputs: true } },
  ]);
  const lines = describeChanges(base, d).map((c) => c.key);
  assert.deepEqual(lines, ["rack.routing_mode", "hardware.disable_ports", "hardware.join_inputs", "plugins -= A", "plugins += C", "B.join_outputs"]);
});

test("the order of switched-off ports does not count", () => {
  const base = cfg(), d = cfg();
  base.hardware.disable_ports = ["a", "b"]; d.hardware.disable_ports = ["b", "a"];
  assert.deepEqual(diffConfig(base, d), []);
});

test("a port switched off and on again in the draft is no change", () => {
  const base = cfg(), d = cfg();
  d.plugins[0].disable_ports = ["in"]; d.plugins[0].disable_ports = [];
  assert.deepEqual(diffConfig(base, d), []);
});

test("every command the diff makes passes the host's validation (the same schema)", () => {
  const base = cfg(), d = cfg();
  d.plugins.push(plugin("C", { category: ["Reverb"] }));
  for (const c of diffConfig(base, d)) if (c.cmd === "plugin_allow") validateConfig({ hardware: {}, rack: {}, plugins: [c.plugin] });
});

test("installed plugins outside the whitelist, and the entry made for one", () => {
  const installed = [{ uri: "u:A", name: "A" }, { uri: "u:Z", name: "Zed", brand: "Z", category: ["Reverb"] }, { uri: "u:M", name: "Mod", category: "Filter" }, { name: "no uri" }];
  assert.deepEqual(outsideWhitelist(installed, cfg()).map((e) => e.uri), ["u:M", "u:Z"]);
  assert.deepEqual(pluginFromInstalled(installed[1]), { name: "Zed", uri: "u:Z", category: ["Reverb"], disable_ports: [], join_inputs: false, join_outputs: false });
  assert.deepEqual(pluginFromInstalled(installed[2]).category, ["Filter"]);
  assert.throws(() => pluginFromInstalled(installed[3]));
});

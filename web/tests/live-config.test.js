// Hardware and plugin settings apply at once (docs/router-settings-panel.md, decision 8.1 / 8.2). The Python router read them once, so the
// golden replay (node-config-service.test.js) hides this; here the same scenario is replayed up to the first hardware change and the
// change is sent to a service that does refresh the engine.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness } from "./engine-harness.js";
import { createConfigService } from "../src/node/config-service.ts";

const golden = JSON.parse(readFileSync(new URL("./golden/", import.meta.url).pathname + "wsserver.json", "utf8"));

async function setup(upTo) {
  const sc = golden.scenarios.find((s) => s.name === "config commands");
  const cwd = process.cwd(), tmp = mkdtempSync(join(tmpdir(), "livecfg-"));
  process.chdir(tmp);
  for (const [rel, text] of Object.entries(sc.files)) { mkdirSync(join(tmp, rel, ".."), { recursive: true }); writeFileSync(join(tmp, rel), text); }
  const h = createHarness({ config: sc.config, mode: "manager" }, golden, { echo: true });
  await h.rack.init();
  const hidden = new Proxy(h.rack, { get: (t, k) => (k === "refreshConfig" ? undefined : t[k]) });
  const old = createConfigService({ rack: hidden, configPath: sc.config_path, defaultConfigPath: "/nonexistent/config_example.toml" });
  const live = createConfigService({ rack: h.rack, configPath: sc.config_path, defaultConfigPath: "/nonexistent/config_example.toml" });
  for (const [i, step] of sc.steps.entries()) {
    if (i >= upTo) break;
    await h.clock.advanceTo(step.t);
    if (step.op === "open") h.openSocket();
    else if (step.op === "mod") h.ws(step.ws);
    else if (step.op === "call") await h.call(step.call[0], ...step.call.slice(1));
    else if (step.op === "connect") old.connect();
    else if (step.op === "send") { try { old.handle(step.raw); } catch { /* a protocol crash ends that client only */ } }
    await h.settle();
  }
  return { sc, h, live, done: () => { process.chdir(cwd); rmSync(tmp, { recursive: true, force: true }); } };
}

test("a hardware change (a port switched off, join inputs on) re-routes at once", async () => {
  const sc0 = golden.scenarios.find((s) => s.name === "config commands");
  const k = sc0.steps.findIndex((s) => s.op === "send" && s.raw.includes('"hardware"'));
  assert.ok(k > 0);
  const { sc, h, live, done } = await setup(k);
  try {
    const before = h.commands.length;
    const step = sc.steps[k];
    live.handle(step.raw);
    await h.settle();
    const cmds = h.commands.slice(before).map((c) => c.slice(1));
    assert.ok(cmds.length > 0, "the graph is re-routed");
    assert.ok(!h.rack.inputSlot.audioPorts.includes("capture_2"), "capture_2 left the input slot");
    assert.equal(h.rack.inputSlot.joinPorts, true);
    // the same change again: nothing to do
    const n = h.commands.length;
    live.handle(step.raw); await h.settle();
    assert.equal(h.commands.length, n);
  } finally { done(); }
});

test("a port switched off and back on is restored from the announced hardware ports", async () => {
  const sc0 = golden.scenarios.find((s) => s.name === "config commands");
  const k = sc0.steps.findIndex((s) => s.op === "send" && s.raw.includes('"hardware"'));
  const { h, live, done } = await setup(k);
  try {
    const orig = [...h.rack.inputSlot.audioPorts];
    live.handle('{"cmd": "config_set", "hardware": {"disable_ports": ["capture_2"]}}'); await h.settle();
    assert.ok(!h.rack.inputSlot.audioPorts.includes("capture_2"));
    live.handle('{"cmd": "config_set", "hardware": {"disable_ports": []}}'); await h.settle();
    assert.deepEqual(h.rack.inputSlot.audioPorts, orig);
  } finally { done(); }
});

test("plugin settings (a port switched off, join) are taken over by the plugin already in the rack and re-route", async () => {
  const sc0 = golden.scenarios.find((s) => s.name === "config commands");
  const k = sc0.steps.findIndex((s) => s.op === "send" && s.raw.includes('"hardware"'));
  const { h, live, done } = await setup(k);
  try {
    const slot = h.rack.slots.find((s) => s.ports.audio.in.length > 0 && getUri(h, s));
    assert.ok(slot, "a plugin with an audio input is in the rack");
    const sym = slot.ports.audio.in[0], before = h.commands.length;
    live.handle(JSON.stringify({ cmd: "plugin_set", uri: slot.uri, fields: { disable_ports: [sym], join_inputs: true } }));
    await h.settle();
    assert.ok(!slot.ports.audio.in.includes(sym), "the port left the slot");
    assert.equal(slot.join_in, true);
    assert.ok(h.commands.length > before, "re-routed");
  } finally { done(); }
});
const getUri = (h, s) => h.rack.config.plugins.some((p) => p.uri === s.uri);

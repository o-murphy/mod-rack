// Replays tests/golden/engine.json (written by the real Python Rack: tests/gen_engine_golden.py) through the TypeScript engine.
// The recorded stream (MOD messages, Rack calls, with virtual times) goes in; the commands the engine sends, its final state and
// every order-changed emission must be exactly what Python did.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRack } from "../src/core/engine.ts";
import { validateConfig } from "../src/core/config.ts";
import { createModClient } from "../src/core/mod-client.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const golden = JSON.parse(readFileSync(process.env.ENGINE_GOLDEN || root + "tests/golden/engine.json", "utf8"));
const flush = () => new Promise((r) => setImmediate(r));

// a manual clock (seconds), like FakeTimer of the generator: timers fire by (time, creation order)
function makeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    get now() { return now; },
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: Math.round((now + ms / 1000) * 1e6) / 1e6, id, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    async advanceTo(target) {
      for (;;) {
        const due = [...timers.values()].filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id); now = due.at; due.fn(); await flush();
      }
      now = target;
    },
  };
}

// a PNG header with the given size: all effectImageSize reads
const png = ([w, h]) => { const b = new Uint8Array(24); new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h); return Object.assign(b, { contentType: "image/png" }); };

async function replay(c) {
  const clock = makeClock();
  const commands = [], emits = [];
  const plugins = new Set();
  let n = 0;
  const cmd = (name, ...args) => commands.push([clock.now, name, ...args]);
  const unGraph = (s) => (s.startsWith("/graph/") ? s.slice(7) : s);

  // the wire: the REST answers of the generator's mock MOD, and the recorder of WS commands (the same names as in tests/gen_engine_golden.py)
  const open = [], close = [];
  let onMsg = () => {};
  const transport = {
    baseUrl: "http://mod:18181", wsUrl: "", connected: true,
    onMessage(cb) { onMsg = cb; return () => {}; }, onOpen(cb) { open.push(cb); return () => {}; }, onClose(cb) { close.push(cb); return () => {}; },
    connect() {}, disconnect() {},
    send(text) { cmd("ws", text); return true; },
    async download() { if (!c.fetch || c.fetch.error) throw new Error("no file server"); return new TextEncoder().encode(c.fetch.text); },
    async request(req) {
      const p = req.path;
      if (p === "/effect/list") return Object.keys(golden.effects).map((uri) => ({ uri }));
      if (p === "/effect/get") { const e = golden.effects[req.params.uri]; if (!e) throw new Error("unknown " + req.params.uri); return structuredClone(e.data); }
      if (p.startsWith("/effect/image/")) return png(golden.effects[req.params.uri].size);
      if (p.startsWith("/effect/add//graph/")) { const label = p.slice("/effect/add//graph/".length); cmd("add", label, req.params.uri, req.params.x, req.params.y); if (c.add_fails === "invalid") return { valid: false }; if (c.add_fails === "none") return null; plugins.add(label); return { valid: true }; }
      if (p.startsWith("/effect/remove//graph/")) { const label = p.slice("/effect/remove//graph/".length); cmd("remove", label); return !c.fail_remove && plugins.has(label); }
      if (p.startsWith("/effect/connect//graph/") || p.startsWith("/effect/disconnect//graph/")) {
        const dis = p.startsWith("/effect/disconnect"), [a, b] = p.slice(p.indexOf("//") + 1).split(",").map(unGraph);
        cmd(dis ? "disconnect" : "connect", a, b); return true;
      }
      if (p === "/effect/parameter/set/") { const [label, symbol, value] = req.body.slice(7).split("/"); cmd("param_set", label, symbol, Number(value)); return true; }
      if (p === "/reset") { cmd("reset"); plugins.clear(); return true; }
      throw new Error("unexpected request " + p);
    },
  };
  const client = createModClient({ transport });

  // the same virtual MOD memory as the generator's mock, for the answers of effectRemove
  const observe = (text) => {
    const q = text.split(/\s+/);
    if (q[0] === "add" && q.length >= 3) plugins.add(unGraph(q[1]));
    else if ((q[0] === "remove" && q[1] === ":all") || q[0] === "loading_start") plugins.clear();
    else if (q[0] === "remove" && q.length >= 2) plugins.delete(unGraph(q[1]));
  };
  const rack = createRack({
    client, config: c.config === null ? null : validateConfig(c.config), mode: c.mode, clock,
    random: () => (n++ % golden.alphabet.length + 0.5) / golden.alphabet.length,     // secrets.choice -> the next letter
  });
  rack.onRackOrderChanged((slots) => emits.push({ t: clock.now, order: slots.map((s) => s.label) }));
  try { await rack.init(); } catch (e) { return { initError: e.message }; }

  const methods = {
    request_add_plugin: (...a) => rack.requestAddPlugin(...a),
    request_add_plugin_at: (...a) => rack.requestAddPluginAt(...a),
    request_remove_plugin: (...a) => rack.requestRemovePlugin(...a),
    request_move_slot: (...a) => rack.requestMoveSlot(...a),
    clear: () => rack.clear(),
    plugin_param_set: (label, symbol, value) => rack.paramSet(label, symbol, value).catch(() => {}),      // an unknown control: Python's KeyError, nothing sent
    plugin_bypass: (label, on) => rack.bypass(label, on),
  };
  for (const op of c.ops) {
    await clock.advanceTo(op.t);
    if (op.open) for (const cb of open) cb();
    else if (op.close) for (const cb of close) cb();
    else if (op.ws !== undefined) { observe(op.ws); onMsg(op.ws); }
    else await methods[op.call[0]](...op.call.slice(1));
    await rack.idle(); await flush();
  }
  await clock.advanceTo(c.end);
  await rack.idle(); await flush();

  const hw = (h) => ({ audio: h.audioPorts, midi: h.midiPorts, cv: h.cvPorts });
  const state = {
    slots: rack.slots.map((s) => ({ label: s.label, x: s.x, y: s.y, bypassed: s.bypassed, controls: Object.fromEntries([...s.controls].map(([k, v]) => [k, v.value])) })),
    connections: [...rack.connections].sort(),
    hw_in: hw(rack.inputSlot), hw_out: hw(rack.outputSlot),
    loading: rack.loading, normalizing: rack.normalizing,
  };
  return { commands, emits, state };
}

// Python's repr of a float that is whole: 120.0 is 120 in JSON as well, so numbers compare as numbers
for (const c of golden.cases) {
  test(`engine: ${c.name}`, async () => {
    const got = await replay(c);
    if (c.init_error !== undefined) return assert.equal(got.initError, c.init_error);       // Orchestrator.__init__ raises ValueError
    assert.deepEqual(got.commands, c.commands);
    assert.deepEqual(got.emits, c.emits);
    assert.deepEqual(got.state, c.state);
  });
}

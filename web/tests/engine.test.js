// Replays tests/golden/engine.json (written by the real Python Rack: tests/gen_engine_golden.py) through the TypeScript engine.
// The recorded stream (MOD messages, Rack calls, with virtual times) goes in; the commands the engine sends, its final state and
// every order-changed emission must be exactly what Python did.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRack } from "../src/core/engine.ts";
import { validateConfig } from "../src/core/config.ts";
import { parseWs } from "../src/core/protocol.ts";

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

async function replay(c) {
  const clock = makeClock();
  const commands = [], emits = [];
  const handlers = new Map();
  const plugins = new Set();
  let n = 0;
  const cmd = (name, ...args) => commands.push([clock.now, name, ...args]);
  const client = {
    on(type, cb) { (handlers.get(type) || handlers.set(type, []).get(type)).push(cb); return () => {}; },
    connect() {}, disconnect() {},
    async effectList() { return Object.keys(golden.effects).map((uri) => ({ uri })); },
    async effectGet(uri) { const e = golden.effects[uri]; if (!e) throw new Error("unknown " + uri); return structuredClone(e.data); },
    async effectImageSize(uri) { return golden.effects[uri].size; },
    async effectAdd(label, uri, x, y) { cmd("add", label, uri, x, y); plugins.add(label); return { valid: true }; },
    async effectRemove(label) { cmd("remove", label); return !c.fail_remove && plugins.has(label); },
    async effectConnect(a, b) { cmd("connect", a, b); return true; },
    async effectDisconnect(a, b) { cmd("disconnect", a, b); return true; },
    async effectPosition(label, x, y) { cmd("pos", label, x, y); return true; },
    async reset() { cmd("reset"); plugins.clear(); return true; },
  };
  // the same virtual MOD memory as the generator's mock, for the answers of effectRemove
  const observe = (text) => {
    const p = text.split(/\s+/), pre = "/graph/", un = (s) => s.startsWith(pre) ? s.slice(pre.length) : s;
    if (p[0] === "add" && p.length >= 3) plugins.add(un(p[1]));
    else if ((p[0] === "remove" && p[1] === ":all") || p[0] === "loading_start") plugins.clear();
    else if (p[0] === "remove" && p.length >= 2) plugins.delete(un(p[1]));
  };
  const rack = createRack({
    client, config: validateConfig(c.config), mode: c.mode, clock,
    random: () => (n++ % golden.alphabet.length + 0.5) / golden.alphabet.length,     // secrets.choice -> the next letter
  });
  rack.onRackOrderChanged((slots) => emits.push({ t: clock.now, order: slots.map((s) => s.label) }));
  await rack.init();

  const methods = {
    request_add_plugin: (...a) => rack.requestAddPlugin(...a),
    request_add_plugin_at: (...a) => rack.requestAddPluginAt(...a),
    request_remove_plugin: (...a) => rack.requestRemovePlugin(...a),
    request_move_slot: (...a) => rack.requestMoveSlot(...a),
    clear: () => rack.clear(),
  };
  for (const op of c.ops) {
    await clock.advanceTo(op.t);
    if (op.ws !== undefined) {
      observe(op.ws);
      const ev = parseWs(op.ws);
      if (ev) for (const cb of handlers.get(ev.type) || []) cb(ev);
    } else await methods[op.call[0]](...op.call.slice(1));
    await rack.idle(); await flush();
  }
  await clock.advanceTo(c.end);
  await rack.idle(); await flush();

  const hw = (h) => ({ audio: h.audioPorts, midi: h.midiPorts, cv: h.cvPorts });
  const state = {
    slots: rack.slots.map((s) => ({ label: s.label, x: s.x, y: s.y })),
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
    assert.deepEqual(got.commands, c.commands);
    assert.deepEqual(got.emits, c.emits);
    assert.deepEqual(got.state, c.state);
  });
}

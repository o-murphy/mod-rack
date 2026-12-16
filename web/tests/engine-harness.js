// The router engine over the mock MOD of the golden generators (tests/gen_engine_golden.py): the same REST answers, the same recorder of WS commands, a manual clock.
// Shared by engine.test.js (tests/golden/engine.json) and node-config-service.test.js (tests/golden/wsserver.json).
import { createRack } from "../src/core/engine.ts";
import { validateConfig } from "../src/core/config.ts";
import { createModClient } from "../src/core/mod-client.ts";

export const flush = () => new Promise((r) => setImmediate(r));

// a manual clock (seconds), like FakeTimer of the generator: timers fire by (time, creation order)
export function makeClock(afterTimer = async () => {}) {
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
        timers.delete(due.id); now = due.at; due.fn(); await flush(); await afterTimer();
      }
      now = target;
    },
  };
}

// a PNG header with the given size: all effectImageSize reads
const png = ([w, h]) => { const b = new Uint8Array(24); new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h); return Object.assign(b, { contentType: "image/png" }); };

/**
 * c: { config, mode, fetch, add_fails, fail_remove }; golden: { effects, alphabet }
 * opts.echo: the mock MOD answers a REST call with the event MOD would send (the generator's MockClient does; the engine golden has these events among its ops already)
 */
export function createHarness(c, golden, opts = {}) {
  const inbox = [], edges = new Set();
  const echo = (text) => { if (opts.echo) inbox.push(text); };
  const drain = async () => { while (inbox.length) { const m = inbox.shift(); observe(m); onMsg(m); await rack.idle(); await flush(); } };
  const clock = makeClock(drain);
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
      if (p.startsWith("/effect/add//graph/")) { const label = p.slice("/effect/add//graph/".length); cmd("add", label, req.params.uri, req.params.x, req.params.y); if (c.add_fails === "invalid") return { valid: false }; if (c.add_fails === "none") return null; plugins.add(label); echo(`add /graph/${label} ${req.params.uri} ${Math.trunc(req.params.x)}.0 ${Math.trunc(req.params.y)}.0 0.0`); return { valid: true }; }
      if (p.startsWith("/effect/remove//graph/")) { const label = p.slice("/effect/remove//graph/".length); cmd("remove", label); if (c.fail_remove || !plugins.has(label)) return false;
        for (const e of [...edges].sort()) { const [a, b] = e.split(" "); if (a.split("/")[0] === label || b.split("/")[0] === label) { echo(`disconnect /graph/${a} /graph/${b}`); } }
        echo(`remove /graph/${label}`); return true; }
      if (p.startsWith("/effect/connect//graph/") || p.startsWith("/effect/disconnect//graph/")) {
        const dis = p.startsWith("/effect/disconnect"), [a, b] = p.slice(p.indexOf("//") + 1).split(",").map(unGraph);
        cmd(dis ? "disconnect" : "connect", a, b); echo(`${dis ? "disconnect" : "connect"} /graph/${a} /graph/${b}`); return true;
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
    if (q[0] === "remove" && q[1] === ":all" || q[0] === "loading_start") edges.clear();
    else if (q[0] === "connect" && q.length >= 3) edges.add(unGraph(q[1]) + " " + unGraph(q[2]));
    else if (q[0] === "disconnect" && q.length >= 3) edges.delete(unGraph(q[1]) + " " + unGraph(q[2]));
  };
  const rack = createRack({
    client, config: c.config === null ? null : validateConfig(c.config), mode: c.mode, clock,
    random: () => (n++ % golden.alphabet.length + 0.5) / golden.alphabet.length,     // secrets.choice -> the next letter
  });
  rack.onRackOrderChanged((slots) => emits.push({ t: clock.now, order: slots.map((s) => s.label) }));

  const methods = {
    request_add_plugin: (...a) => rack.requestAddPlugin(...a),
    request_add_plugin_at: (...a) => rack.requestAddPluginAt(...a),
    request_remove_plugin: (...a) => rack.requestRemovePlugin(...a),
    request_move_slot: (...a) => rack.requestMoveSlot(...a),
    clear: () => rack.clear(),
    plugin_param_set: (label, symbol, value) => rack.paramSet(label, symbol, value).catch(() => {}),      // an unknown control: Python's KeyError, nothing sent
    plugin_bypass: (label, on) => rack.bypass(label, on),
  };
  return {
    clock, rack, commands, emits,
    openSocket() { for (const cb of open) cb(); },
    closeSocket() { for (const cb of close) cb(); },
    /** a message from MOD */
    ws(text) { observe(text); onMsg(text); },
    call: (name, ...args) => methods[name](...args),
    async settle() { await rack.idle(); await flush(); await drain(); },
  };
}

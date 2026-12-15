// The lock of Orchestrator (threading.RLock): while reconnect_seamless applies its plan over REST, a WS handler (here: `connect`) waits, so the
// cache is updated only after the plan. Observed on the real Python Rack with two threads (see docs/python-parity-audit.md §4): an event sent
// 0.25 s into a plan returned only when the plan was done.
import test from "node:test";
import assert from "node:assert/strict";
import { createRack } from "../src/core/engine.ts";
import { createModClient } from "../src/core/mod-client.ts";
import { validateConfig } from "../src/core/config.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EFFECT = { uri: "urn:n", name: "N", ports: { audio: { input: [{ index: 0, name: "in", symbol: "in" }], output: [{ index: 0, name: "out", symbol: "out" }] } } };
const png = () => { const b = new Uint8Array(24); b.set([0x89, 0x50, 0x4e, 0x47]); return b; };

test("a handler waits for the lock held by reconnect_seamless", async () => {
  const log = [];
  let onMsg = () => {};
  const t0 = Date.now(), at = () => Date.now() - t0;
  const transport = {
    baseUrl: "http://x:1", wsUrl: "", connected: true,
    onMessage(cb) { onMsg = cb; return () => {}; }, onOpen: () => () => {}, onClose: () => () => {}, connect() {}, disconnect() {},
    send() { return true; }, async download() { return new Uint8Array(); },
    async request(req) {
      if (req.path === "/effect/list") return [];
      if (req.path === "/effect/get") return structuredClone(EFFECT);
      if (req.path.startsWith("/effect/image/")) return png();
      if (req.path.startsWith("/effect/connect//")) { log.push(["connect start", at()]); await sleep(150); log.push(["connect end", at()]); return true; }
      return true;
    },
  };
  const client = createModClient({ transport });
  const rack = createRack({ client, debounceDelay: 0.01, config: validateConfig({ rack: { routing_mode: "hard_bypass" }, plugins: [{ name: "N", uri: "urn:n" }] }) });
  await rack.init();
  for (const m of ["loading_start", "add_hw_port /graph/capture_1 audio 0 C 1", "add_hw_port /graph/playback_1 audio 1 P 1", "add /graph/a urn:n 100.0 100.0 0.0", "loading_end"]) onMsg(m);
  await sleep(100); await rack.idle();                          // reorder and normalization settle; the debounced reconnect may already be running
  await sleep(1000);                                            // let the whole first plan (2 connects) finish, with no events echoed (nothing is echoed here)
  log.length = 0;

  const plan = rack.reconnectSeamless();                        // a second plan: nothing is cached, so both cables are planned again
  await sleep(60);                                              // inside the first connect
  assert.equal(log.at(-1)[0], "connect start");
  onMsg("connect /graph/zz/out /graph/yy/in");                  // MOD's event arrives mid-plan
  await sleep(40);
  assert.equal(rack.connections.has("zz/out yy/in"), false, "the cache must not change while the plan holds the lock");
  await plan; await rack.idle();
  assert.equal(rack.connections.has("zz/out yy/in"), true, "...and is updated right after");
  assert.equal(log.filter((l) => l[0] === "connect end").length >= 2, true);
  rack.stop();
});

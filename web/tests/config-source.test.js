import test from "node:test";
import assert from "node:assert/strict";
import { createRouterConfigSource } from "../src/core/config-source.ts";

// a WebSocket stand-in the test drives by hand
class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.sent = []; FakeWS.all.push(this); }
  send(m) { this.sent.push(m); }
  close() { this.onclose && this.onclose(); }
  open() { this.onopen(); }
  say(obj) { this.onmessage({ data: typeof obj === "string" ? obj : JSON.stringify(obj) }); }
}
const payload = (uris, extra = {}) => ({ event: "config", mode: "HARD_BYPASS", rack: { routing_mode: "hard_bypass", filter_gui_controls: true }, hardware: {}, plugins: uris.map((u) => ({ name: u, uri: u, category: ["x"] })), ...extra });
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test("asks for config_get on open and publishes the parsed config", () => {
  FakeWS.all.length = 0;
  const src = createRouterConfigSource({ url: "ws://r:9000", WebSocketImpl: FakeWS });
  const seen = [];
  src.subscribe((s) => seen.push(s.config && s.config.plugins.map((p) => p.uri)));
  assert.deepEqual(seen, [null]);                              // the first call is the current (unknown) state
  const ws = FakeWS.all[0];
  assert.equal(ws.url, "ws://r:9000");
  ws.open();
  assert.deepEqual(JSON.parse(ws.sent[0]), { cmd: "config_get" });
  ws.say(payload(["urn:a", "urn:b"]));
  assert.deepEqual(seen.at(-1), ["urn:a", "urn:b"]);
  assert.equal(src.current().config.rack.routing_mode, "hard_bypass");
  src.close();
});

test("ignores other events, broken JSON and configs it cannot read", () => {
  FakeWS.all.length = 0;
  const src = createRouterConfigSource({ url: "ws://r", WebSocketImpl: FakeWS });
  const ws = FakeWS.all[0]; ws.open();
  ws.say(payload(["urn:a"]));
  ws.say({ event: "order", slots: [] }); ws.say("not json"); ws.say({ event: "config" });
  ws.say(payload(["urn:z"], { rack: { routing_mode: "serial" } }));    // invalid routing mode: the last good config stays
  assert.deepEqual(src.current().config.plugins.map((p) => p.uri), ["urn:a"]);
  src.close();
});

test("a dropped link makes the config unknown and it reconnects by itself", async () => {
  FakeWS.all.length = 0;
  const src = createRouterConfigSource({ url: "ws://r", retryMs: 5, WebSocketImpl: FakeWS });
  const states = []; src.subscribe((s) => states.push(!!s.config));
  FakeWS.all[0].open(); FakeWS.all[0].say(payload(["urn:a"]));
  FakeWS.all[0].close();
  assert.equal(src.current().config, null);
  await tick(30);
  assert.equal(FakeWS.all.length, 2);                          // a new socket
  FakeWS.all[1].open(); FakeWS.all[1].say(payload(["urn:b"]));
  assert.deepEqual(states, [false, true, false, true]);
  src.close(); await tick(30);
  assert.equal(FakeWS.all.length, 2);                          // closed for good: no more reconnects
});

test("unsubscribe stops the callbacks", () => {
  FakeWS.all.length = 0;
  const src = createRouterConfigSource({ url: "ws://r", WebSocketImpl: FakeWS });
  let n = 0; const off = src.subscribe(() => n++);
  off(); FakeWS.all[0].open(); FakeWS.all[0].say(payload([]));
  assert.equal(n, 1);
  src.close();
});

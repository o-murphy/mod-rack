// P3: who links (core/mode.ts), the host config source (/_rack/info, /_rack/ws), and the engine adopting a config changed elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import { decideMode } from "../src/core/mode.ts";
import { fetchRackInfo, createHostConfigSource } from "../src/core/config-source.ts";
import { createRack } from "../src/core/engine.ts";
import { createModClient } from "../src/core/mod-client.ts";
import { validateConfig } from "../src/core/config.ts";
import { createTransport } from "../src/core/transport.ts";

const cfg = validateConfig({ plugins: [{ name: "N", uri: "urn:n" }] });

test("decideMode: a running router wins, a client links only when the host has a config and no router", () => {
  const d = (pref, info, legacyRouter, config) => decideMode({ pref, info, legacyRouter, config }).mode;
  assert.equal(d("auto", { router: true }, false, cfg), "server");
  assert.equal(d("auto", null, true, null), "server");                  // the old router on :9000
  assert.equal(d("client", { router: true }, false, cfg), "server");    // never two routers
  assert.equal(d("client", null, true, null), "server");
  assert.equal(d("auto", { router: false }, false, cfg), "client");
  assert.equal(d("client", { router: false }, false, cfg), "client");
  assert.equal(d("off", { router: false }, false, cfg), "off");
  assert.equal(d("off", { router: true }, false, cfg), "off");          // the user opted out of linking in this browser (the router still runs)
  assert.equal(d("auto", { router: false }, false, null), "off");       // no config yet
  assert.equal(d("auto", null, false, null), "off");                    // a plain MOD with the static client
  assert.match(decideMode({ pref: "client", info: { router: true }, legacyRouter: false, config: cfg }).reason, /second one/);
});

test("fetchRackInfo", async () => {
  const f = (status, body) => async (url) => { assert.equal(url, "http://h/_rack/info"); return new Response(body, { status }); };
  assert.deepEqual(await fetchRackInfo("http://h", f(200, '{"router":false}')), { router: false });
  assert.deepEqual(await fetchRackInfo("http://h", f(200, '{"router":true}')), { router: true });
  assert.equal(await fetchRackInfo("http://h", f(404, "no")), null);
  assert.equal(await fetchRackInfo("http://h", f(503, "router not running")), null);
  assert.equal(await fetchRackInfo("http://h", f(200, "<html>")), null);
  assert.equal(await fetchRackInfo("http://h", f(200, '{"router":"yes"}')), null);
  assert.equal(await fetchRackInfo("http://h", async () => { throw new Error("down"); }), null);
});

test("the host config source reads /_rack/ws", async () => {
  const made = [];
  class FakeWS { constructor(url) { this.url = url; this.sent = []; made.push(this); setTimeout(() => this.onopen?.(), 0); } send(t) { this.sent.push(t); } close() { this.onclose?.(); } }
  const src = createHostConfigSource({ origin: "ws://h:8080", WebSocketImpl: FakeWS });
  assert.equal(src.kind, "host");
  assert.equal(made[0].url, "ws://h:8080/_rack/ws");
  await new Promise((r) => setTimeout(r, 5));
  made[0].onmessage({ data: JSON.stringify({ event: "config", rack: { routing_mode: "linear" }, hardware: {}, plugins: [{ name: "N", uri: "urn:n" }] }) });
  assert.equal(src.current().config.rack.routing_mode, "linear");
  src.close();
});

test("transport: wsUrl overrides the address derived from the base URL", () => {
  assert.equal(createTransport({ baseUrl: "http://h:8080", wsUrl: "ws://h:8080/websocket", fetchImpl: async () => new Response("") }).wsUrl, "ws://h:8080/websocket");
  assert.equal(createTransport({ baseUrl: "http://h:8080", fetchImpl: async () => new Response("") }).wsUrl, "ws://h:8080/websocket");
});

test("engine.applyConfig: the whitelist and the routing mode follow a config changed elsewhere", async () => {
  const sent = [];
  const transport = {
    baseUrl: "http://x:1", wsUrl: "", connected: true, onMessage: () => () => {}, onOpen: () => () => {}, onClose: () => () => {}, connect() {}, disconnect() {},
    send() { return true; }, async download() { return new Uint8Array(); },
    async request(req) { sent.push(req.path); return req.path === "/effect/list" ? [] : true; },
  };
  const rack = createRack({ client: createModClient({ transport }), debounceDelay: 0.01, config: validateConfig({ rack: { routing_mode: "hard_bypass" }, plugins: [{ name: "N", uri: "urn:n" }] }) });
  await rack.init();
  rack.applyConfig(validateConfig({ rack: { routing_mode: "hard_bypass" }, plugins: [{ name: "N", uri: "urn:n" }, { name: "M", uri: "urn:m" }] }));
  assert.deepEqual(rack.config.plugins.map((p) => p.uri), ["urn:n", "urn:m"]);
  assert.equal(rack.listSupportedPlugins().length, 2);
  rack.applyConfig(validateConfig({ rack: { routing_mode: "linear" }, plugins: [{ name: "N", uri: "urn:n" }] }));
  assert.equal(rack.config.rack.routing_mode, "linear");
  await rack.idle();
});

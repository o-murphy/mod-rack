import test from "node:test";
import assert from "node:assert/strict";
import { createTransport } from "../src/core/transport.ts";
import { rest } from "../src/core/protocol.ts";

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const resp = (status, body, type = "application/json") => ({ status, headers: { get: (h) => (h.toLowerCase() === "content-type" ? type : null) }, text: async () => body, arrayBuffer: async () => (body instanceof Uint8Array ? body.buffer : new TextEncoder().encode(body).buffer) });

class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.sent = []; this.closed = false; FakeWS.all.push(this); }
  send(m) { this.sent.push(m); }
  close() { this.closed = true; this.onclose && this.onclose(); }
  open() { this.onopen(); }
  say(data) { this.onmessage({ data }); }
}

test("REST: url, query, headers, POST body", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push([url, init]); return resp(200, "true"); };
  const t = createTransport({ baseUrl: "http://mod:18181/", fetchImpl, headers: { "User-Agent": "x" } });
  assert.equal(t.baseUrl, "http://mod:18181");
  assert.equal(await t.request(rest.effectAdd("g1", "http://x/Gain#a", 150.5, 100)), true);
  assert.equal(calls[0][0], "http://mod:18181/effect/add//graph/g1?uri=http%3A%2F%2Fx%2FGain%23a&x=150.5&y=100");
  assert.equal(calls[0][1].headers.Accept, "application/json, text/plain, */*");
  assert.equal(calls[0][1].headers["User-Agent"], "x");
  await t.request(rest.effectParamSet("g1", "Gain", 0.5));
  assert.equal(calls[1][0], "http://mod:18181/effect/parameter/set/");
  assert.equal(calls[1][1].method, "POST");
  assert.equal(calls[1][1].body, "/graph/g1/Gain/0.5");
  assert.equal(calls[1][1].headers["Content-Type"], "text/plain");
});

test("REST: JSON, text, errors and images are read like Client._parse_response", async () => {
  const answers = [resp(200, '{"a":1}'), resp(404, "nope"), resp(200, "hello", "text/plain"), resp(200, new Uint8Array([1, 2, 3]), "image/png")];
  const t = createTransport({ fetchImpl: async () => answers.shift() });
  assert.deepEqual(await t.request(rest.effectList()), { a: 1 });
  assert.equal(await t.request(rest.effectList()), null);
  assert.equal(await t.request(rest.effectList()), "hello");
  const img = await t.request(rest.effectImage("u"));
  assert.ok(img instanceof Uint8Array); assert.deepEqual([...img], [1, 2, 3]);
  const failing = createTransport({ fetchImpl: async () => { throw new Error("offline"); } });
  await assert.rejects(failing.request(rest.ping()), /offline/);                  // a network error rejects, like requests raising
});

test("WebSocket: open, send, messages, close", () => {
  FakeWS.all.length = 0;
  const t = createTransport({ baseUrl: "http://mod", WebSocketImpl: FakeWS, autoReconnect: false });
  assert.equal(t.wsUrl, "ws://mod:18181/websocket");
  assert.equal(t.send("x"), false);                                                // not connected: nothing is queued
  const events = [];
  t.onOpen(() => events.push("open")); t.onClose(() => events.push("close")); t.onMessage((m) => events.push("msg:" + m));
  t.connect();
  const ws = FakeWS.all[0]; assert.equal(ws.url, "ws://mod:18181/websocket");
  assert.equal(t.connected, false);
  ws.open();
  assert.equal(t.connected, true);
  assert.equal(t.send("param_set /graph/a/b 1"), true); assert.deepEqual(ws.sent, ["param_set /graph/a/b 1"]);
  ws.say("stats 1 2"); ws.say(new ArrayBuffer(1));                                  // binary frames are ignored
  t.disconnect();
  assert.deepEqual(events, ["open", "msg:stats 1 2", "close"]);
  assert.equal(t.connected, false);
});

test("WebSocket: reconnects with a growing delay, resets it after an open, stops on disconnect", async () => {
  FakeWS.all.length = 0;
  const t = createTransport({ WebSocketImpl: FakeWS, reconnectMs: 10, maxReconnectMs: 40 });
  t.connect();
  FakeWS.all[0].close();                                  // refused: no open, schedules +10 ms
  await tick(25); assert.equal(FakeWS.all.length, 2);
  FakeWS.all[1].close();                                  // next wait is 20 ms
  await tick(12); assert.equal(FakeWS.all.length, 2);     // not yet
  await tick(25); assert.equal(FakeWS.all.length, 3);
  FakeWS.all[2].open();                                   // a good open resets the delay to 10 ms
  FakeWS.all[2].close();
  await tick(25); assert.equal(FakeWS.all.length, 4);
  t.disconnect(); await tick(60);
  assert.equal(FakeWS.all.length, 4);                     // no reconnect after disconnect()
});

test("download reads bytes from an absolute url", async () => {
  const t = createTransport({ fetchImpl: async (u) => { assert.equal(u, "http://h:8081/download/file/rack/config.toml"); return resp(200, "abc", "text/plain"); } });
  assert.equal(new TextDecoder().decode(await t.download("http://h:8081/download/file/rack/config.toml")), "abc");
});

test("a REST call without an answer rejects after timeoutMs", async () => {
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const t = createTransport({ fetchImpl, timeoutMs: 20 });
  await assert.rejects(t.request(rest.effectRemove("nope")), /no answer in 20 ms/);
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { requestUrl, quotePlus, detectVersion } from "../src/core/transport.ts";

const golden = JSON.parse(readFileSync(process.env.PROTOCOL_GOLDEN || fileURLToPath(new URL("../../tests/golden/protocol.json", import.meta.url)), "utf8"));
test("the request URL is what `requests` builds (quote_plus: `~` stays, `*` and `'()!` are escaped, a space is +)", () => {
  for (const c of golden.urls) assert.equal(requestUrl(c.base, { method: "GET", path: c.path, params: c.params }), c.url, c.path + JSON.stringify(c.params));
  assert.equal(quotePlus("a b~*"), "a+b~%2A");
});

test("Client._get_version: the version is in the Location of the redirect of /", async () => {
  const redirect = (status, location) => async () => ({ status, headers: { get: (h) => (h.toLowerCase() === "location" ? location : null) } });
  assert.equal(await detectVersion("http://mod:18181", redirect(302, "/?v=1.13.2%2Bbuild%207")), "1.13.2+build 7");   // unquoted, as urllib does
  assert.equal(await detectVersion("http://mod:18181", redirect(301, "/x/?v=abc")), "abc");
  assert.equal(await detectVersion("http://mod:18181", redirect(200, "")), "0.0.0");
  assert.equal(await detectVersion("http://mod:18181", redirect(302, "/no-version")), "/no-version");                  // split("v=")[-1] of a Location without v=
  assert.equal(await detectVersion("http://mod:18181", async () => { throw new Error("down"); }), "0.0.0");
});

test("WebSocket: the close callback runs for every close, also of an attempt that never opened; connect() keeps the backoff", async () => {
  FakeWS.all.length = 0;
  const t = createTransport({ WebSocketImpl: FakeWS, reconnectMs: 10, maxReconnectMs: 80 });
  let closes = 0; t.onClose(() => closes++);
  t.connect();
  FakeWS.all[0].close(); assert.equal(closes, 1);                                   // refused: WsConnection._handle_close still reports it
  await tick(15); FakeWS.all[1].close(); assert.equal(closes, 2);                   // the next wait is 20 ms
  t.disconnect(); await tick(5);
  t.connect();                                                                      // Python does not reset the delay here (only a successful open does)
  FakeWS.all.at(-1).close();
  const n = FakeWS.all.length;
  await tick(25); assert.equal(FakeWS.all.length, n, "still waiting: the delay is 40 ms now, not 10");
  await tick(30); assert.equal(FakeWS.all.length, n + 1);
  t.disconnect();
});

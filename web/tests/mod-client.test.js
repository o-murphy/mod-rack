import test from "node:test";
import assert from "node:assert/strict";
import { createModClient } from "../src/core/mod-client.ts";

// a Transport the test drives by hand
function fakeTransport({ connected = true, base = "http://mod:18181" } = {}) {
  const t = { baseUrl: base, wsUrl: "", reqs: [], sent: [], downloads: [], cb: null, answer: () => true, connected,
    async request(r) { t.reqs.push(r); return t.answer(r); },
    async download(u) { t.downloads.push(u); return new Uint8Array([1]); },
    send(x) { if (!t.connected) return false; t.sent.push(x); return true; },
    onMessage(cb) { t.cb = cb; return () => {}; }, onOpen(cb) { t.open = cb; return () => {}; }, onClose(cb) { t.close = cb; return () => {}; },
    connect() { t.connectCalls = (t.connectCalls || 0) + 1; }, disconnect() {} };
  return t;
}

test("events: typed listeners, onAny, unsubscribe, pong for ping", () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  const seen = [], all = [];
  const off = c.on("connect", (ev) => seen.push(ev.src + ">" + ev.dst));
  c.onAny((ev) => all.push(ev.type));
  t.cb("connect /graph/a/out /graph/b/in"); t.cb("remove /graph/a"); t.cb("garbage line"); t.cb("ping");
  assert.deepEqual(seen, ["a/out>b/in"]);
  assert.deepEqual(all, ["connect", "remove", "ping"]);
  assert.deepEqual(t.sent, ["pong"]);
  off(); t.cb("connect /graph/x /graph/y");
  assert.equal(seen.length, 1);
});

test("replay (WsClient.on + StateSnapshot): a late listener gets what was seen since the socket opened", () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  t.cb("connect /graph/a/out /graph/b/in"); t.cb("connect /graph/c/out /graph/d/in");
  t.cb("connect /graph/a/out /graph/b/in");                                     // the same link again: one event, moved to the end
  t.cb("param_set /graph/p gain 1.0"); t.cb("param_set /graph/p gain 2.0");     // same label + symbol: the newer value wins
  t.cb("param_set /graph/p :bypass 1");                                         // a bypass is its own class in Python
  t.cb("disconnect /graph/c/out /graph/d/in");
  const links = [], params = [];
  c.on("connect", (ev) => links.push(ev.src));
  c.on("param", (ev) => params.push(ev.symbol + "=" + ev.value));
  assert.deepEqual(links, ["c/out", "a/out"]);
  assert.deepEqual(params, ["gain=2", ":bypass=1"]);
  t.cb("connect /graph/e/out /graph/f/in");                                     // live events still arrive, once
  assert.deepEqual(links, ["c/out", "a/out", "e/out"]);
  const disc = []; c.on("disconnect", (ev) => disc.push(ev.src));
  assert.deepEqual(disc, ["c/out"]);                                            // no removal of the earlier connect: the router's cache does that
  t.close();                                                                    // the snapshot is cleared when the socket closes (and opens)
  const after = []; c.on("connect", (ev) => after.push(ev.src));
  assert.deepEqual(after, []);
  t.cb("connect /graph/g/out /graph/h/in"); t.open();
  const afterOpen = []; c.on("connect", (ev) => afterOpen.push(ev.src));
  assert.deepEqual(afterOpen, []);
});

test("effectList: a non-list answer is an empty list", async () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  t.answer = () => [{ uri: "a" }]; assert.deepEqual(await c.effectList(), [{ uri: "a" }]);
  t.answer = () => null; assert.deepEqual(await c.effectList(), []);
});

test("effectGet carries the version; add has the Python defaults", async () => {
  const t = fakeTransport(), c = createModClient({ transport: t, version: "V9" });
  await c.effectGet("urn:x"); await c.effectAdd("g1", "urn:x");
  assert.deepEqual(t.reqs[0].params, { uri: "urn:x", version: "V9" });
  assert.deepEqual(t.reqs[1].params, { uri: "urn:x", x: 200, y: 400 });
  assert.equal(createModClient({ transport: fakeTransport() }).version, "0.0.0");
});

test("remove / connect / disconnect are true only when MOD answers true", async () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  t.answer = () => true;
  assert.equal(await c.effectRemove("a"), true); assert.equal(await c.effectConnect("a/out", "b/in"), true); assert.equal(await c.effectDisconnect("a/out", "b/in"), true);
  t.answer = () => "nope"; assert.equal(await c.effectRemove("a"), false);
  t.answer = () => null; assert.equal(await c.effectConnect("a", "b"), false);
  assert.equal(t.reqs[1].path, "/effect/connect//graph/a/out,/graph/b/in");
});

test("effectPosition: WS command when open, REST fallback otherwise", async () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  assert.equal(await c.effectPosition("g1", 150, 100), true);
  assert.deepEqual(t.sent, ["plugin_pos /graph/g1 150.0 100.0"]); assert.equal(t.reqs.length, 0);
  t.connected = false; t.answer = () => "ok";
  assert.equal(await c.effectPosition("g1", 150, 100), "ok");
  assert.equal(t.reqs[0].path, "/effect/position//graph/g1/150/100");
});

test("ws commands report whether they were sent", () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  assert.equal(c.ws.effectBypass("g1", true), true);
  assert.equal(c.ws.effectParamSet("g1", "Gain", 0.5), true);
  assert.equal(c.ws.patchGet("g1", "urn:p"), true);
  assert.deepEqual(t.sent, ["param_set /graph/g1/:bypass 1", "param_set /graph/g1/Gain 0.5", "patch_get /graph/g1 urn:p"]);
  t.connected = false; assert.equal(c.ws.pluginPos("g1", 1, 2), false);
});

test("effectImageSize reads a PNG header and never throws", async () => {
  const t = fakeTransport(), c = createModClient({ transport: t });
  const png = new Uint8Array(33); png.set([0x89, 0x50, 0x4e, 0x47]); new DataView(png.buffer).setUint32(16, 320); new DataView(png.buffer).setUint32(20, 240);
  t.answer = () => Object.assign(png, { contentType: "image/png" }); assert.deepEqual(await c.effectImageSize("urn:x"), [320, 240]);
  t.answer = () => Object.assign(new Uint8Array(33), { contentType: "image/jpeg" }); assert.deepEqual(await c.effectImageSize("urn:x"), [0, 0]);   // only image/png is read
  const noSig = new Uint8Array(24); new DataView(noSig.buffer).setUint32(16, 7); new DataView(noSig.buffer).setUint32(20, 9);
  t.answer = () => Object.assign(noSig, { contentType: "image/png; charset=x" }); assert.deepEqual(await c.effectImageSize("urn:x"), [7, 9]);        // no signature check, like struct.unpack
  t.answer = () => Object.assign(new Uint8Array(23), { contentType: "image/png" }); assert.deepEqual(await c.effectImageSize("urn:x"), [0, 0]);
  t.answer = () => new Uint8Array(5); assert.deepEqual(await c.effectImageSize("urn:x"), [0, 0]);
  t.answer = () => { throw new Error("boom"); }; assert.deepEqual(await c.effectImageSize("urn:x"), [0, 0]);
});

test("downloadFile goes to the file server of the same host", async () => {
  const t = fakeTransport({ base: "http://modep.local:18181" }), c = createModClient({ transport: t });
  await c.downloadFile("rack/config.toml");
  assert.deepEqual(t.downloads, ["http://modep.local:8081/download/file/rack/config.toml"]);
  c.connect(); assert.equal(t.connectCalls, 1);
});

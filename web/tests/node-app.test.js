// The Node web server (src/node/app.ts) against a fake MOD: what serve.py does (same-origin proxy with the browser's Host, the bundle, /_mod/, /websocket) and the router config endpoints.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { startServer } from "../src/node/app.ts";
import { createConfigHub } from "../src/node/config-hub.ts";

// ---- a fake MOD: records every request, answers by path ----
async function fakeMod() {
  const seen = [], wsSeen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method, url: req.url, host: req.headers.host, type: req.headers["content-type"], upload: req.headers["x-upload-config"], body });
      const u = new URL(req.url, "http://x");
      if (u.pathname === "/system/info") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ release: "1.2.3" })); }
      if (u.pathname === "/redirect") { res.statusCode = 302; res.setHeader("Location", "/elsewhere"); res.setHeader("X-Other", "dropped"); return res.end(); }
      if (u.pathname === "/missing") { res.statusCode = 404; res.setHeader("Content-Type", "text/plain"); return res.end("nope"); }
      if (u.pathname === "/slow") return;                                        // never answers
      res.setHeader("Content-Type", "text/plain; charset=utf-8"); res.setHeader("X-Other", "dropped");
      res.end(`${req.method} ${req.url} ${body}`);
    });
  });
  const wss = new WebSocketServer({ server, path: "/websocket" });
  wss.on("connection", (ws, req) => { wsSeen.push({ host: req.headers.host, origin: req.headers.origin }); ws.on("message", (d, bin) => ws.send(d, { binary: bin })); ws.send("hello from mod"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, seen, wsSeen, close: () => new Promise((r) => { wss.clients.forEach((c) => c.terminate()); server.closeAllConnections(); server.close(r); }) };
}

const dir = mkdtempSync(join(tmpdir(), "modrack-app-"));
mkdirSync(join(dir, "public")); mkdirSync(join(dir, "pages"));
writeFileSync(join(dir, "public", "index.html"), "<h1>rack</h1>");
writeFileSync(join(dir, "public", "app.js"), "console.log(1)");
writeFileSync(join(dir, "public", "app.css"), "a{}");
writeFileSync(join(dir, "pages", "modgui.html"), "<p>gui</p>");
test.after(() => rmSync(dir, { recursive: true, force: true }));

async function setup(extra = {}) {
  const mod = await fakeMod();
  const app = await startServer({ mod: `127.0.0.1:${mod.port}`, port: 0, host: "127.0.0.1", publicDir: join(dir, "public"), pagesDir: join(dir, "pages"), ...extra });
  const base = `http://127.0.0.1:${app.port}`;
  return { mod, app, base, done: async () => { await app.close(); await mod.close(); } };
}

test("client files", async () => {
  const s = await setup();
  try {
    let r = await fetch(s.base + "/");
    assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8"); assert.equal(r.headers.get("cache-control"), "no-cache"); assert.equal(await r.text(), "<h1>rack</h1>");
    assert.equal(await (await fetch(s.base + "/index.html")).text(), "<h1>rack</h1>");
    r = await fetch(s.base + "/app.js?v=abc");
    assert.equal(r.headers.get("content-type"), "text/javascript"); assert.equal(r.headers.get("cache-control"), "no-cache"); assert.equal(await r.text(), "console.log(1)");
    assert.equal((await fetch(s.base + "/app.css")).headers.get("content-type"), "text/css");
    assert.equal((await fetch(s.base + "/app.js.map")).status, 404);                              // not built
    r = await fetch(s.base + "/modgui.html");
    assert.equal(await r.text(), "<p>gui</p>"); assert.equal((await fetch(s.base + "/modgui-embed.html")).status, 404);
    assert.equal(s.mod.seen.length, 0, "none of these goes to MOD");
  } finally { await s.done(); }
});

test("index not built: 503", async () => {
  const s = await setup({ publicDir: join(dir, "nothing") });
  try {
    const r = await fetch(s.base + "/");
    assert.equal(r.status, 503); assert.equal(await r.text(), "<html><title>503: Service Unavailable</title><body>503: Service Unavailable</body></html>");
  } finally { await s.done(); }
});

test("proxy GET: the browser's Host goes to MOD; only Content-Type and Location come back; no redirect is followed", async () => {
  const s = await setup();
  try {
    let r = await fetch(s.base + "/effect/list?a=1&b=%C3%A9");
    assert.equal(await r.text(), "GET /effect/list?a=1&b=%C3%A9 "); assert.equal(r.headers.get("x-other"), null); assert.match(r.headers.get("content-type"), /^text\/plain/);
    // fetch cannot set Host: use a raw request
    const raw = await new Promise((done) => { import("node:http").then(({ request }) => request(s.base + "/ping", { headers: { Host: "rack.local:8080" } }, (res) => { res.resume(); res.on("end", () => done(res.statusCode)); }).end()); });
    assert.equal(raw, 200);
    assert.equal(s.mod.seen.at(-1).host, "rack.local:8080");
    r = await fetch(s.base + "/redirect", { redirect: "manual" });
    assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "/elsewhere"); assert.equal(r.headers.get("x-other"), null);
    r = await fetch(s.base + "/missing");
    assert.equal(r.status, 404); assert.equal(await r.text(), "nope");
  } finally { await s.done(); }
});

test("proxy POST: body, Content-Type and X-Upload-Config go through; Location is not copied", async () => {
  const s = await setup();
  try {
    const r = await fetch(s.base + "/effect/parameter/set/", { method: "POST", headers: { "Content-Type": "text/plain", "X-Upload-Config": "yes", "X-Skipped": "1" }, body: "/graph/a/b/1" });
    assert.equal(await r.text(), "POST /effect/parameter/set/ /graph/a/b/1");
    const q = s.mod.seen.at(-1);
    assert.deepEqual([q.method, q.type, q.upload, q.body], ["POST", "text/plain", "yes", "/graph/a/b/1"]);
    assert.equal((await fetch(s.base + "/ping", { method: "PUT" })).status, 405);
  } finally { await s.done(); }
});

test("a MOD that is down or too slow is a 599", async () => {
  const s = await setup({ requestTimeoutMs: 150 });
  try {
    assert.equal((await fetch(s.base + "/slow")).status, 599);
    await s.mod.close();
    assert.equal((await fetch(s.base + "/ping")).status, 599);
  } finally { await s.done(); }
});

test("/_mod/: the empty path asks MOD for /?v=<release> (read once), other paths are relayed below the prefix", async () => {
  const s = await setup();
  try {
    await fetch(s.base + "/_mod/"); await fetch(s.base + "/_mod/");
    assert.deepEqual(s.mod.seen.map((q) => q.url), ["/system/info", "/?v=1.2.3", "/?v=1.2.3"]);
    assert.equal(await (await fetch(s.base + "/_mod/js/app.js?x=1")).text(), "GET /js/app.js?x=1 ");
    assert.equal(await (await fetch(s.base + "/_mod/?v=9")).text(), "GET /?v=9 ");
    const r = await fetch(s.base + "/_mod/effect/x", { method: "POST", body: "b" });
    assert.equal(await r.text(), "POST /effect/x b");
  } finally { await s.done(); }
});

test("/websocket is relayed to MOD with the browser's Host and an Origin of the same host, text and binary", async () => {
  const s = await setup();
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${s.app.port}/websocket`, { headers: { Host: "rack.local:8080" } });
    const got = [];
    ws.on("message", (d, bin) => got.push([bin ? "bin" : "text", d.toString("hex")]));
    await new Promise((r) => ws.on("open", r));
    ws.send("ping 1");                                            // sent at once: held until MOD has accepted the connection
    ws.send(Buffer.from([1, 2, 3]));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(s.mod.wsSeen, [{ host: "rack.local:8080", origin: "http://rack.local:8080" }]);
    assert.deepEqual(got, [["text", Buffer.from("hello from mod").toString("hex")], ["text", Buffer.from("ping 1").toString("hex")], ["bin", "010203"]]);
    const closed = new Promise((r) => ws.on("close", r));
    s.mod.close();
    await closed;                                                 // MOD going away closes the browser's socket
  } finally { ws?.terminate(); await s.done(); }
});

test("a plain GET of /websocket is a 400", async () => {
  const s = await setup();
  try { assert.equal((await fetch(s.base + "/websocket")).status, 400); } finally { await s.done(); }
});

// ---- the router configuration ----
function fakeRack() {
  const calls = [];
  return { calls, config: { hardware: { disable_ports: [], join_inputs: false, join_outputs: false }, rack: { routing_mode: "hard_bypass", filter_gui_controls: true }, plugins: [] }, mode: "manager", reconnectSeamless: async () => { calls.push("reconnect"); } };
}

test("/_rack/config: GET the config, PUT a command; an error is a 400; without a router a 503", async () => {
  const rack = fakeRack();
  const s = await setup({ hub: createConfigHub({ rack, configPath: null }) });
  try {
    let r = await fetch(s.base + "/_rack/config");
    let j = await r.json();
    assert.equal(j.event, "config"); assert.equal(j.rack.routing_mode, "hard_bypass"); assert.equal(j.can_save, false);
    r = await fetch(s.base + "/_rack/config", { method: "PUT", body: JSON.stringify({ cmd: "config_set", rack: { routing_mode: "linear" } }) });
    j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.rack.routing_mode, "linear"); assert.equal(j.dirty, true); assert.deepEqual(rack.calls, ["reconnect"]);
    r = await fetch(s.base + "/_rack/config", { method: "PUT", body: JSON.stringify({ cmd: "config_set", rack: { routing_mode: "nope" } }) });
    j = await r.json();
    assert.equal(r.status, 400); assert.match(j.error, /^config_set: 1 validation error for RackConfig/);
    assert.equal((await fetch(s.base + "/_rack/config", { method: "PUT", body: "not json" })).status, 400);
  } finally { await s.done(); }
  const s2 = await setup();
  try { assert.equal((await fetch(s2.base + "/_rack/config")).status, 503); } finally { await s2.done(); }
});

test("/_rack/ws: the config protocol, a change is broadcast to every client (also one made over HTTP)", async () => {
  const rack = fakeRack();
  const s = await setup({ hub: createConfigHub({ rack, configPath: null }) });
  let a, b;
  try {
    const open = async () => { const ws = new WebSocket(`ws://127.0.0.1:${s.app.port}/_rack/ws`); const frames = []; ws.on("message", (d) => frames.push(JSON.parse(d.toString()))); await new Promise((r) => ws.on("open", r)); return { ws, frames }; };
    a = await open(); b = await open();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.frames[0].event, "config");
    a.ws.send(JSON.stringify({ cmd: "config_set", rack: { filter_gui_controls: false } }));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.frames.at(-1).rack.filter_gui_controls, false); assert.equal(b.frames.at(-1).rack.filter_gui_controls, false);
    a.ws.send(JSON.stringify({ cmd: "config_set", rack: { routing_mode: "nope" } }));          // the error goes to the sender only
    await new Promise((r) => setTimeout(r, 100));
    assert.match(a.frames.at(-1).error, /^config_set:/); assert.equal(b.frames.at(-1).error, null);
    await fetch(s.base + "/_rack/config", { method: "PUT", body: JSON.stringify({ cmd: "plugin_allow", plugin: { name: "G", uri: "urn:g" } }) });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(b.frames.at(-1).plugins.length, 1);
    const closed = new Promise((r) => a.ws.on("close", (code) => r(code)));
    a.ws.send("5");                                                // not an object: Python's handler raises, the connection is closed
    assert.equal(await closed, 1011);
  } finally { a?.ws.terminate(); b?.ws.terminate(); await s.done(); }
});

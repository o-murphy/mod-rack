// The headless CLI (src/node/cli.ts): argparse behaviour, the Node transport's reconnect rules, and the whole service against a fake MOD.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { parseHeadlessArgs, runHeadless, main, DEFAULT_CONFIG_PATH, createRackLog } from "../src/node/cli.ts";
import { UsageError } from "../src/node/argparse.ts";
import { isRecoverable, originOf, createNodeTransport } from "../src/node/transport.ts";
import { sink, logger, DEBUG, INFO } from "../src/node/logger.ts";

const lines = [];
const realWrite = sink.write;
sink.write = (l) => { lines.push(l.replace(/\x1b\[\d+m/g, "")); };
test.after(() => { sink.write = realWrite; });

test("headless arguments follow argparse", () => {
  assert.deepEqual(parseHeadlessArgs([]), { server: "http://127.0.0.1:18181", config: DEFAULT_CONFIG_PATH, rack_ws_port: null, web_port: null, slave: false, verbose: false, no_router: false });
  assert.equal(parseHeadlessArgs(["-p"]).rack_ws_port, 9000);
  assert.equal(parseHeadlessArgs(["-p", "9100"]).rack_ws_port, 9100);
  assert.equal(parseHeadlessArgs(["--rack-ws-port=9200", "--slave"]).rack_ws_port, 9200);
  assert.equal(parseHeadlessArgs(["-p9300"]).rack_ws_port, 9300);
  assert.equal(parseHeadlessArgs(["--rack", "--verb"]).rack_ws_port, 9000);        // unique prefixes
  assert.equal(parseHeadlessArgs(["-p", "--slave"]).slave, true);                  // an option after -p is not its value
  assert.equal(parseHeadlessArgs(["-s", "http://h:1", "-c", "x.toml"]).config, "x.toml");
  assert.equal(parseHeadlessArgs(["--web-port"]).web_port, 8080);
  const bad = (argv, msg) => assert.throws(() => parseHeadlessArgs(argv), (e) => e instanceof UsageError && e.message === msg);
  bad(["-p", "x"], "argument --rack-ws-port/-p: invalid int value: 'x'");
  bad(["--nope"], "unrecognized arguments: --nope");
  bad(["-s"], "argument --server/-s: expected one argument");
  bad(["--s"], "ambiguous option: --s could match --server, --slave");
  bad(["extra"], "unrecognized arguments: extra");
  assert.match(new UsageError("p", "usage: p", "m").text, /^usage: p\np: error: m\n$/);
});

test("Node transport: which connect errors stop the reconnecting", () => {
  const e = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
  assert.equal(isRecoverable(e("ECONNREFUSED")), true);
  assert.equal(isRecoverable(Object.assign(new AggregateError([]), { errors: [e("ECONNREFUSED")] })), true);
  assert.equal(isRecoverable(e("ENETUNREACH")), true);
  assert.equal(isRecoverable(e("ENOTFOUND")), false);
  assert.equal(isRecoverable(e("EAI_AGAIN")), false);
  assert.equal(isRecoverable(e("DEPTH_ZERO_SELF_SIGNED_CERT")), false);
  assert.equal(isRecoverable(e("ERR_TLS_CERT_ALTNAME_INVALID")), false);
  for (const s of [401, 403, 404]) assert.equal(isRecoverable(new Error(`Unexpected server response: ${s}`)), false);
  assert.equal(isRecoverable(new Error("Unexpected server response: 500")), true);
  assert.equal(isRecoverable(new Error("whatever")), true);
});

test("Origin of the WebSocket handshake is websocket-client's", () => {
  assert.equal(originOf("ws://h:18181/websocket"), "http://h:18181");
  assert.equal(originOf("ws://h:80/websocket"), "http://h");
  assert.equal(originOf("wss://h:443/websocket"), "https://h");
  assert.equal(originOf("wss://h:8443/websocket"), "https://h:8443");
});

async function fakeMod({ wsStatus = 0 } = {}) {
  const seen = [], wsSeen = [];
  const server = createServer((req, res) => {
    seen.push(req.method + " " + req.url);
    if (req.url === "/") { res.statusCode = 302; res.setHeader("Location", "/?v=1.2.3"); return res.end(); }
    if (req.url.startsWith("/effect/list")) { res.setHeader("Content-Type", "application/json"); return res.end("[]"); }
    res.end("true");
  });
  if (wsStatus) server.on("upgrade", (req, socket) => { wsSeen.push(req.headers.origin); socket.end(`HTTP/1.1 ${wsStatus} X\r\nConnection: close\r\n\r\n`); });
  else {
    const wss = new WebSocketServer({ server, path: "/websocket" });
    wss.on("connection", (ws, req) => { wsSeen.push(req.headers.origin); });
  }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, seen, wsSeen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("a 404 on the WebSocket handshake stops the reconnecting, a 500 does not", async () => {
  for (const [status, tries] of [[404, 1], [500, 2]]) {
    lines.length = 0;
    const mod = await fakeMod({ wsStatus: status });
    const t = createNodeTransport({ baseUrl: `http://127.0.0.1:${mod.port}`, reconnectMs: 30, maxReconnectMs: 30 });
    t.connect();
    await wait(250);
    t.disconnect();
    await mod.close();
    if (tries === 1) {
      assert.equal(mod.wsSeen.length, 1);
      assert.ok(lines.some((l) => l === "ERROR:mod-rack.mod_rack.mod_client:[MOD WS] Non-recoverable error, stopping reconnect attempts"));
      assert.ok(lines.some((l) => l.includes("[MOD WS] Websocket error: Unexpected server response: 404")));
    } else assert.ok(mod.wsSeen.length >= tries);
  }
});

test("the transport can be started again after it gave up", async () => {
  const mod = await fakeMod({ wsStatus: 404 });
  const t = createNodeTransport({ baseUrl: `http://127.0.0.1:${mod.port}`, reconnectMs: 20 });
  t.connect(); await wait(150);
  const first = mod.wsSeen.length;
  t.connect(); await wait(150);
  t.disconnect(); await mod.close();
  assert.equal(first, 1);
  assert.equal(mod.wsSeen.length, 2);
});

test("headless runs the rack against MOD and serves the config WS and the web app", async () => {
  lines.length = 0;
  const mod = await fakeMod();
  const run = await runHeadless({ server: `http://127.0.0.1:${mod.port}`, config: DEFAULT_CONFIG_PATH, rack_ws_port: 0, web_port: 0, slave: false, verbose: false, no_router: false });
  try {
    assert.equal(mod.seen[0], "GET /");
    assert.ok(mod.seen.some((r) => r.startsWith("GET /effect/list")));
    await wait(100);
    assert.deepEqual(mod.wsSeen, [`http://127.0.0.1:${mod.port}`]);
    const ws = new WebSocket(`ws://127.0.0.1:${run.wsServer.port}`);
    const first = await new Promise((r) => ws.once("message", (d) => r(JSON.parse(d.toString()))));
    assert.equal(first.event, "config");
    ws.terminate();
    const r = await fetch(`http://127.0.0.1:${run.web.port}/_rack/config`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).event, "config");
    for (const m of [
      `INFO:mod-rack:Connecting to MOD server at http://127.0.0.1:${mod.port}...`,
      "INFO:mod-rack:Starting Rack WebSocket server on port 0...",
      "INFO:mod-rack:Serving the web app on port 0...",
      `INFO:mod-rack.mod_rack.mod_client:[MOD HTTP] Detected MOD Version: 1.2.3`,
      `INFO:mod-rack.mod_rack.mod_client:[MOD WS] ws://127.0.0.1:${mod.port}/websocket`,
      `INFO:mod-rack.mod_rack.mod_client:[MOD WS] Connected to WebSocket: ws://127.0.0.1:${mod.port}/websocket`,
    ]) assert.ok(lines.includes(m), m);
  } finally { await run.stop(); await mod.close(); }
});

test("headless without the flag says the WebSocket server is off, and a rack that cannot start rejects", async () => {
  lines.length = 0;
  const mod = await fakeMod();
  const run = await runHeadless({ server: `http://127.0.0.1:${mod.port}`, config: DEFAULT_CONFIG_PATH, rack_ws_port: null, web_port: null, slave: true, verbose: false, no_router: false });
  await run.stop(); await mod.close();
  assert.ok(lines.includes("INFO:mod-rack:Rack WebSocket server disabled (no rack-ws-port flag provided)."));
  await assert.rejects(runHeadless({ server: "http://127.0.0.1:1", config: DEFAULT_CONFIG_PATH, rack_ws_port: null, web_port: null, slave: false, verbose: false, no_router: false }));
});

test("main: exit codes and messages", async () => {
  const io = () => { const o = { out: "", err: "" }; return { o, io: { stdout: { write: (s) => { o.out += s; } }, stderr: { write: (s) => { o.err += s; } } } }; };
  let a = io();
  assert.equal(await main(["bogus"], a.io), 2);
  assert.match(a.o.err, /invalid choice: 'bogus'/);
  a = io();
  assert.equal(await main(["headless", "-p", "x"], a.io), 2);
  assert.match(a.o.err, /invalid int value: 'x'/);
  a = io();
  assert.equal(await main(["headless", "--help"], a.io), 0);
  assert.match(a.o.out, /--rack-ws-port/);
  a = io();
  assert.equal(await main(["headless", "-s", "http://127.0.0.1:1"], a.io), 1);
  assert.match(a.o.err, /^Error: /);
});

test("main stops on SIGINT with 'Stopping...'", async () => {
  lines.length = 0;
  const mod = await fakeMod();
  const handlers = {};
  const signals = { once: (s, f) => { handlers[s] = f; } };
  const done = main(["headless", "-s", `http://127.0.0.1:${mod.port}`], { stdout: { write() {} }, stderr: { write() {} } }, signals);
  while (!handlers.SIGINT) await wait(10);
  handlers.SIGINT();
  assert.equal(await done, 0);
  await mod.close();
  assert.ok(lines.includes("INFO:mod-rack:--- Starting MOD Rack in SERVICE (Headless) mode ---"));
  assert.ok(lines.includes("INFO:mod-rack:Stopping..."));
});

test("the engine's log kinds reach the logger like rack.py's _cp and _log", () => {
  lines.length = 0;
  const out = [];
  const realOut = process.stdout.write;
  process.stdout.write = (s) => { out.push(s); return true; };
  const old = logger.level;
  try {
    const log = createRackLog();
    log("● Loading end, monitoring...", "green");
    log("Can not load plugin: a, b", "red", "warning");
    log("[RACK] Plugin x not found locally, cannot remove", "warning");
    log("[PLUGIN] Plugin not in whitelist, ignoring: u", "warning");
    log("[RACK] Requested add a, waiting for WS feedback", "debug");
    logger.setLevel(DEBUG);
    log("+ Plugin: a", "blue");
  } finally { process.stdout.write = realOut; logger.setLevel(old || INFO); }
  assert.deepEqual(out, ["\x1b[32m● Loading end, monitoring...\x1b[0m\n", "\x1b[31mCan not load plugin: a, b\x1b[0m\n", "\x1b[34m+ Plugin: a\x1b[0m\n"]);
  assert.deepEqual(lines, [
    "WARNING:mod-rack.mod_rack.rack:Can not load plugin: a, b",
    "WARNING:mod-rack.mod_rack.rack:[RACK] Plugin x not found locally, cannot remove",
    "WARNING:mod-rack.mod_rack.plugin:[PLUGIN] Plugin not in whitelist, ignoring: u",
    "DEBUG:mod-rack.mod_rack.rack:+ Plugin: a",
  ]);
});

test("--no-router serves the web app and the config without touching MOD, and says so in /_rack/info", async () => {
  lines.length = 0;
  assert.throws(() => parseHeadlessArgs(["--no-router"]), (e) => e instanceof UsageError && e.message === "argument --no-router: needs --web-port");
  const run = await runHeadless({ server: "http://127.0.0.1:1", config: DEFAULT_CONFIG_PATH, rack_ws_port: null, web_port: 0, slave: false, verbose: false, no_router: true });
  try {
    assert.equal(run.rack, null);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${run.web.port}/_rack/info`)).json(), { router: false });
    const cfg = await (await fetch(`http://127.0.0.1:${run.web.port}/_rack/config`)).json();
    assert.equal(cfg.event, "config");
    assert.ok(cfg.plugins.length > 0);
    assert.ok(lines.includes("INFO:mod-rack:Router disabled (--no-router): serving the web app and the config only."));
  } finally { await run.stop(); }
});

// The Node web server (src/node/app.ts) next to the real Tornado one (web/serve.py) on the same fake MOD: the same requests, the answers are compared.
//   node tests/live/serve-parity.ts            (needs uv: serve.py brings its own tornado)
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { spawn } from "node:child_process";
import { WebSocket, WebSocketServer } from "ws";
import { startServer } from "../../src/node/app.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seen: Record<string, unknown>[] = [], wsSeen: Record<string, unknown>[] = [];
const mod = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const u = new URL(req.url!, "http://x");
    seen.push({ method: req.method, url: req.url, host: req.headers.host, type: req.headers["content-type"], upload: req.headers["x-upload-config"], body: Buffer.concat(chunks).toString() });
    if (u.pathname === "/system/info") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ release: "1.2.3" })); }
    if (u.pathname === "/redirect") { res.statusCode = 302; res.setHeader("Location", "/elsewhere"); return res.end(); }
    if (u.pathname === "/missing") { res.statusCode = 404; res.setHeader("Content-Type", "application/json"); return res.end('{"error":1}'); }
    if (u.pathname === "/empty") { res.statusCode = 204; return res.end(); }
    if (u.pathname === "/png") { res.setHeader("Content-Type", "image/png"); return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])); }
    if (u.pathname === "/bare") return res.end("no content type");
    res.setHeader("Content-Type", "text/plain; charset=utf-8"); res.setHeader("X-Other", "dropped");
    res.end(`${req.method} ${req.url} ${Buffer.concat(chunks).toString()}`);
  });
});
const wss = new WebSocketServer({ server: mod, path: "/websocket" });
wss.on("connection", (ws, req) => { wsSeen.push({ host: req.headers.host, origin: req.headers.origin }); ws.on("message", (d) => ws.send("echo:" + d.toString("hex"))); ws.send("hello"); });
await new Promise<void>((r) => mod.listen(0, "127.0.0.1", r));
const modAddr = `127.0.0.1:${(mod.address() as { port: number }).port}`;

const free = () => new Promise<number>((r) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });
const pyPort = await free();
const py = spawn("uv", ["run", "web/serve.py", "--port", String(pyPort), "--mod", modAddr], { cwd: new URL("../../..", import.meta.url).pathname, stdio: ["ignore", "ignore", "inherit"] });
const node = await startServer({ mod: modAddr, port: 0, host: "127.0.0.1" });
for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${pyPort}/ping`); break; } catch { await wait(200); } }

interface Answer { status: number; type: string | undefined; location: string | undefined; body: string; etag: string | undefined; other?: string | undefined }
function ask(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { Host: "rack.local:8080", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const h: IncomingHttpHeaders = res.headers; done({ status: res.statusCode!, type: h["content-type"], location: h.location, body: Buffer.concat(chunks).toString("latin1"), etag: h.etag, other: h["x-other"] as string | undefined }); });
    });
    req.end(body);
  });
}

const CASES: [string, string, Record<string, string>?, string?][] = [
  ["GET", "/effect/list?x=1"], ["GET", "/a/b%20c?q=%C3%A9&r="], ["GET", "/redirect"], ["GET", "/missing"], ["GET", "/empty"], ["GET", "/png"], ["GET", "/bare"],
  ["GET", "/_mod/"], ["GET", "/_mod/?v=7"], ["GET", "/_mod/js/x.js?a=1"], ["GET", "/system/info"],
  ["POST", "/effect/parameter/set/", { "Content-Type": "text/plain" }, "/graph/a/b/1"], ["POST", "/x", { "Content-Type": "application/json", "X-Upload-Config": "u" }, '{"a":1}'],
  ["POST", "/_mod/effect/y", { "Content-Type": "text/plain" }, "hello"], ["POST", "/redirect"], ["POST", "/missing", {}, "b"],
  ["PUT", "/x", {}, "b"], ["DELETE", "/x"], ["HEAD", "/x"],
  ["GET", "/websocket"], ["GET", "/modgui-embed.html"], ["GET", "/app.js.map"], ["GET", "/"], ["GET", "/index.html"], ["GET", "/app.js"], ["GET", "/modgui.html"],
];
let failed = 0;
// differences that are on purpose (see docs/python-parity-audit.md): Tornado decodes the path before it builds the MOD URL, so a %-escape in a path is a 400 there
const KNOWN = new Set(["GET /a/b%20c?q=%C3%A9&r="]);
const norm = (a: Answer, port: number): Answer => ({ ...a, body: a.body.split(String(port)).join("PORT") });
for (const [m, p, h, b] of CASES) {
  seen.length = 0; const a = norm(await ask(pyPort, m, p, h, b), pyPort); const seenPy = structuredClone(seen);
  seen.length = 0; const n = norm(await ask(node.port, m, p, h, b), node.port); const seenNode = structuredClone(seen);
  // the Tornado handler adds its own Content-Type to a bodiless / typeless answer; compare what a client acts on
  const cmp = (x: Answer) => ({ status: x.status, location: x.location, body: x.body, type: x.type?.split(";")[0], etag: x.etag });
  const same = JSON.stringify(cmp(a)) === JSON.stringify(cmp(n)) && JSON.stringify(seenPy) === JSON.stringify(seenNode);
  // the same request again with the Etag it got: both must answer 304 (or both not)
  let cond = true;
  if (a.etag) {
    const ca = await ask(pyPort, m, p, { ...h, "If-None-Match": a.etag }, b), cn = await ask(node.port, m, p, { ...h, "If-None-Match": n.etag ?? "" }, b);
    cond = ca.status === cn.status && ca.body === cn.body && ca.etag === cn.etag;
  }
  const known = KNOWN.has(`${m} ${p}`);
  if (!same && !known || !cond) failed++;
  console.log((same && cond ? "ok   " : known ? "KNOWN " : "DIFF ") + `${m} ${p}`);
  if (!same && !known) console.log("  tornado:", JSON.stringify(a), JSON.stringify(seenPy), "\n  node:   ", JSON.stringify(n), JSON.stringify(seenNode));
}

// the WebSocket relay
async function wsTrip(port: number) {
  wsSeen.length = 0;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/websocket`, { headers: { Host: "rack.local:8080" } });
  const got: string[] = [];
  ws.on("message", (d, bin) => got.push((bin ? "bin:" : "text:") + d.toString("hex")));
  await new Promise((r) => ws.on("open", r));
  ws.send("one"); ws.send(Buffer.from([9, 8, 7]));
  await wait(400); ws.close(); await wait(200);
  return { got, wsSeen: structuredClone(wsSeen) };
}
const wsPy = await wsTrip(pyPort), wsNode = await wsTrip(node.port);
// MOD sends text only; Tornado forwards a binary frame as a text frame (a bug), the Node relay keeps the frame type
const asText = (w: typeof wsPy) => JSON.stringify({ ...w, got: w.got.map((g) => g.replace(/^bin:/, "text:")) });
const wsSame = asText(wsPy) === asText(wsNode);
if (!wsSame) failed++;
console.log((wsSame ? "ok   " : "DIFF ") + "WebSocket relay (a binary frame keeps its type here)");
if (!wsSame) console.log("  tornado:", JSON.stringify(wsPy), "\n  node:   ", JSON.stringify(wsNode));

py.kill(); await node.close(); wss.clients.forEach((c) => c.terminate()); mod.closeAllConnections(); mod.close();
process.exit(failed ? 1 : 0);

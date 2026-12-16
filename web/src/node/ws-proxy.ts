// WebSocket side of the web server (web/serve.py's WsProxy): /websocket is relayed to MOD with the browser's Host and an Origin of the same host (MOD-UI checks it);
// /_rack/ws is the router configuration service.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ConfigHub } from "./config-hub.ts";

export function attachWebSocketProxy(server: Server, opts: { mod: string; hub: ConfigHub | null }): () => void {
  const wss = new WebSocketServer({ noServer: true });          // check_origin: every origin is accepted
  const open = new Set<WebSocket>();

  function relay(browser: WebSocket, req: IncomingMessage) {
    const host = req.headers.host ?? "";
    const mod = new WebSocket(`ws://${opts.mod}/websocket`, { headers: { Host: host, Origin: `http://${host}` } });
    const pending: [RawData, boolean][] = [];                  // what the browser sends before MOD has answered the handshake
    browser.on("message", (data, isBinary) => { if (mod.readyState === WebSocket.OPEN) mod.send(data, { binary: isBinary }); else pending.push([data, isBinary]); });
    mod.on("open", () => { for (const [d, b] of pending.splice(0)) mod.send(d, { binary: b }); });
    mod.on("message", (data, isBinary) => { if (browser.readyState === WebSocket.OPEN) browser.send(data, { binary: isBinary }); });
    mod.on("close", () => browser.close());
    mod.on("error", () => browser.close());
    browser.on("close", () => mod.close());
    browser.on("error", () => mod.close());
  }

  function config(socket: WebSocket) {
    const hub = opts.hub!;
    const client = { send: (f: string) => socket.send(f), close: () => socket.close(1011, "internal error") };
    hub.join(client);
    socket.on("message", (data) => hub.frame(client, data.toString()));
    socket.on("close", () => hub.leave(client));
    socket.on("error", () => hub.leave(client));
  }

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const route = path === "/websocket" ? "mod" : path === "/_rack/ws" && opts.hub ? "config" : null;
    if (!route) { socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => { open.add(ws); ws.on("close", () => open.delete(ws)); if (route === "mod") relay(ws, req); else config(ws); });
  });
  return () => { for (const ws of open) ws.terminate(); wss.close(); };
}

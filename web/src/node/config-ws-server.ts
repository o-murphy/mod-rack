// RackWSServer's transport: a plain WebSocket server (any path, every origin) whose clients speak the router-config protocol of the hub.
import { WebSocketServer, type WebSocket } from "ws";
import type { ConfigHub } from "./config-hub.ts";

export interface ConfigWsServer { port: number; close(): Promise<void> }

export function startConfigWsServer(opts: { hub: ConfigHub; port: number; host?: string }): Promise<ConfigWsServer> {
  const { hub } = opts;
  return new Promise((done, fail) => {
    const wss = new WebSocketServer({ port: opts.port, host: opts.host ?? "0.0.0.0" });
    wss.on("error", fail);
    wss.on("connection", (socket: WebSocket) => {
      const client = { send: (f: string) => socket.send(f), close: () => socket.close(1011, "internal error") };
      hub.join(client);
      socket.on("message", (data) => hub.frame(client, data.toString()));
      socket.on("close", () => hub.leave(client));
      socket.on("error", () => hub.leave(client));
    });
    wss.on("listening", () => {
      const addr = wss.address();
      done({ port: typeof addr === "object" && addr ? addr.port : opts.port, close: () => new Promise<void>((ok) => { for (const c of wss.clients) c.terminate(); wss.close(() => ok()); }) });
    });
  });
}

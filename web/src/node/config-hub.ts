// The router configuration for network clients: one config service, many connections. A WebSocket client (the web UI's `config_get` / `config_set` ...) and the HTTP
// endpoint /_rack/config go through the same `handle`, and a change that succeeds is broadcast to every connected WebSocket client (service.py's `_broadcast`).
import { createConfigService, ProtocolCrash, type ConfigServiceOptions } from "./config-service.ts";

export interface HubClient { send(frame: string): void; close(): void }

export interface ConfigHub {
  /** the config frame as a new client gets it */
  current(): string;
  /** a WebSocket client connected / left */
  join(client: HubClient): void;
  leave(client: HubClient): void;
  /** a frame from a WebSocket client; a Python-style crash closes that client */
  frame(client: HubClient, raw: string): void;
  /** PUT /_rack/config: the same frame, the answer as an HTTP response */
  command(raw: string): { status: number; body: string };
}

export function createConfigHub(opts: ConfigServiceOptions): ConfigHub {
  const service = createConfigService(opts);
  const clients = new Set<HubClient>();
  const broadcast = (frames: string[]) => { for (const f of frames) for (const c of [...clients]) { try { c.send(f); } catch { clients.delete(c); } } };
  return {
    current: () => service.connect()[0],
    join(client) { clients.add(client); for (const f of service.connect()) client.send(f); },
    leave(client) { clients.delete(client); },
    frame(client, raw) {
      try {
        const out = service.handle(raw);
        for (const f of out.reply) client.send(f);
        broadcast(out.broadcast);
      } catch (e) {
        if (!(e instanceof ProtocolCrash)) throw e;
        clients.delete(client);
        client.close();
      }
    },
    command(raw) {
      try {
        const out = service.handle(raw);
        broadcast(out.broadcast);
        const body = out.reply[0] ?? out.broadcast[0];
        return { status: out.reply.length && JSON.parse(body).error ? 400 : 200, body };
      } catch (e) {
        if (!(e instanceof ProtocolCrash)) throw e;
        return { status: 500, body: JSON.stringify({ error: e.message }) };
      }
    },
  };
}

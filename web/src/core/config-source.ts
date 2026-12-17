// Where the router configuration comes from. The UI and the engine read it through this interface and never touch a storage directly
// (docs/client-router-design.md, section 5). Implementations: the router on :9000 (here), later the host file behind /_rack/config and a Node file.
// DOM-free: needs only the WebSocket and timer globals (browsers and Node 24+ have both).
import { validateConfig } from "./config.ts";
import type { Config } from "./config.ts";

export interface ConfigState {
  /** null = the source is not reachable (no router answered yet, or the link dropped) */
  config: Config | null;
}

export interface ConfigSource {
  readonly kind: string;
  /** the last known state (config null until the first answer) */
  current(): ConfigState;
  /** called now and on every change; returns the unsubscribe function */
  subscribe(cb: (state: ConfigState) => void): () => void;
  /** stop reconnecting and close */
  close(): void;
}

export interface RouterSourceOptions {
  /** ws://host:9000 */
  url: string;
  /** ms between reconnects (default 5000) */
  retryMs?: number;
  /** tests inject a fake; defaults to the global WebSocket */
  WebSocketImpl?: typeof WebSocket;
  /** what `kind` says (default "router": the Python router's :9000; "host": the Node app's /_rack/ws) */
  kind?: string;
}

/** The Python router's config over its WebSocket: `{cmd:"config_get"}` -> `{event:"config", hardware, rack, plugins, ...}`. Reconnects by itself. */
export function createRouterConfigSource({ url, retryMs = 5000, WebSocketImpl, kind = "router" }: RouterSourceOptions): ConfigSource {
  const WS = WebSocketImpl || WebSocket;
  const subs = new Set<(s: ConfigState) => void>();
  let state: ConfigState = { config: null };
  let ws: WebSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined, closed = false;

  const set = (config: Config | null) => { state = { config }; for (const cb of [...subs]) cb(state); };

  const open = () => {
    if (closed) return;
    try { ws = new WS(url); } catch { timer = setTimeout(open, retryMs); return; }
    const mine = ws;
    mine.onopen = () => mine.send(JSON.stringify({ cmd: "config_get" }));
    mine.onmessage = (ev) => {
      let m: { event?: string; plugins?: unknown };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.event !== "config" || !Array.isArray(m.plugins)) return;
      try { set(validateConfig(m)); } catch { /* a config this client cannot read: keep the last state */ }
    };
    mine.onclose = () => { if (ws === mine) set(null); if (!closed) timer = setTimeout(open, retryMs); };
    mine.onerror = () => { try { mine.close(); } catch { /* already closed */ } };
  };
  open();

  return {
    kind,
    current: () => state,
    subscribe(cb) { subs.add(cb); cb(state); return () => { subs.delete(cb); }; },
    close() { closed = true; clearTimeout(timer); try { ws?.close(); } catch { /* ignore */ } },
  };
}

/** What the Node app says about itself at /_rack/info: does a router run there? `null` = no such endpoint (a plain MOD, or the old serve.py): there is no host config. */
export async function fetchRackInfo(baseUrl = "", fetchImpl: typeof fetch = (input, init) => fetch(input, init)): Promise<{ router: boolean } | null> {
  try {
    const r = await fetchImpl(`${baseUrl}/_rack/info`);
    if (!r.ok) return null;
    const j = await r.json() as { router?: unknown };
    return typeof j.router === "boolean" ? { router: j.router } : null;
  } catch { return null; }
}

/** The config the Node app keeps (one file for every client): its frames over `/_rack/ws`, the same as the router's. `origin` is "ws://host:port" (the page's own by default). */
export function createHostConfigSource(opts: { origin: string; retryMs?: number; WebSocketImpl?: typeof WebSocket }): ConfigSource {
  return createRouterConfigSource({ url: `${opts.origin}/_rack/ws`, retryMs: opts.retryMs, WebSocketImpl: opts.WebSocketImpl, kind: "host" });
}

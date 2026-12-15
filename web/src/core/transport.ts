// The wire to MOD: REST over fetch and the WebSocket with reconnect, behind one small interface (`Transport`).
// Mirrors src/mod_rack/mod_client.py (Client._get / _post / _parse_response, WsClient's URL, WsConnection's reconnect).
// DOM-free: it needs only the fetch, WebSocket and timer globals (browsers and Node 24+ have them); tests inject fakes.
import type { RestRequest } from "./protocol.ts";

export const DEFAULT_SERVER_URL = "http://127.0.0.1:18181";

export interface Transport {
  /** One REST call; the body is read like Client._parse_response (see `interpretResponse`). Rejects on a network error. */
  request(req: RestRequest): Promise<unknown>;
  /** GET an absolute URL and return the bytes (the MODEP file server on :8081). */
  download(url: string): Promise<Uint8Array>;
  /** One WS text command; false when the socket is not open (nothing is queued). */
  send(text: string): boolean;
  readonly connected: boolean;
  onMessage(cb: (text: string) => void): () => void;
  onOpen(cb: () => void): () => void;
  onClose(cb: () => void): () => void;
  /** open the WebSocket (and keep it open, with backoff, unless `autoReconnect` is off) */
  connect(): void;
  /** close it and stop reconnecting */
  disconnect(): void;
  readonly baseUrl: string;
  readonly wsUrl: string;
}

/** Client._parse_response for a non-image body: status >= 400 -> null; "true" / "false" -> a boolean; JSON -> its value; else the text, or null when empty. */
export function interpretResponse(status: number, text: string): unknown {
  if (status >= 400) return null;
  const t = text.trim();
  if (t.toLowerCase() === "true") return true;
  if (t.toLowerCase() === "false") return false;
  try { return JSON.parse(text); } catch { return t ? t : null; }
}

/** WsClient.ws_url: ws(s)://host:port/websocket. The port is the URL's own, else 443 for https and 18181 (MOD's port, not 80) for http. */
export function wsUrlFromBase(base: string = DEFAULT_SERVER_URL): string {
  const b = base || DEFAULT_SERVER_URL;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(b);
  if (!m) return `ws://${b.split(":")[0]}:18181/websocket`;                  // a bare "host:port" is read the way urlparse does (host only, default port)
  const secure = m[1].toLowerCase() === "https";
  const auth = m[2].slice(m[2].lastIndexOf("@") + 1);
  const pm = /^(.*?)(?::(\d+))?$/.exec(auth);
  const host = (pm?.[1] || "").toLowerCase();
  const port = pm?.[2] ? Number(pm[2]) : secure ? 443 : 18181;
  return `${secure ? "wss" : "ws"}://${host}:${port}/websocket`;
}

/** Client.download_file: the MODEP file server listens on :8081 of the same host. */
export function fileServerUrl(base: string, filepath: string): string {
  const [scheme, url] = base.split(":");
  return `${scheme}:${url}:8081/download/file/${filepath}`;
}

export interface TransportOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  /** extra request headers (Accept is always sent; a Node router may add a User-Agent) */
  headers?: Record<string, string>;
  /** a REST call that gets no answer after this long rejects. Default 0 = wait forever, exactly like Python's `requests` (some MOD endpoints never answer, e.g. removing a plugin that is not there; a caller that cannot afford to hang sets a limit) */
  timeoutMs?: number;
  autoReconnect?: boolean;
  reconnectMs?: number;
  maxReconnectMs?: number;
}

export function createTransport(opts: TransportOptions = {}): Transport {
  const baseUrl = (opts.baseUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const doFetch = opts.fetchImpl || ((...a: Parameters<typeof fetch>) => fetch(...a));
  const WS = opts.WebSocketImpl || WebSocket;
  const headers = { Accept: "application/json, text/plain, */*", ...opts.headers };
  const wsUrl = wsUrlFromBase(baseUrl);
  const timeoutMs = opts.timeoutMs ?? 0;
  const auto = opts.autoReconnect !== false, baseDelay = opts.reconnectMs ?? 2000, maxDelay = opts.maxReconnectMs ?? 30000;

  const msgCbs = new Set<(t: string) => void>(), openCbs = new Set<() => void>(), closeCbs = new Set<() => void>();
  let ws: WebSocket | undefined, open = false, run = false, delay = baseDelay, timer: ReturnType<typeof setTimeout> | undefined;
  const sub = <T>(set: Set<T>, cb: T) => { set.add(cb); return () => { set.delete(cb); }; };

  const url = (req: RestRequest) => {
    const q = req.params ? new URLSearchParams(Object.entries(req.params).map(([k, v]) => [k, String(v)])).toString() : "";
    return baseUrl + req.path + (q ? "?" + q : "");
  };

  async function request(req: RestRequest): Promise<unknown> {
    const init: RequestInit = req.method === "POST" ? { method: "POST", body: req.body, headers: { ...headers, "Content-Type": "text/plain" } } : { headers };
    const ctl = new AbortController(), timer = timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : undefined;
    try {
      const r = await doFetch(url(req), { ...init, signal: ctl.signal });
      if (r.status >= 400) return null;
      if ((r.headers.get("Content-Type") || "").includes("image/")) return new Uint8Array(await r.arrayBuffer());
      return interpretResponse(r.status, await r.text());
    } catch (e) {
      if (ctl.signal.aborted) throw new Error(`${req.path}: no answer in ${timeoutMs} ms`);
      throw e;
    } finally { clearTimeout(timer); }
  }

  function connectNow() {
    if (!run) return;
    let sock: WebSocket;
    try { sock = new WS(wsUrl); } catch { schedule(); return; }
    ws = sock;
    sock.onopen = () => { open = true; delay = baseDelay; for (const cb of [...openCbs]) cb(); };
    sock.onmessage = (e) => { if (typeof e.data === "string") for (const cb of [...msgCbs]) cb(e.data); };
    sock.onerror = () => { /* the close event follows */ };
    sock.onclose = () => {
      if (ws !== sock) return;
      const was = open; open = false;
      if (was) for (const cb of [...closeCbs]) cb();
      schedule();
    };
  }
  function schedule() {
    if (!run || !auto) return;
    timer = setTimeout(connectNow, delay);
    delay = Math.min(delay * 2, maxDelay);                                   // exponential backoff, reset on a successful open
  }

  return {
    baseUrl, wsUrl,
    request,
    async download(u) {
      const ctl = new AbortController(), timer = timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : undefined;
      try { const r = await doFetch(u, { headers, signal: ctl.signal }); return new Uint8Array(await r.arrayBuffer()); } finally { clearTimeout(timer); }
    },
    send(text) {
      if (!open || !ws) return false;
      try { ws.send(text); return true; } catch { return false; }
    },
    get connected() { return open; },
    onMessage: (cb) => sub(msgCbs, cb), onOpen: (cb) => sub(openCbs, cb), onClose: (cb) => sub(closeCbs, cb),
    connect() { if (run) return; run = true; delay = baseDelay; connectNow(); },
    disconnect() {
      run = false; clearTimeout(timer);
      const was = open; open = false;
      try { ws?.close(); } catch { /* already closed */ }
      if (was) for (const cb of [...closeCbs]) cb();
    },
  };
}

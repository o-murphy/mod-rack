// The wire to MOD: REST over fetch and the WebSocket with reconnect, behind one small interface (`Transport`).
// Mirrors src/mod_rack/mod_client.py (Client._get / _post / _parse_response, WsClient's URL, WsConnection's reconnect).
// DOM-free: it needs only the fetch, WebSocket and timer globals (browsers and Node 24+ have them); tests inject fakes.
import type { RestRequest } from "./protocol.ts";

export const DEFAULT_SERVER_URL = "http://127.0.0.1:18181";

/** HEADERS of mod_client.py. A browser ignores the User-Agent (it is a forbidden header); the Node adapter sends all three. */
export const PYTHON_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "User-Agent": "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0",
};

/** urllib.parse.quote_plus: what `requests` puts in a query string (a space is "+", `~` stays, `!'()*` are escaped). */
export function quotePlus(s: string): string {
  return encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** The URL `requests.get(base + path, params=...)` calls. */
export function requestUrl(baseUrl: string, req: RestRequest): string {
  const q = req.params ? Object.entries(req.params).map(([k, v]) => quotePlus(k) + "=" + quotePlus(String(v))).join("&") : "";
  return baseUrl + req.path + (q ? "?" + q : "");
}

/** Client._get_version: MOD answers `/` with a redirect whose Location carries `v=<version>`; "0.0.0" when it cannot be read.
 *  (A browser hides the Location of a redirect, so there it is always "0.0.0"; Node and Deno can read it.) */
export async function detectVersion(baseUrl: string, fetchImpl: typeof fetch = (input, init) => fetch(input, init), headers: Record<string, string> = PYTHON_HEADERS, log?: ModLog): Promise<string> {
  try {
    const r = await fetchImpl(baseUrl, { headers, redirect: "manual" });
    if (r.status === 301 || r.status === 302) {
      const location = r.headers.get("Location") || "";
      let dec = location;
      try { dec = decodeURIComponent(location); } catch { /* keep it raw */ }       // urllib.parse.unquote does not turn "+" into a space
      const version = dec.split("v=").pop() as string;
      log?.("info", "[MOD HTTP] Detected MOD Version: %s", version);
      return version;
    }
  } catch (err) { log?.("warning", "[MOD HTTP] Could not resolve version: %s", err); }
  return "0.0.0";
}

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
  /** Client._get_version over this transport's fetch and headers ("0.0.0" when the redirect cannot be read) */
  detectVersion?(): Promise<string>;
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

/** The `_log.<level>(fmt, *args)` calls of mod_client.py; the Node CLI routes them to its logger, a browser leaves them out. */
export type ModLog = (level: "debug" | "info" | "warning" | "error", fmt: string, ...args: unknown[]) => void;

export interface TransportOptions {
  /** the WebSocket address when it is not `wsUrlFromBase(baseUrl)` (a page served by the Node app reaches MOD's socket on its own origin, /websocket) */
  wsUrl?: string;
  /** where Client / WsClient / WsConnection log to (the `[MOD WS]` / `[MOD HTTP]` lines) */
  log?: ModLog;
  /** `mod_client.truncate`, used to shorten what a `[MOD HTTP] RESP OK` line shows */
  truncate?: (v: unknown) => string;
  /** WsConnection._is_recoverable: false stops the reconnecting after this connect error (a browser cannot see why a socket failed, so it has none) */
  recoverable?: (error: unknown) => boolean;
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
  const wsUrl = opts.wsUrl ?? wsUrlFromBase(baseUrl);
  const timeoutMs = opts.timeoutMs ?? 0;
  const log: ModLog = opts.log ?? (() => {}), truncate = opts.truncate ?? ((v) => String(v));
  let wsLogged = false;
  const logWsUrl = () => { if (!wsLogged) { wsLogged = true; log("info", "[MOD WS] %s", wsUrl); } };   // Client.__init__ asks for the version first, then WsClient names its URL
  const auto = opts.autoReconnect !== false, baseDelay = opts.reconnectMs ?? 2000, maxDelay = opts.maxReconnectMs ?? 30000;

  const msgCbs = new Set<(t: string) => void>(), openCbs = new Set<() => void>(), closeCbs = new Set<() => void>();
  let shouldReconnect = true;
  let ws: WebSocket | undefined, open = false, run = false, delay = baseDelay, timer: ReturnType<typeof setTimeout> | undefined;
  const sub = <T>(set: Set<T>, cb: T) => { set.add(cb); return () => { set.delete(cb); }; };

  const url = (req: RestRequest) => requestUrl(baseUrl, req);

  async function request(req: RestRequest): Promise<unknown> {
    const init: RequestInit = req.method === "POST" ? { method: "POST", body: req.body, headers: { ...headers, "Content-Type": "text/plain" } } : { headers };
    const ctl = new AbortController(), timer = timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : undefined;
    if (req.method === "POST") log("debug", "[MOD HTTP] POST: %s, payload=%s", baseUrl + req.path, req.body);
    else log("debug", "[MOD HTTP] GET: %s, params=%s", baseUrl + req.path, req.params ?? {});
    try {
      const r = await doFetch(url(req), { ...init, signal: ctl.signal });
      if (r.status >= 400) { log("error", "[MOD HTTP] RESP: code=%s", r.status); return null; }
      const type = r.headers.get("Content-Type") || "";
      if (type.includes("image/")) return Object.assign(new Uint8Array(await r.arrayBuffer()), { contentType: type });      // the bytes; the type is kept for effect_image_size
      const out = interpretResponse(r.status, await r.text());
      if (typeof out === "boolean") log("debug", "[MOD HTTP] RESP OK: %s", out ? "True" : "False");
      else if (out !== null && typeof out !== "string") log("debug", "[MOD HTTP] RESP OK: %r", truncate(out));
      else log("debug", "[MOD HTTP] RESP OK: %s", truncate(out ?? ""));
      return out;
    } catch (e) {
      if (ctl.signal.aborted) throw new Error(`${req.path}: no answer in ${timeoutMs} ms`);
      throw e;
    } finally { clearTimeout(timer); }
  }

  function connectNow() {
    if (!run) return;
    let sock: WebSocket;
    shouldReconnect = true;                                                  // _run_loop resets it before every attempt
    try { sock = new WS(wsUrl); } catch { schedule(); return; }
    ws = sock;
    sock.onopen = () => { open = true; delay = baseDelay; log("info", "[MOD WS] Connected to WebSocket: %s", wsUrl); for (const cb of [...openCbs]) cb(); };
    sock.onmessage = (e) => { if (typeof e.data === "string") { log("debug", "[MOD WS] << %s", e.data); for (const cb of [...msgCbs]) cb(e.data); } };
    sock.onerror = (e) => {                                                  // the close event follows
      if (ws !== sock) return;
      const err = (e as { error?: unknown }).error ?? e;
      if (opts.recoverable) shouldReconnect = opts.recoverable(err);
      log("error", "[MOD WS] Websocket error: %s", (err as { message?: string })?.message ?? err);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      open = false;
      log("info", "[MOD WS] 🔌 WebSocket connection closed");
      for (const cb of [...closeCbs]) cb();                                  // WsConnection._handle_close: every close, also of an attempt that never opened
      if (run && auto && !shouldReconnect) { run = false; log("error", "[MOD WS] Non-recoverable error, stopping reconnect attempts"); return; }   // the loop ends; connect() can start it again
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
    detectVersion: async () => { try { return await detectVersion(baseUrl, doFetch, headers, log); } finally { logWsUrl(); } },
    async download(u) {
      const ctl = new AbortController(), timer = timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : undefined;
      try { const r = await doFetch(u, { headers, signal: ctl.signal }); return new Uint8Array(await r.arrayBuffer()); } finally { clearTimeout(timer); }
    },
    send(text) {
      if (!open || !ws) return false;
      try { ws.send(text); log("debug", "[MOD WS] >> %s", text); return true; } catch { return false; }
    },
    get connected() { return open; },
    onMessage: (cb) => sub(msgCbs, cb), onOpen: (cb) => sub(openCbs, cb), onClose: (cb) => sub(closeCbs, cb),
    connect() { if (run) return; run = true; logWsUrl(); connectNow(); },                // the backoff is reset by a successful open only, as in WsConnection
    disconnect() {
      run = false; clearTimeout(timer);
      open = false;                                                          // _connected.clear(); the close callback follows from the socket
      try { ws?.close(); } catch { /* already closed */ }
    },
  };
}

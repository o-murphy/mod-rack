// The Node side of the wire to MOD: the browser-agnostic `createTransport` plus what only Node can do —
// a WebSocket that sends websocket-client's Origin header, MOD-down errors told apart (WsConnection._is_recoverable),
// and the `[MOD ...]` log lines routed to the logger.
import { WebSocket as NodeWs } from "ws";
import { createTransport, PYTHON_HEADERS, type ModLog, type Transport, type TransportOptions } from "../core/transport.ts";
import { logger, truncate } from "./logger.ts";

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EAI_NODATA", "EAI_SERVICE", "EAI_FAMILY", "EAI_BADFLAGS"]);
const TLS_CODE = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|EPROTO|HOSTNAME_MISMATCH|ERR_OSSL)/;

/** WsConnection._is_recoverable: DNS errors and TLS errors are not worth retrying; a handshake answered 401 / 403 / 404 neither;
 *  a refused connection, every other network error and anything unknown are. */
export function isRecoverable(error: unknown): boolean {
  const err = error as { code?: string; message?: string; errors?: { code?: string }[] } | null;
  const codes = [err?.code, ...(err?.errors ?? []).map((e) => e.code)].filter(Boolean) as string[];
  if (codes.includes("ECONNREFUSED")) return true;                         // ConnectionRefusedError is an OSError, but recoverable
  if (codes.some((c) => DNS_CODES.has(c))) return false;                  // socket.gaierror
  if (codes.some((c) => TLS_CODE.test(c))) return false;                  // ssl.SSLError
  if (codes.length) return true;                                          // any other OSError
  return !/Unexpected server response: (401|403|404)\b/.test(err?.message ?? "");   // WebSocketBadStatusException
}

/** websocket-client sends `Origin: http(s)://host[:port]` (the port only when it is not 80 / 443) */
export function originOf(url: string): string {
  const u = new URL(url);
  const secure = u.protocol === "wss:";
  const port = u.port && Number(u.port) !== (secure ? 443 : 80) ? ":" + u.port : "";
  return `${secure ? "https" : "http"}://${u.hostname}${port}`;
}

class PythonWebSocket extends NodeWs {
  constructor(url: string) { super(url, { headers: { Origin: originOf(url) } }); }
}

/** mod_client's `_log` (logger "mod-rack.mod_rack.mod_client") */
export const modLog: ModLog = (level, fmt, ...args) => { logger.getChild("mod_rack.mod_client")[level](fmt, ...args); };

export function createNodeTransport(opts: TransportOptions = {}): Transport {
  return createTransport({
    WebSocketImpl: PythonWebSocket as unknown as typeof WebSocket,
    headers: { ...PYTHON_HEADERS, ...opts.headers },
    log: modLog, truncate, recoverable: isRecoverable,
    ...opts,
  });
}

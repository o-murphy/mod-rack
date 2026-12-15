// The MOD protocol, pure: the parser for WS events, the builders for WS text commands and REST requests.
// Mirrors src/mod_rack/mod_client.py (WsProtocol.parse, Client.effect_*, WsClient.*). Python is the reference: tests/gen_protocol_golden.py
// writes vectors from the real classes and web/tests/protocol.test.js replays them.
// No DOM, no network: the transport (core/transport.ts) carries these strings.
import type { WsEvent } from "./types.ts";

export const GRAPH_PREFIX = "/graph/";
export function stripPrefix(s: string): string { return s.startsWith(GRAPH_PREFIX) ? s.slice(GRAPH_PREFIX.length) : s; }

// ---------- numbers the way Python reads them (float("1e3") ok, float("1x") a ValueError) ----------
const FLOAT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const INT_RE = /^[+-]?\d+$/;
/** NaN when Python's float() would raise */
export function pyFloat(s: string | undefined): number {
  if (s === undefined) return NaN;
  if (FLOAT_RE.test(s)) return Number(s);
  const w = s.toLowerCase();
  if (/^[+-]?(inf|infinity)$/.test(w)) return w.startsWith("-") ? -Infinity : Infinity;
  return NaN;                                    // includes "nan": no event carries NaN on purpose
}
/** NaN when Python's int() would raise */
export function pyInt(s: string | undefined): number { return s !== undefined && INT_RE.test(s) ? Number(s) : NaN; }

/** Python's str(float(x)): 150 -> "150.0" (MOD accepts both, the same text keeps command logs comparable) */
export function pyFloatStr(n: number): string { return Number.isInteger(n) && Math.abs(n) < 1e16 ? n.toFixed(1) : String(n); }

// ---------- WS events (MOD -> us) ----------
/** null = not an event we model (unknown, or malformed like Python's None) */
export function parseWs(message: string): WsEvent | null {
  const parts = message.trim().split(/\s+/);
  const n = parts.length;
  switch (parts[0]) {
    case "ping": return { type: "ping" };
    case "stats": {
      if (n < 3) return null;
      const cpu = pyFloat(parts[1]), xruns = pyInt(parts[2]);
      return Number.isNaN(cpu) || Number.isNaN(xruns) ? null : { type: "stats", cpu, xruns };                 // stats <cpu %> <xruns>
    }
    case "sys_stats": {                          // sys_stats <ram %> <cpu kHz|0> <temp m°C|0>   (devices only)
      if (n < 4) return null;
      const mem = pyFloat(parts[1]), freq = pyInt(parts[2]), temp = pyInt(parts[3]);
      return Number.isNaN(mem) || Number.isNaN(freq) || Number.isNaN(temp) ? null : { type: "sysStats", mem, freq, temp };
    }
    case "data_ready": {
      const value = pyInt(parts[1]);
      return n < 2 || Number.isNaN(value) ? null : { type: "dataReady", value };
    }
    case "loading_start": return { type: "loadingStart" };
    case "loading_end": return { type: "loadingEnd" };
    case "resetConnections": return { type: "resetConnections" };
    case "add_hw_port": {                        // add_hw_port /graph/capture_1 audio 0 Capture_1 1   (dir 0 = source/capture, 1 = sink/playback)
      if (n < 6 || !["audio", "midi", "cv"].includes(parts[2])) return null;
      const dir = pyInt(parts[3]), index = pyInt(parts[5]);
      return Number.isNaN(dir) || Number.isNaN(index) ? null : { type: "hwPort", path: stripPrefix(parts[1]), kind: parts[2], dir, name: parts[4], index };
    }
    case "remove_hw_port": return n >= 2 ? { type: "hwPortRemove", path: stripPrefix(parts[1]) } : null;
    case "plugin_pos": {                         // plugin_pos /graph/label x y
      if (n < 4) return null;
      const x = pyFloat(parts[2]), y = pyFloat(parts[3]);
      return Number.isNaN(x) || Number.isNaN(y) ? null : { type: "pos", label: stripPrefix(parts[1]), x, y };
    }
    case "add": {                                // add /graph/label uri x y [bypass ...]
      if (n < 3) return null;
      let x = pyFloat(parts[3]), y = pyFloat(parts[4]);
      if (Number.isNaN(x) || Number.isNaN(y)) { x = 0; y = 0; }
      return { type: "add", label: stripPrefix(parts[1]), uri: parts[2], x, y, bypassed: Number(parts[5]) > 0 };   // the initial bypass state is the 5th field after the uri (not read by Python)
    }
    case "remove":                               // remove /graph/label | remove :all
      if (n === 2 && parts[1] === ":all") return { type: "removeAll" };
      return n >= 2 ? { type: "remove", label: stripPrefix(parts[1]) } : null;
    case "connect": case "disconnect":           // connect /graph/<a>/<port> /graph/<b>/<port>   (replayed for the whole graph on connect)
      return n >= 3 ? { type: parts[0], src: stripPrefix(parts[1]), dst: stripPrefix(parts[2]) } : null;
    case "param_set": case "output_set": {       // param_set /graph/label symbol value   (output_set: monitored output ports)
      if (n < 4) return null;
      const value = pyFloat(parts[3]);
      if (Number.isNaN(value)) return null;
      return { type: parts[0] === "param_set" ? "param" : "output", label: stripPrefix(parts[1]), symbol: parts[2], value };   // symbol ":bypass" = the bypass switch (on when value > 0.5)
    }
    // ---- not in the Python parser (they are UnknownEvent there): the UI uses them ----
    case "patch_set": {                          // patch_set /graph/label <writable 0|1> <uri> <type char> <value (may contain spaces)>
      const m = /^patch_set (\S+) (\d) (\S+) (\S) ([\s\S]*)$/.exec(message);
      return m ? { type: "patch", label: stripPrefix(m[1]), uri: m[3], vtype: m[4], value: m[5] } : null;
    }
    case "transport":                            // transport <rolling 0|1> <beats per bar> <bpm> <sync mode>   (Python builds the event but forgets to return it)
      return { type: "transport", rolling: Number(parts[1]) !== 0, bpb: parseFloat(parts[2]), bpm: parseFloat(parts[3]) };
    case "preset":                               // preset /graph/label <uri | null>: the plugin's current preset changed
      return parts[1] ? { type: "preset", label: stripPrefix(parts[1]), uri: parts[2] && parts[2] !== "null" ? parts[2] : "" } : null;
    default: return null;
  }
}

/** The bypass switch of a `param` event. */
export const isBypassOn = (value: number): boolean => value > 0.5;

// ---------- WS commands (us -> MOD) ----------
export const cmd = {
  paramSet: (label: string, symbol: string, value: number | string): string => `param_set /graph/${label}/${symbol} ${value}`,
  bypass: (label: string, bypass: boolean): string => cmd.paramSet(label, ":bypass", bypass ? 1 : 0),
  pluginPos: (label: string, x: number, y: number): string => `plugin_pos /graph/${label} ${pyFloatStr(Number(x))} ${pyFloatStr(Number(y))}`,
  patchSet: (label: string, uri: string, path: string): string => `patch_set /graph/${label} ${uri} p ${path}`,    // 'p' = atom:Path
  patchGet: (label: string, uri: string): string => `patch_get /graph/${label} ${uri}`,
};

// ---------- REST requests (us -> MOD) ----------
export interface RestRequest { method: "GET" | "POST"; path: string; params?: Record<string, string | number>; body?: string }

export const rest = {
  effectList: (): RestRequest => ({ method: "GET", path: "/effect/list" }),
  effectGet: (uri: string, version?: string): RestRequest => ({ method: "GET", path: "/effect/get", params: version === undefined ? { uri } : { uri, version } }),
  effectImage: (uri: string, filename = "screenshot.png"): RestRequest => ({ method: "GET", path: `/effect/image/${filename}`, params: { uri } }),
  effectAdd: (label: string, uri: string, x = 200, y = 400): RestRequest => ({ method: "GET", path: `/effect/add//graph/${label}`, params: { uri, x, y } }),
  effectRemove: (label: string): RestRequest => ({ method: "GET", path: `/effect/remove//graph/${label}` }),
  effectConnect: (output: string, input: string): RestRequest => ({ method: "GET", path: `/effect/connect//graph/${output},/graph/${input}` }),
  effectDisconnect: (output: string, input: string): RestRequest => ({ method: "GET", path: `/effect/disconnect//graph/${output},/graph/${input}` }),
  effectParamSet: (label: string, symbol: string, value: number | string): RestRequest => ({ method: "POST", path: "/effect/parameter/set/", body: `/graph/${label}/${symbol}/${value}` }),
  effectBypass: (label: string, bypass: boolean): RestRequest => rest.effectParamSet(label, ":bypass", bypass ? 1 : 0),
  effectPresetLoad: (label: string, presetUri: string): RestRequest => ({ method: "GET", path: `/effect/preset/load//graph/${label}`, params: { uri: presetUri } }),
  effectPosition: (label: string, x: number, y: number): RestRequest => ({ method: "GET", path: `/effect/position//graph/${label}/${x}/${y}` }),   // the fallback of plugin_pos
  ping: (): RestRequest => ({ method: "GET", path: "/ping" }),
  reset: (): RestRequest => ({ method: "GET", path: "/reset" }),
};

// The MOD client: the calls the router needs (effect add / remove / connect / disconnect / position / parameters) and the typed event stream.
// Mirrors Client / WsClient of src/mod_rack/mod_client.py over a `Transport`; only the calls the Python router uses are ported
// (pedalboard, snapshot, bank and MIDI-learn calls are not used by it). DOM-free.
//
// Difference from Python on purpose: WsClient replays the events it has seen to a listener that registers later (the Orchestrator starts in a
// thread). Here everything is single-threaded: register the listeners first, then `connect()`; MOD replays the whole graph on every connect.
import { cmd, parseWs, rest } from "./protocol.ts";
import type { Transport } from "./transport.ts";
import { fileServerUrl } from "./transport.ts";
import type { WsEvent } from "./types.ts";

type EventOf<T extends WsEvent["type"]> = Extract<WsEvent, { type: T }>;

export interface ModClientOptions {
  transport: Transport;
  /** MOD's version string, sent with /effect/get (cache busting); "0.0.0" when unknown, as in Python */
  version?: string;
  log?: (msg: string) => void;
}

export function createModClient({ transport, version = "0.0.0", log = () => {} }: ModClientOptions) {
  const listeners = new Map<string, Set<(ev: never) => void>>();
  const anyListeners = new Set<(ev: WsEvent) => void>();

  transport.onMessage((text) => {
    const ev = parseWs(text);
    if (!ev) return;
    if (ev.type === "ping") transport.send("pong");
    for (const cb of [...anyListeners]) cb(ev);
    for (const cb of [...(listeners.get(ev.type) || [])]) (cb as (e: WsEvent) => void)(ev);
  });

  const ok = (v: unknown) => v === true;

  return {
    version,
    transport,

    // ---------- events ----------
    /** listen to one event type; returns the unsubscribe function */
    on<T extends WsEvent["type"]>(type: T, cb: (ev: EventOf<T>) => void): () => void {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(cb as (ev: never) => void);
      return () => { set.delete(cb as (ev: never) => void); };
    },
    /** listen to every parsed event */
    onAny(cb: (ev: WsEvent) => void): () => void { anyListeners.add(cb); return () => { anyListeners.delete(cb); }; },
    connect: () => transport.connect(),
    disconnect: () => transport.disconnect(),

    // ---------- REST (Client.*) ----------
    async effectList(): Promise<unknown[]> { const d = await transport.request(rest.effectList()); return Array.isArray(d) ? d : []; },
    effectGet: (uri: string) => transport.request(rest.effectGet(uri, version)),
    effectImage: (uri: string, filename = "screenshot.png") => transport.request(rest.effectImage(uri, filename)),
    /** [width, height] of a PNG, [0, 0] when it cannot be read (never throws, like Python) */
    async effectImageSize(uri: string, filename = "screenshot.png"): Promise<[number, number]> {
      try {
        const d = await transport.request(rest.effectImage(uri, filename));
        const png = d instanceof Uint8Array && d.length >= 24 && d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47;
        if (!png) return [0, 0];
        const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
        return [v.getUint32(16), v.getUint32(20)];
      } catch { return [0, 0]; }
    },
    effectAdd: (label: string, uri: string, x = 200, y = 400) => transport.request(rest.effectAdd(label, uri, x, y)),
    async effectRemove(label: string): Promise<boolean> { return ok(await transport.request(rest.effectRemove(label))); },
    async effectConnect(output: string, input: string): Promise<boolean> { return ok(await transport.request(rest.effectConnect(output, input))); },
    async effectDisconnect(output: string, input: string): Promise<boolean> { return ok(await transport.request(rest.effectDisconnect(output, input))); },
    effectParamSet: (label: string, symbol: string, value: number | string) => transport.request(rest.effectParamSet(label, symbol, value)),
    effectBypass: (label: string, bypass: boolean) => transport.request(rest.effectBypass(label, bypass)),
    effectPresetLoad: (label: string, presetUri: string) => transport.request(rest.effectPresetLoad(label, presetUri)),
    /** WS `plugin_pos` when the socket is open (real-time placement), else the REST fallback */
    async effectPosition(label: string, x: number, y: number): Promise<unknown> {
      try { if (transport.send(cmd.pluginPos(label, x, y))) return true; } catch (e) { log(`position over WS failed, using REST: ${e}`); }
      return transport.request(rest.effectPosition(label, x, y));
    },
    ping: () => transport.request(rest.ping()),
    reset: () => transport.request(rest.reset()),
    /** Client.download_file: a file from the MODEP file server (:8081 of the MOD host); the bytes */
    downloadFile: (filepath: string) => transport.download(fileServerUrl(transport.baseUrl, filepath)),

    // ---------- WS commands (WsClient.*) ----------
    ws: {
      effectParamSet: (label: string, symbol: string, value: number | string) => transport.send(cmd.paramSet(label, symbol, value)),
      effectBypass: (label: string, bypass: boolean) => transport.send(cmd.bypass(label, bypass)),
      pluginPos: (label: string, x: number, y: number) => transport.send(cmd.pluginPos(label, x, y)),
      patchGet: (label: string, uri: string) => transport.send(cmd.patchGet(label, uri)),
      patchSet: (label: string, uri: string, path: string) => transport.send(cmd.patchSet(label, uri, path)),
    },
  };
}

export type ModClient = ReturnType<typeof createModClient>;

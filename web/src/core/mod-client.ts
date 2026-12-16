// The MOD client: the calls the router needs (effect add / remove / connect / disconnect / position / parameters) and the typed event stream.
// Mirrors Client / WsClient of src/mod_rack/mod_client.py over a `Transport`; only the calls the Python router uses are ported
// (pedalboard, snapshot, bank and MIDI-learn calls are not used by it). DOM-free.
//
// Like WsClient, `on()` first hands the listener the events seen since the socket opened (StateSnapshot), so a listener may register
// after `connect()`. The snapshot keeps one event per identity (the dataclass equality of Python: e.g. param_set = label + symbol; a newer
// event replaces the older and moves to the end) and is cleared when the socket opens and when it closes. `onAny` is ours (the UI): no replay.
import { cmd, parseWs, rest } from "./protocol.ts";
import type { Transport } from "./transport.ts";
import { fileServerUrl } from "./transport.ts";
import type { WsEvent } from "./types.ts";

type EventOf<T extends WsEvent["type"]> = Extract<WsEvent, { type: T }>;

export interface ModClientOptions {
  transport: Transport;
  /** MOD's version string, sent with /effect/get (cache busting); "0.0.0" until `detectVersion()` finds it, as in Python */
  version?: string;
  log?: (msg: string) => void;
}

export function createModClient({ transport, version: initialVersion = "0.0.0", log = () => {} }: ModClientOptions) {
  let version = initialVersion;
  const listeners = new Map<string, Set<(ev: never) => void>>();
  const anyListeners = new Set<(ev: WsEvent) => void>();

  // StateSnapshot: bucket (a Python event class) -> identity -> event, in order of arrival
  const snapshot = new Map<string, Map<string, WsEvent>>();
  const bucketOf = (ev: WsEvent) => (ev.type === "param" && ev.symbol === ":bypass" ? "param:bypass" : ev.type);   // GraphParamSetBypassEvent is its own class
  const identity = (ev: WsEvent): string => {
    switch (ev.type) {
      case "add": case "remove": case "pos": return ev.label;
      case "param": case "output": return ev.label + "\u0000" + ev.symbol;
      case "connect": case "disconnect": return ev.src + "\u0000" + ev.dst;
      case "hwPort": case "hwPortRemove": return ev.path;
      case "ping": case "loadingStart": case "loadingEnd": case "removeAll": case "resetConnections":
      case "stats": case "sysStats": case "transport": case "dataReady": return "";     // no fields, or none that counts
      default: return JSON.stringify(ev);                                            // not modelled in Python (UnknownEvent): the whole message
    }
  };
  const remember = (ev: WsEvent) => {
    const b = bucketOf(ev), id = identity(ev);
    let m = snapshot.get(b);
    if (!m) snapshot.set(b, (m = new Map()));
    m.delete(id);                                                                      // a newer version goes to the end of the queue
    m.set(id, ev);
  };
  transport.onOpen(() => snapshot.clear());
  transport.onClose(() => snapshot.clear());

  transport.onMessage((text) => {
    const ev = parseWs(text);
    if (!ev) return;
    if (ev.type === "ping") transport.send("pong");
    remember(ev);
    for (const cb of [...anyListeners]) cb(ev);
    for (const cb of [...(listeners.get(ev.type) || [])]) (cb as (e: WsEvent) => void)(ev);
  });

  const ok = (v: unknown) => v === true;

  return {
    get version() { return version; },
    /** Client.__init__ does this on construction: ask MOD for its version (the redirect of `/`) */
    async detectVersion(): Promise<string> { if (transport.detectVersion) version = await transport.detectVersion(); return version; },
    transport,

    // ---------- events ----------
    /** listen to one event type (the events seen since the socket opened are replayed first); returns the unsubscribe function */
    on<T extends WsEvent["type"]>(type: T, cb: (ev: EventOf<T>) => void): () => void {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(cb as (ev: never) => void);
      for (const b of type === "param" ? ["param", "param:bypass"] : [type]) for (const ev of [...(snapshot.get(b)?.values() ?? [])]) cb(ev as EventOf<T>);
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
    /** Client.effect_image_size: [width, height] from bytes 16..24 when the answer is `image/png` and at least 24 bytes; else [0, 0] (never throws) */
    async effectImageSize(uri: string, filename = "screenshot.png"): Promise<[number, number]> {
      try {
        const d = await transport.request(rest.effectImage(uri, filename)) as (Uint8Array & { contentType?: string }) | null;
        if (d instanceof Uint8Array && (d.contentType || "").includes("image/png") && d.length >= 24) {
          const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
          return [v.getUint32(16), v.getUint32(20)];
        }
        return [0, 0];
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
      try { if (transport.send(cmd.pluginPos(label, x, y))) return true; } catch (e) { log(`[MOD WS] Position failed, using REST fallback: ${e}`); }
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

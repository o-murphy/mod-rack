// The router engine: a line-by-line TypeScript port of PluginSlot / HardwareSlot / Plugin.load_supported / Orchestrator / Rack
// of src/mod_rack/rack.py (+ plugin.py). Same handlers, same order of calls, same debounce, same quirks (marked "as in Python").
// The pure parts (layout, routing) are in routing.ts; the wire is a ModClient (mod-client.ts). DOM-free: browser, Node, Bun, Deno.
//
// Differences from Python that cannot be avoided, and nothing else:
//  * Python runs each WS handler to completion in one thread and the timers in others. Here the REST calls are async, so the WS events are
//    handled one after another through a queue (`enqueue`), which is what the single WS thread of Python does. Timers run on their own.
//  * `Clock` replaces threading.Timer so the tests can drive time.
//  * No threading.RLock: JS is single-threaded between awaits.
//  * The config comes in as a parsed `Config` (config.ts); `start()` fetches it from the MODEP file server when it is missing, as __init__ does.
import { getPluginByUri, getPluginsByCategory, listCategories, parseConfig } from "./config.ts";
import { validateEffect } from "./effect.ts";
import type { Config, PluginConfig } from "./config.ts";
import { parseControlPorts } from "./controls.ts";
import type { PortControl } from "./controls.ts";
import type { ModClient } from "./mod-client.ts";
import { isBypassOn, pyFloatStr } from "./protocol.ts";
import { connectionPairs, insertionCoords, moveSlot, normalize, planChain, sortSlots } from "./routing.ts";
import type { HwSpec, Kind, RSlot } from "./routing.ts";
import type { WsEvent } from "./types.ts";

export const DEFAULT_DEBOUNCE_DELAY = 0.1;     // seconds, as in mod_client.py

export type OrchestratorMode = "observer" | "manager";   // OBSERVER only watches, MANAGER aligns automatically

export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const systemClock: Clock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** PluginSlot (+ the data of its Plugin the router uses): a RSlot the engine mutates (x, y). */
export interface PluginSlot extends RSlot {
  uri: string;
  /** the /effect/get data (controls, name, ...), for the UI */
  effect: Record<string, unknown>;
  /** Plugin._controls: the control ports (inputs and outputs) by symbol, in index order, holding the last value MOD reported */
  controls: Map<string, PortControl>;
  /** Plugin._bypassed: the last bypass state MOD reported (not read from the `add` message, as in Python) */
  bypassed: boolean;
  /** Plugin.thumbnail: the plugin's thumbnail.png, fetched once and cached; null when it cannot be fetched */
  thumbnail: () => Promise<Uint8Array | null>;
  /** stops the plugin's event listeners (Python drops them when the Plugin is garbage collected) */
  dispose: () => void;
}

/** HardwareSlot: the ports (graph paths without "/graph/") of one side, in index order. */
export interface HardwareSlot {
  direction: "input" | "output";     // input = capture (a source of the graph), output = playback
  label: "hw_in" | "hw_out";
  audioPorts: string[];
  midiPorts: string[];
  cvPorts: string[];
  joinPorts: boolean;
}

const KINDS: Kind[] = ["audio", "midi", "cv"];
type PortList = { symbol: string; index: number }[];

/** PluginSlot._label_from_uri */
export function labelFromUri(uri: string): string {
  const path = uri.split("#")[0].replace(/\/+$/, "");
  const label = path.split("/").pop() as string;
  return label.replaceAll("#", "_").replaceAll(" ", "_").replaceAll("-", "_");
}

/** PluginSlot.is_pos_changed */
export const isPosChanged = (s: { x: number; y: number }, x: number, y: number) => Math.abs(s.x - x) >= 1.0 || Math.abs(s.y - y) >= 1.0;

const hwSpec = (h: HardwareSlot): HwSpec => ({ audio: h.audioPorts, midi: h.midiPorts, cv: h.cvPorts, join: h.joinPorts });

export type LogKind = "green" | "blue" | "red" | "yellow" | "debug" | "info" | "warning" | "error";

export interface OrchestratorOptions {
  client: ModClient;
  config?: Config | null;
  mode?: OrchestratorMode;
  clock?: Clock;
  /** DEFAULT_DEBOUNCE_DELAY, in seconds */
  debounceDelay?: number;
  /** `kind` mirrors Python: a colour is `_cp.green/blue/red/yellow` (printed and logged at `level`, DEBUG by default); "debug" / "info" / "warning" / "error" is a plain `_log.*` call. */
  log?: (msg: string, kind?: LogKind, level?: "warning" | "error") => void;
  /** 0 <= n < 1, for the random part of a new label */
  random?: () => number;
}

export function createRack(opts: OrchestratorOptions) {
  const { client, mode = "manager", clock = systemClock, debounceDelay = DEFAULT_DEBOUNCE_DELAY, log = () => {}, random = Math.random } = opts;
  let config: Config | null = opts.config ?? null;

  // Installed plugins cache (from server)
  let installedPlugins: any[] = [];

  // Flags
  let loading = true;
  let normalizing = false;
  let reorderTimer: unknown = null;
  let reconnectTimer: unknown = null;
  const orderChangeListeners = new Set<(slots: PluginSlot[]) => void>();

  // Slots and connections cache
  const hw = (direction: "input" | "output"): HardwareSlot => ({
    direction, label: direction === "input" ? "hw_in" : "hw_out", audioPorts: [], midiPorts: [], cvPorts: [], joinPorts: false,
  });
  const inputSlot = hw("input");
  const outputSlot = hw("output");
  let slots: PluginSlot[] = [];
  const connections = new Set<string>();       // "src dst", like Orchestrator._connections
  // every hardware port MOD announced, disabled or not (in announce order): a changed `disable_ports` rebuilds the slots' lists from it
  const hwSeen = new Map<string, { kind: string; dir: number; index: number }>();
  let appliedSig = "";                          // the hardware and plugin settings the slots were last built from (see refreshConfig)

  const cfg = (): Config => { if (!config) throw new Error("rack not started"); return config; };

  // ---------- startup ----------

  /** Orchestrator._fetch_config: from the MODEP file server (port 8081). */
  async function fetchConfig(): Promise<Config | null> {
    try {
      const data = await client.downloadFile("rack/config.toml");
      return parseConfig(new TextDecoder().decode(data));
    } catch (err) {
      log(`[ORCHESTRATOR] Could not fetch config from server: ${err}`, "error");
      return null;
    }
  }

  /** What Orchestrator.__init__ does before subscribing: the config (fetched when missing / without plugins) and the installed plugins. */
  async function init(): Promise<void> {
    await client.detectVersion();                       // Orchestrator.__init__ creates the Client first (Client.__init__ asks MOD for its version)
    if (!config || !config.plugins.length) {
      const fetched = await fetchConfig();
      if (fetched) config = config === null ? fetched : { hardware: config.hardware, rack: config.rack, plugins: fetched.plugins };
    }
    if (!config || !config.plugins.length) {
      throw new Error("No plugins configured. Provide a config file with [[plugins]] or ensure MODEP file server is available at port 8081.");
    }
    installedPlugins = await client.effectList();
    inputSlot.joinPorts = config.hardware.join_inputs;
    outputSlot.joinPorts = config.hardware.join_outputs;
    appliedSig = JSON.stringify([config.hardware, config.plugins]);
  }

  // ---------- the lock (threading.RLock of Python) ----------
  // Python's WS thread blocks in a handler while another thread holds the lock (e.g. reconnect_seamless applying its plan over REST), so the
  // cache is updated only after the plan. Here a handler awaits the lock; the sections are the same as the `with self._lock:` blocks.
  let lockTail: Promise<unknown> = Promise.resolve();
  const withLock = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const run = lockTail.then(fn);
    lockTail = run.then(() => {}, () => {});
    return run;
  };

  // ---------- event queue (the single WS thread of Python) ----------

  let queue: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => void | Promise<void>): Promise<void> =>
    (queue = queue.then(fn).catch((e) => log(`[ORCHESTRATOR] handler error: ${e}`, "error")));
  /** resolves when every event received so far has been handled */
  const idle = (): Promise<void> => queue;

  // ---------- handlers ----------

  function onLoadingStart() {          // with lock
    if (!loading) log("■ Reloading detected", "red");
    log("◷ Loading start, initializing...", "yellow");
    loading = true;
    normalizing = false;
    disposeAll();
    slots.length = 0;
    connections.clear();
  }

  async function onLoadingEnd() {
    log("● Loading end, monitoring...", "green");
    await withLock(() => { loading = false; });
    if (!loading) scheduleReorder(true);
  }

  function onResetConnections() {      // with lock
    connections.clear();
    scheduleReorder();
  }

  function onRemoveAll() {             // with lock
    disposeAll();
    slots.length = 0;
    scheduleReorder();
  }

  function onHwPortAdd(ev: Extract<WsEvent, { type: "hwPort" }>) {
    log(`+ HW ${ev.kind} ${ev.dir}: ${ev.path}, ${ev.name}, ${ev.index}`, "blue");
    // direction: 0 = INPUT (capture), 1 = OUTPUT (playback); anything else is ignored
    const slot = ev.dir === 0 ? inputSlot : ev.dir === 1 ? outputSlot : null;
    if (!slot) return;
    const list = ev.kind === "audio" ? slot.audioPorts : ev.kind === "midi" ? slot.midiPorts : ev.kind === "cv" ? slot.cvPorts : null;
    if (!list) return;
    hwSeen.set(ev.path, { kind: ev.kind, dir: ev.dir, index: ev.index });
    if (!cfg().hardware.disable_ports.includes(ev.path)) {
      if (!list.includes(ev.path)) list.splice(ev.index, 0, ev.path);       // list.insert(index, ...): past the end appends
    }
    scheduleReorder();
  }

  function onHwPortRemove(ev: Extract<WsEvent, { type: "hwPortRemove" }>) {
    log(`- HW port: ${ev.path}`, "red");
    hwSeen.delete(ev.path);
    // The event has only the name, no type / direction: search in both slots and all lists, first hit wins
    for (const slot of [inputSlot, outputSlot]) {
      let hit = false;
      for (const list of [slot.audioPorts, slot.midiPorts, slot.cvPorts]) {
        const i = list.indexOf(ev.path);
        if (i >= 0) { list.splice(i, 1); hit = true; break; }
      }
      if (hit) break;
    }
    scheduleReorder();
  }

  /** the ports of a plugin the router may link: all but the `disable_ports` of its whitelist entry, in index order */
  function enabledPorts(effect: { ports?: Record<string, { input?: PortList; output?: PortList }> }, pc: PluginConfig): RSlot["ports"] {
    const disabled = new Set(pc.disable_ports);
    const ports = {} as RSlot["ports"];
    for (const k of KINDS) {
      const g = (effect.ports && effect.ports[k]) || {};
      const pick = (l: PortList | undefined) => (l || []).filter((p) => !disabled.has(p.symbol)).sort((a, b) => a.index - b.index).map((p) => p.symbol);
      ports[k] = { in: pick(g.input), out: pick(g.output) };
    }
    return ports;
  }

  /** The hardware and plugin settings of the config changed (the panel, another client): rebuild what the slots took from them.
   *  Returns true when the graph has to be re-routed. The routing mode is not looked at here (its callers re-route for it). */
  function refreshConfig(): boolean {
    const c = cfg(), sig = JSON.stringify([c.hardware, c.plugins]);
    if (sig === appliedSig) return false;
    appliedSig = sig;
    inputSlot.joinPorts = c.hardware.join_inputs;
    outputSlot.joinPorts = c.hardware.join_outputs;
    for (const slot of [inputSlot, outputSlot]) { slot.audioPorts.length = 0; slot.midiPorts.length = 0; slot.cvPorts.length = 0; }
    for (const [path, { kind, dir, index }] of hwSeen) {                  // replay the announcements: the same insertion as onHwPortAdd
      const slot = dir === 0 ? inputSlot : outputSlot;
      const list = kind === "audio" ? slot.audioPorts : kind === "midi" ? slot.midiPorts : kind === "cv" ? slot.cvPorts : null;
      if (list && !c.hardware.disable_ports.includes(path) && !list.includes(path)) list.splice(index, 0, path);
    }
    for (const slot of slots) {
      const pc = getPluginByUri(c, slot.uri);
      if (!pc) continue;                                                    // removed from the whitelist: the slot stays as it is
      slot.ports = enabledPorts(slot.effect as never, pc); slot.join_in = pc.join_inputs; slot.join_out = pc.join_outputs;
    }
    return true;
  }

  /** Plugin.load_supported: the whitelist check, /effect/get and the screenshot size. null when not whitelisted. */
  async function loadSupported(uri: string, label: string): Promise<PluginSlot | null> {
    const pc = getPluginByUri(cfg(), uri);
    if (!pc) { log(`[PLUGIN] Plugin not in whitelist, ignoring: ${uri}`, "warning"); return null; }
    const effect = validateEffect(await client.effectGet(uri));          // Effect.model_validate: a bad answer throws, the plugin is not loaded (and not removed)
    const size = await client.effectImageSize(uri, "screenshot.png");
    const ports = enabledPorts(effect, pc);
    const controls = new Map<string, PortControl>();
    for (const c of parseControlPorts(effect as never, { filterGuiControls: cfg().rack.filter_gui_controls }).sort((a, b) => a.index - b.index)) controls.set(c.symbol, c);
    let thumb: Uint8Array | null = null;
    const slot: PluginSlot = {
      label, uri, x: 0, y: 0, size, ports, join_in: pc.join_inputs, join_out: pc.join_outputs, effect, controls, bypassed: false, dispose: () => {},
      async thumbnail() {
        try { if (thumb === null) { const d = await client.effectImage(uri, "thumbnail.png"); thumb = d instanceof Uint8Array ? d : null; } } catch { /* try / finally: return */ }
        return thumb;
      },
    };
    // Plugin._subscribe: listen to the parameter / output / bypass events of this plugin (the snapshot replays what MOD said before it was loaded)
    const offs = [
      client.on("param", (ev) => {
        if (ev.label !== slot.label) return;
        if (ev.symbol === ":bypass") slot.bypassed = isBypassOn(ev.value);          // _on_bypass_change
        else { const c = slot.controls.get(ev.symbol); if (c) c.value = ev.value; }   // _on_control_change
      }),
      client.on("output", (ev) => { if (ev.label === slot.label) { const c = slot.controls.get(ev.symbol); if (c) c.value = ev.value; } }),
    ];
    slot.dispose = () => { for (const off of offs) off(); };
    return slot;
  }

  const disposeAll = () => { for (const s of slots) s.dispose(); };

  async function onPluginAdd(ev: Extract<WsEvent, { type: "add" }>) {
    log(`+ Plugin: ${ev.label}`, "blue");
    // Check if such slot already exists
    let slot = getSlotByLabel(ev.label);
    if (!slot) {
      const loaded = await loadSupported(ev.uri, ev.label);
      if (!loaded) {
        log(`Can not load plugin: ${ev.label}, ${ev.uri}`, "red", "warning");
        // Defer removal - server may not be ready yet
        clock.setTimeout(() => { client.effectRemove(ev.label).catch((e) => log(`remove failed: ${e}`, "error")); }, DEFAULT_DEBOUNCE_DELAY * 1000);   // the constant, not the instance's delay (as in Python)
        return;
      }
      slot = loaded;
      slot.x = ev.x ?? 0;
      slot.y = ev.y ?? 0;
    }
    await withLock(() => { slots.push(slot); });       // as in Python: an existing slot is appended again (MOD never sends the same label twice)
    if (!loading) scheduleReorder(true);
  }

  async function onPluginRemove(ev: Extract<WsEvent, { type: "remove" }>) {
    log(`- Plugin: ${ev.label}`, "red");
    const slot = getSlotByLabel(ev.label);
    if (!slot) return;
    await withLock(() => { slots.splice(slots.indexOf(slot), 1); });
    slot.dispose();
    if (!loading) scheduleReorder(true);
  }

  function onConnect(ev: { src: string; dst: string }) {          // with lock
    log(`∞ Connected: ${ev.src} ⇢ ${ev.dst}`, "blue");
    const pair = ev.src + " " + ev.dst;
    if (!connections.has(pair)) {
      connections.add(pair);
      scheduleReconnect();
    }
  }

  function onDisconnect(ev: { src: string; dst: string }) {       // with lock
    log(`⊶ Disconnected: ${ev.src} ⥇ ${ev.dst}`, "red");
    connections.delete(ev.src + " " + ev.dst);
    scheduleReconnect();
  }

  /** Position change from WebSocket: updates the slot position and reorders the slots by the new coordinates. */
  async function onPositionChange(ev: Extract<WsEvent, { type: "pos" }>) {
    log(`⌖ Pos: ${ev.label}, (${ev.x}, ${ev.y})`, "yellow");
    const slot = getSlotByLabel(ev.label);
    if (!slot) return;
    await withLock(() => {
      if (isPosChanged(slot, ev.x, ev.y)) {
        log(`↻ Syncing pos: ${slot.label} to (${ev.x}, ${ev.y})`, "yellow");
        slot.x = ev.x;
        slot.y = ev.y;
      }
    });
    // Skip the reorder during normalization (we are sending, not receiving)
    if (!loading && !normalizing) scheduleReorder();
  }

  // ---------- subscribe (before connecting, so no initial message is missed) ----------

  function subscribe() {
    client.on("loadingStart", () => { enqueue(() => withLock(onLoadingStart)); });
    client.on("loadingEnd", () => { enqueue(onLoadingEnd); });
    client.on("hwPort", (ev) => { enqueue(() => onHwPortAdd(ev)); });
    client.on("hwPortRemove", (ev) => { enqueue(() => onHwPortRemove(ev)); });
    client.on("add", (ev) => { enqueue(() => onPluginAdd(ev)); });
    client.on("remove", (ev) => { enqueue(() => onPluginRemove(ev)); });
    client.on("removeAll", () => { enqueue(() => withLock(onRemoveAll)); });
    client.on("connect", (ev) => { enqueue(() => withLock(() => onConnect(ev))); });
    client.on("disconnect", (ev) => { enqueue(() => withLock(() => onDisconnect(ev))); });
    client.on("resetConnections", () => { enqueue(() => withLock(onResetConnections)); });
    client.on("pos", (ev) => { enqueue(() => onPositionChange(ev)); });
  }

  // ---------- layout ----------

  async function normalizeLayout(force = false) {
    if (loading) return;
    if (normalizing) return;
    if (mode !== "manager" && !force) return;
    log("↻ Normalization...", "green");
    const newPositions = normalize(slots);
    await requestUpdatePositions(newPositions);
  }

  async function requestUpdatePositions(positions: Record<string, [number, number]>) {
    normalizing = true;
    try {
      for (const [label, [x, y]] of Object.entries(positions)) {
        const slot = getSlotByLabel(label);
        if (!slot) continue;
        log(`⇅ Updating pos: (${slot.x}, ${slot.y}) -> (${x}, ${y})`, "yellow");
        if (isPosChanged(slot, x, y)) {
          slot.x = x;
          slot.y = y;
          await client.effectPosition(slot.label, x, y);
        }
      }
    } catch (err) {
      log(`⇅ Updating pos: error occured: ${err}`, "red", "error");
    } finally {
      await withLock(() => { normalizing = false; });
    }
  }

  async function reorderSlotsByPos(forceEmit = false) {
    // sort slots by pos
    let oldOrder: string[] = [], newOrder: string[] = [];
    await withLock(() => {
      oldOrder = slots.map((s) => s.label);
      slots = sortSlots(slots);
      newOrder = slots.map((s) => s.label);
    });

    // then normalize
    await normalizeLayout();

    // check order changed
    await withLock(() => {
      if (oldOrder.join("\u0000") !== newOrder.join("\u0000") || forceEmit || (!slots.length && oldOrder.length)) {
        scheduleReconnect();
        orderChangedEmit();
      }
    });
  }

  const ms = () => debounceDelay * 1000;

  function scheduleReconnect() {
    if (reconnectTimer) clock.clearTimeout(reconnectTimer);
    reconnectTimer = clock.setTimeout(() => { reconnectSeamless().catch((e) => log(`reconnect failed: ${e}`, "error")); }, ms());
  }

  function scheduleReorder(forceEmit = false) {
    if (reorderTimer) clock.clearTimeout(reorderTimer);
    // the timer calls reorder after the debounce delay of quiet
    reorderTimer = clock.setTimeout(() => { reorderSlotsByPos(forceEmit).catch((e) => log(`reorder failed: ${e}`, "error")); }, ms());
  }

  function orderChangedEmit() {
    log("⇅ Slots order changed", "green");
    for (const cb of [...orderChangeListeners]) cb(slots);
  }

  const getSlotByLabel = (label: string): PluginSlot | undefined => slots.find((s) => s.label === label);

  // ---------- routing ----------

  /** Synchronize the current connections on the server with the calculated ideal. */
  async function reconnectSeamless() {
    if (loading) return;
    if (mode !== "manager") return;
    if (cfg().rack.routing_mode === "patchbay") return;

    await withLock(async () => {              // the whole plan is applied under the lock: the events of our own cables wait until it is done
      log("∿ Calculating connections", "green");
      // 1. What to connect / disconnect: the "ideal" state of the chain against the Orchestrator cache
      const plan = planChain(slots, hwSpec(inputSlot), hwSpec(outputSlot), cfg().rack.routing_mode, connections);
      if (!plan.connect.length && !plan.disconnect.length) return;

      // 2. Apply: connect first, then disconnect (so the signal never drops)
      log("⧉ Syncing graph", "green");
      for (const [out, inp] of plan.connect) await client.effectConnect(out, inp);
      for (const [out, inp] of plan.disconnect) await client.effectDisconnect(out, inp);
      log("∿ Routing done", "green");
    });
  }

  const audioOf = (s: PluginSlot | HardwareSlot) =>
    "ports" in s ? { ins: s.ports.audio.in.map((p) => `${s.label}/${p}`), outs: s.ports.audio.out.map((p) => `${s.label}/${p}`), joinIn: s.join_in, joinOut: s.join_out }
      : s.direction === "input" ? { ins: [], outs: s.audioPorts, joinIn: false, joinOut: s.joinPorts } : { ins: s.audioPorts, outs: [], joinIn: s.joinPorts, joinOut: false };

  /** Proxy method for a point connection (e.g. when removing a plugin). */
  async function connectPair(src: PluginSlot | HardwareSlot, dst: PluginSlot | HardwareSlot) {
    if (cfg().rack.routing_mode === "patchbay") return;
    const a = audioOf(src), b = audioOf(dst);
    // Important: we don't add to the connections ourselves, we wait for the WS events
    for (const [out, inp] of connectionPairs(b.ins, a.outs, b.joinIn, a.joinOut)) await client.effectConnect(out, inp);
  }

  /** Remove all active connections based on the current cache (the caller holds the lock: RLock in Python). */
  async function disconnectEverythingLocked() {
    if (cfg().rack.routing_mode === "patchbay") return;
    if (!connections.size) return;
    log(`[ORCHESTRATOR] Disconnecting everything: ${connections.size} connections`, "debug");
    for (const pair of [...connections]) {                               // a copy for iteration
      const [out, inp] = pair.split(" ");
      try { await client.effectDisconnect(out, inp); }
      catch (e) { log(`⊶ Error disconnecting ${out} -> ${inp}: ${e}`, "red", "error"); }
    }
  }

  const disconnectEverything = () => withLock(disconnectEverythingLocked);

  /** Request the removal of all plugins safely. */
  function clear(): Promise<void> {
    return withLock(async () => {
      if (!slots.length) return;
      log("⌫ Clearing Rack", "red");
      // Disconnect all cables at once to avoid crackling when reconnecting neighbors that will also disappear
      await disconnectEverythingLocked();
      // Remove plugins: the direct client call, without the "neighbor" logic of requestRemovePlugin
      for (const label of slots.map((s) => s.label)) await client.effectRemove(label);
      await client.reset();
      // WS events will come and trigger the reorder themselves.
    });
  }

  // ---------- Rack: the request API (initiation without local changes) ----------

  function generateLabel(uri: string): string {
    const base = labelFromUri(uri);
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let uid = "";
    for (let i = 0; i < 8; i++) uid += alphabet[Math.floor(random() * alphabet.length)];
    return `${base}_${uid}`;
  }

  /** Request to add a plugin via REST. Does NOT create a local slot: waits for the WS feedback. Returns the label, null on an error. */
  async function requestAddPlugin(uri: string, x = 500, y = 400): Promise<string | null> {
    if (!getPluginByUri(cfg(), uri)) { log(`[RACK] Plugin not supported: ${uri}`, "warning"); return null; }
    const label = generateLabel(uri);
    const result = (await client.effectAdd(label, uri, x, y)) as { valid?: unknown } | null;
    if (!result || typeof result !== "object" || !result.valid) { log(`[RACK] Failed to add plugin: ${uri}`, "error"); return null; }
    log(`[RACK] Requested add ${label}, waiting for WS feedback`, "debug");
    return label;
  }

  /** Request to add a plugin at a chain position: the coordinates are calculated so that it is sorted there. */
  function requestAddPluginAt(uri: string, insertIndex: number): Promise<string | null> {
    const [x, y] = insertionCoords(slots, insertIndex);
    return requestAddPlugin(uri, Math.trunc(x), Math.trunc(y));
  }

  /** Request the removal via REST, with a pre-connect of the neighbours so the audio stays seamless. */
  async function requestRemovePlugin(label: string): Promise<boolean> {
    const slot = getSlotByLabel(label);
    if (!slot) { log(`[RACK] Plugin ${label} not found locally, cannot remove`, "warning"); return false; }
    const idx = slots.indexOf(slot);

    // Find neighbors
    let src: PluginSlot | HardwareSlot = inputSlot;
    for (const s of slots.slice(0, idx)) src = s;
    let dst: PluginSlot | HardwareSlot = outputSlot;
    for (const s of slots.slice(idx + 1)) { dst = s; break; }

    // Pre-connect neighbors
    log(`[RACK] Pre-connecting neighbors before removal: ${src.label} -> ${dst.label}`, "debug");
    await connectPair(src, dst);

    // Attempt removal
    const success = await client.effectRemove(label);
    log(success ? `[RACK] Requested remove ${label}, waiting for WS feedback` : `[RACK] Remove failed for ${label}, doing seamless reconnect`, "debug");
    return success;
  }

  /** Move a slot to a different position in the chain: the positions are normalized on the server. */
  async function requestMoveSlot(fromIdx: number, toIdx: number) {
    if (fromIdx < 0 || fromIdx >= slots.length) return;
    if (toIdx < 0 || toIdx >= slots.length) return;
    if (fromIdx === toIdx) return;
    log(`Moving slot from idx ${fromIdx} to ${toIdx}`, "debug");
    if (loading) return;
    log("⇅ Reordering...", "green");
    const newPositions = moveSlot(slots, fromIdx, toIdx);
    await requestUpdatePositions(newPositions);
    // Force the reorder schedule
    scheduleReorder();
  }

  // ---------- Plugin: control access ----------

  /** Plugin.param_set: the WS command first, then REST. Throws for a control the plugin does not have (KeyError in Python). */
  async function paramSet(label: string, symbol: string, value: number): Promise<unknown> {
    const slot = getSlotByLabel(label);
    if (!slot) throw new Error(`Plugin '${label}' not found`);
    if (!slot.controls.has(symbol)) throw new Error(`Control '${symbol}' not found. Available: ${[...slot.controls.keys()].join(", ")}`);
    const v = pyFloatStr(value);                      // Python sends the float's repr ("1.0")
    client.ws.effectParamSet(label, symbol, v);
    return client.effectParamSet(label, symbol, v);
  }

  /** Plugin.bypass: the WS command first, then REST. */
  async function bypass(label: string, on = true): Promise<unknown> {
    if (!getSlotByLabel(label)) throw new Error(`Plugin '${label}' not found`);
    client.ws.effectBypass(label, on);
    return client.effectBypass(label, on);
  }

  subscribe();

  return {
    // state (read-only for callers)
    get config() { return cfg(); },
    /** A config that changed elsewhere (another client saved it): what the router's `config_set` does with it. The routing mode is applied at once (the graph is re-routed);
     *  the hardware settings are read once at start, so a change of them waits for a restart; the whitelist is used from now on. */
    applyConfig(next: Config): void {
      const cur = cfg();
      const modeChanged = next.rack.routing_mode !== cur.rack.routing_mode;
      cur.rack = next.rack; cur.plugins = next.plugins; cur.hardware = next.hardware;
      if (refreshConfig() || modeChanged) void reconnectSeamless().catch((e) => log(`[RACK WS] reconnect_seamless failed: ${e}`, "error"));
    },
    mode,
    client,
    get slots() { return slots; },
    inputSlot,
    outputSlot,
    get connections() { return connections; },
    get loading() { return loading; },
    get normalizing() { return normalizing; },
    set normalizing(v: boolean) { normalizing = v; },
    get installedPlugins() { return installedPlugins; },
    // lifecycle
    init,
    /** init(), then open the WebSocket (MOD replays the whole graph on connect) */
    async run() { await init(); client.connect(); },
    stop() { if (reorderTimer) clock.clearTimeout(reorderTimer); if (reconnectTimer) clock.clearTimeout(reconnectTimer); client.disconnect(); },
    idle,
    onRackOrderChanged(cb: (slots: PluginSlot[]) => void): () => void { orderChangeListeners.add(cb); return () => { orderChangeListeners.delete(cb); }; },
    // installed plugins
    async refreshInstalledPlugins() { installedPlugins = await client.effectList(); return installedPlugins; },
    lookupInstalled: (uri: string) => installedPlugins.find((p) => p && p.uri === uri) ?? null,
    listInstalledPlugins: () => installedPlugins,
    getSlotByLabel,
    // routing
    reconnectSeamless,
    refreshConfig,
    disconnectEverything,
    clear,
    // Rack
    requestAddPlugin,
    requestAddPluginAt,
    requestRemovePlugin,
    requestMoveSlot,
    // Plugin
    paramSet,
    bypass,
    // convenience
    getPluginByLabel: (label: string) => getSlotByLabel(label) ?? null,
    listSupportedPlugins: () => cfg().plugins,
    listCategories: () => listCategories(cfg()),
    getPluginsByCategory: (category: string) => getPluginsByCategory(cfg(), category),
  };
}

export type Rack = ReturnType<typeof createRack>;

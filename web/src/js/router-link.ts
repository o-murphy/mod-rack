// Who links the plugins, decided once at start (core/mode.ts; docs/client-router-design.md section 4):
//   server: a router runs on the host (the Node app, or the old Python router on :9000): this page only shows its whitelist,
//   client: the Node app serves the config but runs no router: this page runs the engine (core/engine.ts) and links by itself,
//   off:    nobody links (chosen in the chip, or there is no config).
// The config comes from the host (`/_rack/ws`, the same one for every client) or from the old router (`ws://host:9000`; `?router=host:port` overrides).
// The choice is kept in prefs ("routerMode": auto / client / off) and applies after a reload: the mode never changes while the page runs.
// startRouterLink({ st, $, log, refreshPicker, prefLoad, prefSave }) -> { close }
import { createHostConfigSource, createRouterConfigSource, fetchRackInfo } from "../core/config-source.ts";
import type { ConfigSource } from "../core/config-source.ts";
import type { Config } from "../core/config.ts";
import { createRack } from "../core/engine.ts";
import { createModClient } from "../core/mod-client.ts";
import { createTransport } from "../core/transport.ts";
import { decideMode } from "../core/mode.ts";
import type { ModePref, RouterMode } from "../core/mode.ts";

const FIRST_ANSWER_MS = 1500;
const PREFS: ModePref[] = ["auto", "client", "off"];

/** the first config a source gives, or null when it stays silent for `ms` */
function firstConfig(source: ConfigSource, ms: number): Promise<Config | null> {
  return new Promise((resolve) => {
    let off = () => {};
    const done = (c: Config | null) => { clearTimeout(timer); off(); resolve(c); };
    const timer = setTimeout(() => done(null), ms);
    off = source.subscribe(({ config }) => { if (config) queueMicrotask(() => done(config)); });
  });
}

export function startRouterLink({ st, $, log, refreshPicker, prefLoad, prefSave, scheduleJacks = () => {}, onConfig = null as ((c: Config | null) => void) | null }) {
  const chip = $("routerbtn") as HTMLButtonElement;
  let source: ConfigSource | null = null, stopEngine = () => {};
  let pref: ModePref = prefLoad("routerMode", ["auto"])[0];
  if (!PREFS.includes(pref)) pref = "auto";
  let mode: RouterMode | null = null, reason = "";

  let pendingReload = false;
  const show = (pending = pendingReload) => {
    pendingReload = pending;
    if (mode === null) { chip.hidden = true; return; }
    chip.hidden = false;
    const pb = mode !== "off" && st.routerConfig?.rack?.routing_mode === "patchbay";     // the router runs but leaves the cables to you
    chip.textContent = `Router: ${mode}${pb ? " · patchbay" : ""}${pending ? " (reload)" : ""}`;
    chip.dataset.state = mode;
    chip.title = `${reason}${pb ? ". Routing mode patchbay: the router only enforces the whitelist, the cables are yours" : ""}. Click to choose: auto → client → off (applies after a reload). Now: ${pref}`;
  };
  chip.addEventListener("click", () => {
    pref = PREFS[(PREFS.indexOf(pref) + 1) % PREFS.length];
    prefSave("routerMode", [pref]);
    chip.title = `Router mode: ${pref}. Reload the page to apply it.`;
    show(true);
    log(`router mode set to ${pref}: reload to apply`);
  });

  const setAllowed = (config: Config | null) => {
    const allowed = config ? new Set<string>(config.plugins.map((p) => p.uri)) : null;   // null = no router: nothing is greyed out
    if (!allowed && !st.allowed) return;
    st.allowed = allowed;
    st.routerConfig = config;
    scheduleJacks();
    show();
    refreshPicker();                                                         // the whitelist changed: redraw the list if it is open
  };

  async function start() {
    const info = await fetchRackInfo("");
    let config: Config | null = null, legacyRouter = false;
    if (info) {
      source = createHostConfigSource({ origin: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}` });
      config = await firstConfig(source, FIRST_ANSWER_MS);
    } else {
      const q = new URLSearchParams(location.search).get("router");
      source = createRouterConfigSource({ url: `ws://${q || `${location.hostname || "127.0.0.1"}:9000`}` });
      legacyRouter = (await firstConfig(source, FIRST_ANSWER_MS)) !== null;
    }
    const decision = decideMode({ pref, info, legacyRouter, config });
    mode = decision.mode; reason = decision.reason; st.routerMode = mode; scheduleJacks();
    log(`router mode: ${mode} (${reason})`);

    source.subscribe(({ config: c }) => { if (mode !== "off") setAllowed(c); if (info) onConfig?.(c); });
    if (info) $("rsbtn").hidden = false;                                    // the host has a config: the settings panel can edit it
    if (mode === "client") startEngine(source);
    if (info || legacyRouter) show(); else chip.hidden = true;              // a plain MOD: nothing to choose
  }

  function startEngine(src: ConfigSource) {
    const transport = createTransport({ baseUrl: st.base, wsUrl: st.wsUrl });
    const client = createModClient({ transport, log: (m) => log(m) });
    const rack = createRack({ client, config: structuredClone(src.current().config), mode: "manager", log: (m) => log(m) });
    let last = JSON.stringify(src.current().config);
    src.subscribe(({ config }) => {
      const now = config ? JSON.stringify(config) : last;
      if (!config || now === last) return;
      last = now;
      try { rack.applyConfig(config); log("router config changed on the host: applied"); } catch (e) { log(`router config not applied: ${e}`); }
    });
    rack.run().then(() => log("client router running"), (e) => { log(`client router stopped: ${e}`); mode = "off"; reason = String(e); show(); });
    stopEngine = () => rack.stop();
  }

  start().catch((e) => { log(`router link failed: ${e}`); });
  return { close() { stopEngine(); source?.close(); } };
}

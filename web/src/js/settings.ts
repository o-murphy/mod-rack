// The router settings panel (docs/router-settings-panel.md): routing mode, hardware ports, the plugin whitelist. The panel edits a draft of the config the host
// sent (/_rack/ws); Save sends the difference (core/config-edit.ts) to PUT /_rack/config and then writes the file. The host applies it at once and
// every client gets the new config.
// createSettings({ st, $, log, effectList, effectGet, effectImageUrl }) -> { onConfig, available }
import { ROUTING_MODES } from "../core/config.ts";
import type { Config, PluginConfig } from "../core/config.ts";
import { describeChanges, diffConfig, outsideWhitelist, pluginFromInstalled } from "../core/config-edit.ts";
import type { InstalledPlugin } from "../core/config-edit.ts";
import { KIND_COLOR } from "./jacks.ts";

const MODES: Record<string, [string, string]> = {
  hard_bypass: ["Hard bypass", "Default. Each output links to the nearest next plugin with a matching input; meters and sinks are passed through"],
  tripple_track: ["Three tracks", "One chain per kind (audio, MIDI, CV), each through the plugins that have that kind"],
  linear: ["Linear", "Today it routes exactly like Three tracks"],
  patchbay: ["Patchbay", "The router links nothing: you make the cables (Jacks view)"],
};
const TC = ["#e5484d", "#f5a524", "#3ec46d", "#3b9eff", "#a371f7", "#f472b6", "#2dd4bf", "#facc15"];
const KIND_ORDER = ["audio", "midi", "cv"];
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clone = <T,>(v: T): T => structuredClone(v);
const catText = (e: { category?: string[] | string }) => (Array.isArray(e.category) ? e.category : e.category ? [e.category] : []);

export function createSettings({ st, $, log, effectList, effectGet, effectImageUrl }) {
  const root = $("rs") as HTMLElement, main = $("rs-main") as HTMLElement;
  let base: Config | null = null, draft: Config | null = null;
  let meta = { can_save: false, path: null as string | null };
  let tab = "routing", cat = "All", query = "";
  const open = new Set<string>();                      // expanded plugins
  const portsOf = new Map<string, { kind: string; dir: "in" | "out"; symbol: string }[] | null>();   // null: MOD does not know the plugin   // plugin uri -> its signal ports (from /effect/get)
  let saving = false, elsewhere = false;

  const available = () => base !== null;
  const changes = () => (base && draft ? diffConfig(base, draft) : []);

  function toast(msg: string) {
    const t = $("rs-toast"); t.textContent = msg; t.classList.add("on");
    clearTimeout((toast as unknown as { t?: number }).t); (toast as unknown as { t?: number }).t = window.setTimeout(() => t.classList.remove("on"), 2600);
  }

  // ---- the host: PUT /_rack/config, one command each; the answer is the config frame (with `error` when the command failed) ----
  async function send(cmd: object): Promise<{ ok: boolean; error: string | null; frame: any }> {
    try {
      const r = await fetch("/_rack/config", { method: "PUT", body: JSON.stringify(cmd) });
      const frame = await r.json().catch(() => ({}));
      if (frame && "can_save" in frame) meta = { can_save: !!frame.can_save, path: frame.path ?? null };
      const error = r.ok && !frame.error ? null : (frame.error || `${r.status} ${r.statusText}`);
      return { ok: error === null, error, frame };
    } catch (e) { return { ok: false, error: String(e), frame: null }; }
  }

  async function save() {
    if (!base || !draft || saving) return;
    saving = true; render();
    try {
      for (const cmd of diffConfig(base, draft)) {
        const r = await send(cmd);
        if (!r.ok) { toast(`Not applied: ${r.error}`); log(`router settings: ${r.error}`); return; }
      }
      let note = "Applied";
      if (meta.can_save) {
        const r = await send({ cmd: "config_save" });
        note = r.ok ? `Saved to ${meta.path}` : `Applied, but not saved: ${r.error}`;
      } else note = "Applied to the running router only (the config file is not writable)";
      toast(note);
    } finally {
      saving = false;
      await refresh();                                   // the config frames come back over /_rack/ws; this makes the panel exact right now
      render();
    }
  }

  async function refresh() {
    try {
      const r = await fetch("/_rack/config"), f = await r.json();
      if (f && Array.isArray(f.plugins)) { meta = { can_save: !!f.can_save, path: f.path ?? null }; adopt({ hardware: f.hardware, rack: f.rack, plugins: f.plugins } as Config); }
    } catch { /* the host is not reachable: keep what we have */ }
  }

  /** a config the host has now: the new base; the draft follows it unless the user has unsaved changes (then the banner asks) */
  function adopt(next: Config) {
    const had = changes().length > 0;
    const changed = !base || JSON.stringify(next) !== JSON.stringify(base);
    if (!changed) return;
    if (base && had && !saving) { elsewhere = true; base = clone(next); }
    else { base = clone(next); draft = clone(next); elsewhere = false; }
    if (base && !draft) draft = clone(base);
  }

  function onConfig(config: Config | null) {
    if (!config) return;
    adopt(config);
    if (!root.hidden) render();
  }

  // ---- views ----
  const hwPorts = (dir: number) => [...st.hw as Map<string, { kind: string; dir: number }>].filter(([, v]) => v.dir === dir)
    .sort((a, b) => KIND_ORDER.indexOf(a[1].kind) - KIND_ORDER.indexOf(b[1].kind) || a[0].localeCompare(b[0], undefined, { numeric: true }))
    .map(([path, v]) => ({ path, kind: v.kind }));
  const portHtml = (path: string, kind: string, off: boolean, attr: string) =>
    `<div class="rs-port${off ? " off" : ""}" ${attr}="${esc(path)}"><span class="k" style="background:${KIND_COLOR[kind] ?? "#b388ff"}"></span>${esc(path)}</div>`;
  const thumb = (p: { name?: string; uri?: string }) => {
    const name = p.name || p.uri || "?", tc = TC[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % TC.length];
    return `<div class="rs-thumb" style="--tc:${tc}">${esc(name.split(/[\s-]+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase())}<img loading="lazy" src="${esc(effectImageUrl(p.uri))}" alt="" onerror="this.remove()"></div>`;
  };
  const catalog = (): InstalledPlugin[] => (st.catalog as InstalledPlugin[] | null) ?? [];
  const matches = (name: string, brand: string, uri: string, cats: string[]) =>
    (cat === "All" || cats.includes(cat)) && (!query || `${name} ${brand} ${uri}`.toLowerCase().includes(query));

  function renderRouting(c: Config): string {
    const owner = c.rack.routing_mode === "patchbay"
      ? "Patchbay: the router only enforces the whitelist. The cables are yours (the Jacks view is editable)."
      : "The router links the plugins by itself, so the Jacks view is read-only. Switch to Patchbay to draw the cables yourself.";
    return `<div class="rs-banner">${esc(owner)}</div>
      <div class="rs-card"><h2>Routing mode</h2><p class="rs-hint">How the router links the plugins in the rack.</p>
        <div class="rs-seg">${ROUTING_MODES.map((k) => `<button data-mode="${k}" class="${c.rack.routing_mode === k ? "on" : ""}"><b>${MODES[k][0]}</b><span>${MODES[k][1]}</span></button>`).join("")}</div></div>
      <div class="rs-card"><div class="rs-row"><div class="t"><b>Filter GUI controls</b><small>The router sees only the control ports the MOD panel shows (applies to plugins added later)</small></div>
        <div class="rs-sw${c.rack.filter_gui_controls ? " on" : ""}" data-sw="filter"></div></div></div>`;
  }

  function renderHardware(c: Config): string {
    const off = new Set(c.hardware.disable_ports), ins = hwPorts(0), outs = hwPorts(1);
    const known = new Set([...ins, ...outs].map((p) => p.path)), ghost = c.hardware.disable_ports.filter((p) => !known.has(p));
    const list = (a: { path: string; kind: string }[]) => a.map((p) => portHtml(p.path, p.kind, off.has(p.path), "data-hw")).join("") || '<span class="rs-hint">None announced by MOD yet</span>';
    return `<div class="rs-banner">Hardware settings apply at once: the router re-links the rack when you save.</div>
      <div class="rs-card"><h2>Audio and MIDI ports</h2><p class="rs-hint">Tap a port to switch it off: the router will not link to it.</p>
        <div class="rs-hint" style="margin-top:10px">Inputs (capture)</div><div class="rs-ports">${list(ins)}</div>
        <div class="rs-hint" style="margin-top:12px">Outputs (playback)</div><div class="rs-ports">${list(outs)}</div>
        ${ghost.length ? `<div class="rs-hint" style="margin-top:12px">Switched off, not present now</div><div class="rs-ports">${ghost.map((p) => portHtml(p, "audio", true, "data-hw")).join("")}</div>` : ""}</div>
      <div class="rs-card">
        <div class="rs-row"><div class="t"><b>Join inputs</b><small>Every hardware input feeds the first plugin's inputs (all-to-all)</small></div><div class="rs-sw${c.hardware.join_inputs ? " on" : ""}" data-sw="jin"></div></div>
        <div class="rs-row"><div class="t"><b>Join outputs</b><small>The last plugin's outputs feed every hardware output</small></div><div class="rs-sw${c.hardware.join_outputs ? " on" : ""}" data-sw="jout"></div></div></div>`;
  }

  function pluginMore(p: PluginConfig): string {
    const ports = portsOf.get(p.uri);
    const portsHtml = ports === undefined ? '<span class="rs-hint">Loading ports…</span>' : ports === null ? '<span class="rs-hint">Not installed in MOD: its ports are unknown</span>'
      : ports.length ? ports.map((q) => `<div class="rs-port${p.disable_ports.includes(q.symbol) ? " off" : ""}" data-pp="${esc(p.uri)}|${esc(q.symbol)}"><span class="k" style="background:${KIND_COLOR[q.kind] ?? "#b388ff"}"></span>${esc(q.symbol)} <small>${q.dir}</small></div>`).join("")
      : '<span class="rs-hint">No signal ports</span>';
    return `<div class="more"><div class="rs-hint">Ports (tap to switch off for the router)</div><div class="rs-ports">${portsHtml}</div>
      <div class="rs-row"><div class="t"><b>Join inputs</b><small>All outputs of the previous plugin feed all of this plugin's inputs</small></div><div class="rs-sw${p.join_inputs ? " on" : ""}" data-jin="${esc(p.uri)}"></div></div>
      <div class="rs-row"><div class="t"><b>Join outputs</b><small>All of this plugin's outputs feed the next plugin's inputs</small></div><div class="rs-sw${p.join_outputs ? " on" : ""}" data-jout="${esc(p.uri)}"></div></div>
      <div style="margin-top:10px"><button data-rm="${esc(p.uri)}">Remove from whitelist</button></div></div>`;
  }

  function renderPlugins(c: Config, b: Config): string {
    const inCatalog = new Map(catalog().map((e) => [e.uri, e]));
    const outside = outsideWhitelist(catalog(), c).filter((e) => matches(e.name ?? "", e.brand ?? "", e.uri ?? "", catText(e)));
    const allOutside = outsideWhitelist(catalog(), c);
    const cats = ["All", ...new Set([...c.plugins.flatMap((p) => p.category), ...allOutside.flatMap(catText)])];
    const baseBy = new Map(b.plugins.map((p) => [p.uri, p]));
    const wl = c.plugins.filter((p) => matches(p.name, inCatalog.get(p.uri)?.brand ?? "", p.uri, p.category));
    return `${allOutside.length ? `<div class="rs-banner">${allOutside.length} plugin${allOutside.length > 1 ? "s" : ""} in MOD ${allOutside.length > 1 ? "are" : "is"} outside the whitelist: the router removes ${allOutside.length > 1 ? "them" : "it"} right after ${allOutside.length > 1 ? "they are" : "it is"} added. Add ${allOutside.length > 1 ? "them" : "it"} below to keep ${allOutside.length > 1 ? "them" : "it"}.</div>` : ""}
      <input class="rs-search" id="rs-q" placeholder="Search name, brand, URI" value="${esc(query)}">
      <div class="rs-cats">${cats.map((k) => `<button data-cat="${esc(k)}" class="${cat === k ? "on" : ""}">${esc(k)}</button>`).join("")}</div>
      ${outside.length ? `<div class="rs-card" style="border-color:#2c6b40"><h2>In MOD, outside the whitelist</h2>${outside.map((e) => `<div class="rs-pl"><div class="head" style="cursor:default">${thumb(e)}<div class="meta"><b>${esc(e.name ?? e.uri)}</b><small>${esc(e.brand ?? "")} · ${esc(catText(e).join(", "))}</small></div><button class="add" data-add="${esc(e.uri)}">+ Add</button></div></div>`).join("")}</div>` : ""}
      <div class="rs-card"><h2>Whitelist (${c.plugins.length})</h2>${wl.length ? wl.map((p) => {
        const isNew = !baseBy.has(p.uri), joins = [p.join_inputs && "in", p.join_outputs && "out"].filter(Boolean).join("+");
        return `<div class="rs-pl${open.has(p.uri) ? " open" : ""}"><div class="head" data-open="${esc(p.uri)}">${thumb({ name: p.name, uri: p.uri })}<div class="meta"><b>${esc(p.name)}</b><small>${esc(inCatalog.get(p.uri)?.brand ?? "")}${inCatalog.get(p.uri)?.brand ? " · " : ""}${esc(p.category.join(", "))} ${isNew ? '<span class="rs-tag new">new</span>' : ""}${p.disable_ports.length ? `<span class="rs-tag">${p.disable_ports.length} port${p.disable_ports.length > 1 ? "s" : ""} off</span>` : ""}${joins ? `<span class="rs-tag">join ${joins}</span>` : ""}</small></div><span class="chev">›</span></div>${open.has(p.uri) ? pluginMore(p) : ""}</div>`;
      }).join("") : '<p class="rs-hint">Nothing matches.</p>'}</div>`;
  }

  function renderChanges(): string {
    const ch = base && draft ? describeChanges(base, draft) : [];
    const removed = ch.some((x) => x.key.startsWith("plugins -="));
    return `<div class="rs-card"><h2>Unsaved changes</h2><div class="rs-diff">${ch.length ? ch.map((x) => `${esc(x.key)}\n  <span class="d">- ${esc(x.from)}</span>\n  <span class="a">+ ${esc(x.to)}</span>`).join("\n\n") : "No changes."}</div>
      ${removed ? '<p class="rs-hint">A plugin removed from the whitelist is removed from MOD by the router the next time it is added.</p>' : ""}</div>
      <div class="rs-card"><h2>Config file</h2><p class="rs-hint">${meta.can_save ? `${esc(meta.path)} · written on Save.` : "No writable config file (the example config that ships with the program): Save applies the changes to the running router only."} Every open browser gets the new config at once.</p></div>`;
  }

  function render() {
    if (root.hidden || !base || !draft) return;
    const ch = changes();
    $("rs-chip").textContent = `${base.rack.routing_mode}`;
    $("rs-npl").textContent = String(draft.plugins.length); $("rs-nch").textContent = String(ch.length);
    document.querySelectorAll<HTMLElement>("#rs-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === tab));
    const keep = main.scrollTop, focused = document.activeElement?.id === "rs-q";
    main.innerHTML = tab === "routing" ? renderRouting(draft) : tab === "hardware" ? renderHardware(draft) : tab === "plugins" ? renderPlugins(draft, base) : renderChanges();
    main.scrollTop = keep;
    if (focused) { const q = $("rs-q") as HTMLInputElement | null; if (q) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); } }
    ($("rs-elsewhere") as HTMLElement).hidden = !elsewhere;
    $("rs-state").innerHTML = saving ? "Saving…" : ch.length ? `<span class="dirty">● ${ch.length} unsaved</span>` : "Nothing to save";
    ($("rs-save") as HTMLButtonElement).disabled = !ch.length || saving;
    ($("rs-discard") as HTMLButtonElement).disabled = !ch.length || saving;
  }

  async function loadPorts(uri: string) {
    if (portsOf.has(uri)) return;
    try {
      const e = st.meta.get(uri) ?? await effectGet(uri);
      if (!st.meta.has(uri)) st.meta.set(uri, e);
      const out: { kind: string; dir: "in" | "out"; symbol: string }[] = [];
      for (const kind of KIND_ORDER) for (const [d, dir] of [["input", "in"], ["output", "out"]] as const)
        for (const p of ((e.ports?.[kind] ?? {})[d] ?? []) as { symbol: string; valid?: boolean; index?: number }[])
          if (p.valid !== false) out.push({ kind, dir, symbol: p.symbol });
      portsOf.set(uri, out);
    } catch { portsOf.set(uri, null); }
    render();
  }

  // ---- events ----
  const flip = (list: string[], v: string) => { const i = list.indexOf(v); i < 0 ? list.push(v) : list.splice(i, 1); };
  const plugin = (uri: string) => draft!.plugins.find((p) => p.uri === uri);
  root.addEventListener("click", (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>("[data-t],[data-mode],[data-sw],[data-hw],[data-pp],[data-jin],[data-jout],[data-cat],[data-add],[data-rm],[data-open],#rs-close,#rs-save,#rs-discard,#rs-reload,#rs-keep");
    if (!t || !draft || !base) return;
    const d = t.dataset;
    if (t.id === "rs-close") { close(); return; }
    if (d.t) { tab = d.t; render(); return; }
    if (t.id === "rs-save") { void save(); return; }
    if (t.id === "rs-discard") { draft = clone(base); toast("Changes discarded"); }
    else if (t.id === "rs-reload") { draft = clone(base); elsewhere = false; }
    else if (t.id === "rs-keep") elsewhere = false;
    else if (d.mode) draft.rack.routing_mode = d.mode as Config["rack"]["routing_mode"];
    else if (d.sw === "filter") draft.rack.filter_gui_controls = !draft.rack.filter_gui_controls;
    else if (d.sw === "jin") draft.hardware.join_inputs = !draft.hardware.join_inputs;
    else if (d.sw === "jout") draft.hardware.join_outputs = !draft.hardware.join_outputs;
    else if (d.hw) flip(draft.hardware.disable_ports, d.hw);
    else if (d.pp) { const [u, q] = d.pp.split("|"); const p = plugin(u); if (p) flip(p.disable_ports, q); }
    else if (d.jin) { const p = plugin(d.jin); if (p) p.join_inputs = !p.join_inputs; }
    else if (d.jout) { const p = plugin(d.jout); if (p) p.join_outputs = !p.join_outputs; }
    else if (d.cat) cat = d.cat;
    else if (d.add) { const e2 = catalog().find((x) => x.uri === d.add); if (e2) { draft.plugins.push(pluginFromInstalled(e2)); toast(`${e2.name ?? e2.uri} added to the whitelist`); } }
    else if (d.rm) draft.plugins = draft.plugins.filter((p) => p.uri !== d.rm);
    else if (d.open) { if (open.has(d.open)) open.delete(d.open); else { open.add(d.open); void loadPorts(d.open); } }
    render();
  });
  root.addEventListener("input", (e) => { const t = e.target as HTMLInputElement; if (t.id === "rs-q") { query = t.value.toLowerCase(); render(); } });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !root.hidden) close(); });

  async function openPanel() {
    root.hidden = false; document.body.classList.add("rs-open");
    await refresh();
    if (!st.catalog) { try { st.catalog = await effectList(); } catch (e) { log(`effect/list: ${e.message}`); st.catalog = []; } }
    render();
  }
  function close() { root.hidden = true; document.body.classList.remove("rs-open"); }
  $("rsbtn").addEventListener("click", () => { void openPanel(); });

  return { onConfig, available };
}

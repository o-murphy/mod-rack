// The router settings panel's model (docs/router-settings-panel.md): what changed between the config the host sent and the draft the user edits,
// as the commands the host understands (core/config.ts schema; node/config-service.ts commands), and as lines for the "Changes" tab.
// DOM-free: it runs in the browser and in Node alike.
import type { Config, PluginConfig } from "./config.ts";

/** the commands of node/config-service.ts (PUT /_rack/config, one per request) */
export type RackCommand =
  | { cmd: "config_set"; rack: Partial<Config["rack"]> }
  | { cmd: "config_set"; hardware: Partial<Config["hardware"]> }
  | { cmd: "plugin_deny"; uri: string }
  | { cmd: "plugin_allow"; plugin: PluginConfig }
  | { cmd: "plugin_set"; uri: string; fields: Partial<Pick<PluginConfig, "disable_ports" | "join_inputs" | "join_outputs">> };

export interface Change { key: string; from: string; to: string }

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
/** port lists are sets for the router: the order of a tap sequence does not count */
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/** The commands that turn `base` into `draft`, in the order they have to be sent: rack, hardware, removals, additions, plugin changes.
 *  Only the fields that differ are sent. An empty list means nothing to do. */
export function diffConfig(base: Config, draft: Config): RackCommand[] {
  const out: RackCommand[] = [];
  const rack: Partial<Config["rack"]> = {};
  if (draft.rack.routing_mode !== base.rack.routing_mode) rack.routing_mode = draft.rack.routing_mode;
  if (draft.rack.filter_gui_controls !== base.rack.filter_gui_controls) rack.filter_gui_controls = draft.rack.filter_gui_controls;
  if (Object.keys(rack).length) out.push({ cmd: "config_set", rack });
  const hw: Partial<Config["hardware"]> = {};
  if (!sameSet(draft.hardware.disable_ports, base.hardware.disable_ports)) hw.disable_ports = [...draft.hardware.disable_ports];
  if (draft.hardware.join_inputs !== base.hardware.join_inputs) hw.join_inputs = draft.hardware.join_inputs;
  if (draft.hardware.join_outputs !== base.hardware.join_outputs) hw.join_outputs = draft.hardware.join_outputs;
  if (Object.keys(hw).length) out.push({ cmd: "config_set", hardware: hw });
  const baseBy = new Map(base.plugins.map((p) => [p.uri, p])), draftBy = new Map(draft.plugins.map((p) => [p.uri, p]));
  for (const p of base.plugins) if (!draftBy.has(p.uri)) out.push({ cmd: "plugin_deny", uri: p.uri });
  for (const p of draft.plugins) if (!baseBy.has(p.uri)) out.push({ cmd: "plugin_allow", plugin: structuredClone(p) });
  for (const p of draft.plugins) {
    const b = baseBy.get(p.uri);
    if (!b) continue;
    const fields: Extract<RackCommand, { cmd: "plugin_set" }>["fields"] = {};
    if (!sameSet(p.disable_ports, b.disable_ports)) fields.disable_ports = [...p.disable_ports];
    if (p.join_inputs !== b.join_inputs) fields.join_inputs = p.join_inputs;
    if (p.join_outputs !== b.join_outputs) fields.join_outputs = p.join_outputs;
    if (Object.keys(fields).length) out.push({ cmd: "plugin_set", uri: p.uri, fields });
  }
  return out;
}

/** The same difference as lines for the Changes tab (one per changed value). */
export function describeChanges(base: Config, draft: Config): Change[] {
  const out: Change[] = [];
  const add = (key: string, from: unknown, to: unknown) => out.push({ key, from: show(from), to: show(to) });
  if (draft.rack.routing_mode !== base.rack.routing_mode) add("rack.routing_mode", base.rack.routing_mode, draft.rack.routing_mode);
  if (draft.rack.filter_gui_controls !== base.rack.filter_gui_controls) add("rack.filter_gui_controls", base.rack.filter_gui_controls, draft.rack.filter_gui_controls);
  if (!sameSet(draft.hardware.disable_ports, base.hardware.disable_ports)) add("hardware.disable_ports", base.hardware.disable_ports, draft.hardware.disable_ports);
  if (draft.hardware.join_inputs !== base.hardware.join_inputs) add("hardware.join_inputs", base.hardware.join_inputs, draft.hardware.join_inputs);
  if (draft.hardware.join_outputs !== base.hardware.join_outputs) add("hardware.join_outputs", base.hardware.join_outputs, draft.hardware.join_outputs);
  const baseBy = new Map(base.plugins.map((p) => [p.uri, p])), draftBy = new Map(draft.plugins.map((p) => [p.uri, p]));
  for (const p of base.plugins) if (!draftBy.has(p.uri)) add(`plugins -= ${p.name}`, "in the whitelist", "removed");
  for (const p of draft.plugins) if (!baseBy.has(p.uri)) add(`plugins += ${p.name}`, "not in the whitelist", "added");
  for (const p of draft.plugins) {
    const b = baseBy.get(p.uri);
    if (!b) continue;
    if (!sameSet(p.disable_ports, b.disable_ports)) add(`${p.name}.disable_ports`, b.disable_ports, p.disable_ports);
    if (p.join_inputs !== b.join_inputs) add(`${p.name}.join_inputs`, b.join_inputs, p.join_inputs);
    if (p.join_outputs !== b.join_outputs) add(`${p.name}.join_outputs`, b.join_outputs, p.join_outputs);
  }
  return out;
}

export interface InstalledPlugin { uri?: string; name?: string; brand?: string; category?: string[] | string }

/** The plugins MOD has that the whitelist does not allow (what the router would remove), sorted by name. */
export function outsideWhitelist(installed: InstalledPlugin[], config: Config): InstalledPlugin[] {
  const allowed = new Set(config.plugins.map((p) => p.uri));
  return installed.filter((e) => e && e.uri && !allowed.has(e.uri)).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
}

/** A whitelist entry for an installed plugin (`+ Add`): name, uri and category from MOD's list; nothing disabled, no joins. */
export function pluginFromInstalled(e: InstalledPlugin): PluginConfig {
  if (!e.uri) throw new Error("plugin without a URI");
  const category = Array.isArray(e.category) ? [...e.category] : e.category ? [e.category] : [];
  return { name: e.name ?? e.uri, uri: e.uri, category, disable_ports: [], join_inputs: false, join_outputs: false };
}

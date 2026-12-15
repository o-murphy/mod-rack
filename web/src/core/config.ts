// The router configuration: the same schema as src/mod_rack/schema/config.py (pydantic), parsed from / written to TOML.
// Python is the reference: tests/gen_config_golden.py writes vectors from the real classes, web/tests/config.test.js replays them.
// DOM-free: it runs in the browser and in Node alike.
//
// Values are coerced like pydantic's lax mode (coerce.ts): a bool field takes 0 / 1 and "yes" / "no" / "on" / "off" / "true" / ... too; a str field takes only a
// string. Unknown keys are ignored (like pydantic's default), which is how the `[server]` table and per-plugin `brand` are tolerated.
import { parse } from "smol-toml";
import { coerceBool } from "./coerce.ts";

export const ROUTING_MODES = ["linear", "hard_bypass", "tripple_track", "patchbay"] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];

export interface PluginConfig { name: string; uri: string; category: string[]; disable_ports: string[]; join_inputs: boolean; join_outputs: boolean }
export interface HardwareConfig { disable_ports: string[]; join_inputs: boolean; join_outputs: boolean }
export interface RackConfig { routing_mode: RoutingMode; filter_gui_controls: boolean }
export interface Config { hardware: HardwareConfig; rack: RackConfig; plugins: PluginConfig[] }

/** `path` points at the offending value, like pydantic's loc: "plugins.3.category". */
export class ConfigError extends Error {
  path: string;
  constructor(path: string, message: string) { super(`${path}: ${message}`); this.path = path; }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function str(o: Obj, key: string, path: string, dflt?: string): string {
  const v = o[key];
  if (v === undefined) { if (dflt !== undefined) return dflt; throw new ConfigError(`${path}${key}`, "required"); }
  if (typeof v !== "string") throw new ConfigError(`${path}${key}`, "must be a string");
  return v;
}
function bool(o: Obj, key: string, path: string, dflt: boolean): boolean {
  const v = o[key];
  if (v === undefined) return dflt;
  const b = coerceBool(v);
  if (b === undefined) throw new ConfigError(`${path}${key}`, "must be a boolean");
  return b;
}
function strings(o: Obj, key: string, path: string): string[] {
  const v = o[key];
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ConfigError(`${path}${key}`, "must be a list of strings");
  const bad = v.findIndex((x) => typeof x !== "string");
  if (bad >= 0) throw new ConfigError(`${path}${key}.${bad}`, "must be a string");
  return [...v];
}
function table(o: Obj, key: string): Obj {
  const v = o[key];
  if (v === undefined) return {};
  if (!isObj(v)) throw new ConfigError(key, "must be a table");
  return v;
}

/** Validate already-parsed data (e.g. JSON from the router or a config endpoint). Throws ConfigError. */
export function validateConfig(data: unknown): Config {
  if (!isObj(data)) throw new ConfigError("", "must be a table");
  const hw = table(data, "hardware"), rack = table(data, "rack");
  const mode = str(rack, "routing_mode", "rack.", "hard_bypass");
  if (!(ROUTING_MODES as readonly string[]).includes(mode)) throw new ConfigError("rack.routing_mode", `must be one of ${ROUTING_MODES.join(", ")}`);
  const list = data.plugins === undefined ? [] : data.plugins;
  if (!Array.isArray(list)) throw new ConfigError("plugins", "must be a list of tables");
  return {
    hardware: { disable_ports: strings(hw, "disable_ports", "hardware."), join_inputs: bool(hw, "join_inputs", "hardware.", false), join_outputs: bool(hw, "join_outputs", "hardware.", false) },
    rack: { routing_mode: mode as RoutingMode, filter_gui_controls: bool(rack, "filter_gui_controls", "rack.", true) },
    plugins: list.map((p, i): PluginConfig => {
      if (!isObj(p)) throw new ConfigError(`plugins.${i}`, "must be a table");
      const at = `plugins.${i}.`;
      return { name: str(p, "name", at), uri: str(p, "uri", at), category: strings(p, "category", at), disable_ports: strings(p, "disable_ports", at),
        join_inputs: bool(p, "join_inputs", at, false), join_outputs: bool(p, "join_outputs", at, false) };
    }),
  };
}

/** Parse TOML text. Throws ConfigError for a schema problem and smol-toml's TomlError for broken TOML. */
export function parseConfig(text: string): Config {
  return validateConfig(parse(text));
}

// JSON strings are valid TOML basic strings, as in Config.to_toml
const val = (v: unknown): string => Array.isArray(v) ? "[" + v.map(val).join(", ") + "]" : typeof v === "boolean" ? (v ? "true" : "false") : JSON.stringify(v);
const tbl = (header: string, o: object): string[] => [header, ...Object.entries(o).map(([k, v]) => `${k} = ${val(v)}`), ""];

/** The same text as Config.to_toml() in Python. */
export function dumpConfig(cfg: Config): string {
  return [...tbl("[hardware]", cfg.hardware), ...tbl("[rack]", cfg.rack), ...cfg.plugins.flatMap((p) => tbl("[[plugins]]", p))].join("\n");
}

// ---------- lookups (the methods of Config) ----------
export const getPluginByUri = (cfg: Config, uri: string): PluginConfig | undefined => cfg.plugins.find((p) => p.uri === uri);
/** Config.get_plugin_by_name: case-insensitive */
export const getPluginByName = (cfg: Config, name: string): PluginConfig | undefined => { const n = name.toLowerCase(); return cfg.plugins.find((p) => p.name.toLowerCase() === n); };
/** Config.is_supported */
export const isSupported = (cfg: Config, uri: string): boolean => getPluginByUri(cfg, uri) !== undefined;
/** Config.get_plugins_by_category */
export const getPluginsByCategory = (cfg: Config, category: string): PluginConfig[] => cfg.plugins.filter((p) => p.category.includes(category));
/** Config.list_categories: every category once, sorted */
export const listCategories = (cfg: Config): string[] => [...new Set(cfg.plugins.flatMap((p) => p.category))].sort();

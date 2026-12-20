// The configuration side of the router service: port of the config part of RackWSServer (src/mod_rack/service.py). The transport (a WebSocket, HTTP) is not here:
// `connect()` gives the frames to send to a new client, `handle(raw)` takes a frame and says what to answer the sender and what to broadcast to everybody.
// Reference: tests/gen_wsserver_golden.py (the real RackWSServer), replayed by tests/node-config-service.test.js.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dumpConfig, getPluginByUri, ROUTING_MODES, type Config, type HardwareConfig, type PluginConfig, type RackConfig } from "../core/config.ts";
import { HARDWARE_CONFIG, MODELS, RACK_CONFIG, ValidationError, validateModel } from "../core/pydantic.ts";
import { parsePyJson, pyRepr, pyTypeName, PyJsonError, toPlain, type PyValue } from "../core/pyjson.ts";
import { logger } from "./logger.ts";

const _log = logger.getChild("mod_rack.service");

/** what the service needs of the router (core/engine.ts createRack) */
export interface RackLike { config: Config; mode: string; reconnectSeamless(): Promise<unknown>;
  /** rebuild what the hardware slots and plugin slots took from the config; true when the graph has to be re-routed (engine.refreshConfig) */
  refreshConfig?(): boolean }

export interface ConfigServiceOptions {
  rack: RackLike;
  /** the file the config is saved to (Python: Path | None) */
  configPath?: string | null;
  /** the example config that comes with the program: never overwritten */
  defaultConfigPath?: string;
  writeFile?: (path: string, text: string) => void;
}

export interface Outcome { reply: string[]; broadcast: string[] }

const CONFIG_CMDS = ["config_set", "plugin_allow", "plugin_deny", "plugin_set", "config_save"];

/** a failure that ends the connection (Python: an exception that is not caught in the handler) */
export class ProtocolCrash extends Error {}

const fromPlain = (v: unknown): PyValue => {
  if (Array.isArray(v)) return v.map(fromPlain);
  if (v !== null && typeof v === "object") return new Map(Object.entries(v).map(([k, x]) => [k, fromPlain(x)]));
  return v as PyValue;
};
/** str(x) of a loaded JSON value */
const pyStr = (v: PyValue): string => (typeof v === "string" ? v : pyRepr(v));
/** `{**base, **extra}`: extra must be a mapping */
function merge(base: object, extra: PyValue): Map<string, PyValue> {
  if (!(extra instanceof Map)) throw new PyTypeError(`'${pyTypeName(extra)}' object is not a mapping`);
  const m = fromPlain(base) as Map<string, PyValue>;
  for (const [k, v] of extra) m.set(k, v);
  return m;
}
/** msg[key]: KeyError prints as the repr of the key */
function item(msg: Map<string, PyValue>, key: string): PyValue {
  if (!msg.has(key)) throw new KeyError(key);
  return msg.get(key)!;
}
class KeyError extends Error { constructor(key: string) { super(`'${key}'`); } }
/** Python's TypeError (the handler reports it to the client like a validation error) */
class PyTypeError extends Error {}

/** pathlib's str(Path(p)) for a relative / absolute posix path */
const pathStr = (p: string): string => {
  const abs = p.startsWith("/"), parts = p.split("/").filter((s) => s !== "" && s !== ".");
  return abs ? "/" + parts.join("/") : parts.join("/") || ".";
};

export function createConfigService(opts: ConfigServiceOptions) {
  const { rack } = opts;
  const configPath = opts.configPath ? pathStr(opts.configPath) : null;
  const writeFile = opts.writeFile ?? ((p, t) => writeFileSync(p, t, "utf8"));
  let dirty = false;                // config changed since it was loaded / last saved
  let restartRequired = false;      // hardware settings are read once at startup

  const canSave = () => configPath !== null && (opts.defaultConfigPath === undefined || resolve(configPath) !== resolve(opts.defaultConfigPath));

  function payload(error: string | null = null): string {
    const cfg = rack.config;
    return JSON.stringify({
      event: "config", path: configPath, can_save: canSave(), dirty, restart_required: restartRequired,
      mode: rack.mode.toUpperCase(), routing_modes: [...ROUTING_MODES], rack: cfg.rack, hardware: cfg.hardware, plugins: cfg.plugins, error,
    });
  }

  /** returns an error text or null */
  function apply(cmd: string, msg: Map<string, PyValue>): string | null {
    const cfg = rack.config;
    try {
      if (cmd === "config_set") {
        if (msg.has("rack")) {
          const newRack = validateModel("RackConfig", RACK_CONFIG, merge(cfg.rack, msg.get("rack")!)) as unknown as RackConfig;
          const modeChanged = newRack.routing_mode !== cfg.rack.routing_mode;
          cfg.rack = newRack;
          if (modeChanged) void rack.reconnectSeamless().catch((e) => _log.error("reconnect_seamless failed: %s", e));     // re-route the graph for the new mode
        }
        if (msg.has("hardware")) {
          cfg.hardware = validateModel("HardwareConfig", HARDWARE_CONFIG, merge(cfg.hardware, msg.get("hardware")!)) as unknown as HardwareConfig;
          restartRequired = true;
        }
      } else if (cmd === "plugin_allow") {
        const plugin = validateModel("PluginConfig", MODELS.PluginConfig, item(msg, "plugin")) as unknown as PluginConfig;
        if (getPluginByUri(cfg, plugin.uri)) return null;
        cfg.plugins.push(plugin);
      } else if (cmd === "plugin_deny") {
        const uri = item(msg, "uri");
        const before = cfg.plugins.length;
        cfg.plugins = cfg.plugins.filter((p) => p.uri !== uri);
        if (cfg.plugins.length === before) return null;
      } else if (cmd === "plugin_set") {
        const uri = item(msg, "uri");
        const current = typeof uri === "string" ? getPluginByUri(cfg, uri) : undefined;
        if (!current) return `plugin not in whitelist: ${pyStr(uri)}`;
        const merged = merge(current, item(msg, "fields"));
        merged.set("uri", current.uri);
        const updated = validateModel("PluginConfig", MODELS.PluginConfig, merged) as unknown as PluginConfig;
        cfg.plugins[cfg.plugins.indexOf(current)] = updated;
      } else if (cmd === "config_save") {
        if (!canSave()) return "config path is not set (or is the bundled example); start the router with --config <file>";
        writeFile(configPath!, dumpConfig(cfg));
        dirty = false;
        _log.info("[RACK WS] config saved to %s", configPath);
        return null;
      }
    } catch (err) {
      if (err instanceof ValidationError || err instanceof KeyError || err instanceof PyTypeError) return `${cmd}: ${err.message}`;
      throw err;
    }
    if (cmd !== "config_save") {
      dirty = true;
      // hardware and plugin settings apply at once; the routing mode was re-routed above
      if (cmd !== "config_set" || msg.has("hardware")) { if (rack.refreshConfig?.()) void rack.reconnectSeamless().catch((e) => _log.error("reconnect_seamless failed: %s", e)); }
    }
    return null;
  }

  return {
    /** the frames for a client that just connected */
    connect(): string[] { return [payload()]; },

    /** one frame from a client. Throws ProtocolCrash where Python's handler raises (the connection is closed). */
    handle(raw: string): Outcome {
      let msg: PyValue;
      try { msg = parsePyJson(raw); } catch (e) {
        if (e instanceof PyJsonError) return { reply: [JSON.stringify({ error: "invalid json" })], broadcast: [] };
        throw e;
      }
      if (!(msg instanceof Map)) throw new ProtocolCrash(`'${pyTypeName(msg)}' object has no attribute 'get'`);
      const cmd = msg.has("cmd") ? msg.get("cmd")! : null;
      if (cmd === "config_get") return { reply: [payload()], broadcast: [] };
      if (typeof cmd === "string" && CONFIG_CMDS.includes(cmd)) {
        let error: string | null;
        try { error = apply(cmd, msg); } catch (e) { throw new ProtocolCrash(e instanceof Error ? e.message : String(e)); }    // e.g. the file cannot be written: not caught in Python either
        return error ? { reply: [payload(error)], broadcast: [] } : { reply: [], broadcast: [payload()] };
      }
      return { reply: [JSON.stringify({ error: `unknown cmd: ${pyStr(cmd)}` })], broadcast: [] };
    },
  };
}
export { toPlain };

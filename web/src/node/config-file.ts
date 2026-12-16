// Config.load(path) / saving, for Node: the file side of schema/config.py (parsing and validation are in core/config.ts).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dumpConfig, parseConfig, type Config } from "../core/config.ts";
import { logger } from "./logger.ts";

const _log = logger.getChild("mod_rack.schema.config");

/** Config.load: a missing file gives the defaults (with a warning); a broken file throws (TomlError / ConfigError), like tomllib / pydantic do. Python's default path is "config.toml". */
export function loadConfig(path: string = "config.toml"): Config {
  if (!existsSync(path)) {
    _log.warning("[CONFIG] Config file %s not found, using defaults", path);
    return parseConfig("");
  }
  return parseConfig(readFileSync(path, "utf8"));
}

/** `path.write_text(config.to_toml(), encoding="utf-8")` */
export function saveConfig(path: string, cfg: Config): void {
  writeFileSync(path, dumpConfig(cfg), "utf8");
}

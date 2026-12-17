// `mod-rack config`: writes a config.toml from the plugins the MOD server has. Port of src/mod_rack/config_gen.py (text templates, known-plugin fixes,
// output path rules and argparse behaviour), replayed against tests/golden/configgen.json.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { logger, pyRepr, pyStr } from "./logger.ts";
import { createNodeTransport } from "./transport.ts";
import { rest } from "../core/protocol.ts";
import { DEFAULT_SERVER_URL } from "../core/transport.ts";
import { parseKnownArgs, helpOf, usageOf, UsageError, type OptionSpec } from "./argparse.ts";

export const PLUGINS_PATH = new URL("../../assets/plugins.toml", import.meta.url).pathname;
const ROUTING_MODES = ["hard_bypass", "linear", "tripple_track", "patchbay"];

export const CONFIG_OPTIONS: OptionSpec[] = [
  { long: "--server", short: "-s", shortFirst: true, kind: "value", metavar: "URL", help: "Server url" },
  { long: "--output", short: "-o", shortFirst: true, kind: "value", metavar: "PATH", default: "config.toml", help: "Output path" },
  { long: "--routing-mode", kind: "value", choices: ROUTING_MODES, default: "hard_bypass", help: "Routing mode" },
  { long: "--no-fix", kind: "flag", help: "Do not apply known fixes" },
  { long: "--allow-all", kind: "flag", help: "Allow untested or unsupported plugins" },
];

const header = (url: string, routingMode: string) => `###########################
# --- MOD RACK CONFIG --- #
###########################

[server]
url = "${url}"

[hardware]
# disable_ports = ["capture_1"] #, "capture_2"]
# All-to-all routing: connect all hardware inputs to all first plugin inputs
# join_inputs = true
# All-to-all routing: connect all last plugin outputs to all hardware outputs
# join_outputs = true

[rack]
routing_mode = "${routingMode}"  # one of [hard_bypass, linear, tripple_track], default=hard_bypass
filter_gui_controls = true

###################
# --- Plugins --- #
###################

`;

/** json.dumps (ensure_ascii, ", " and ": " separators) */
function jsonDumps(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(jsonDumps).join(", ") + "]";
  if (v && typeof v === "object") return "{" + Object.entries(v).map(([k, x]) => `${jsonDumps(k)}: ${jsonDumps(x)}`).join(", ") + "}";
  return JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

type Info = Record<string, unknown>;
const pluginText = (i: Info) => `[[plugins]]
name = "${pyStr(i.name)}"
brand = "${pyStr(i.brand)}"
uri = "${pyStr(i.uri)}"
category = ${pyStr(i.category)}
disable_ports = ${i.disable_ports}
join_inputs = ${i.join_inputs}
join_outputs = ${i.join_outputs}

`;

/** the Python KeyError message: the repr of the key */
const keyError = (key: string) => new Error(pyRepr(key));

/** Path.with_suffix(".toml"): the last suffix of the file name is replaced (a name without one gets it) */
export function withTomlSuffix(path: string): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1), name = path.slice(slash + 1);
  if (!name) throw new Error(`PosixPath('${path}') has an empty name`);
  const dot = name.lastIndexOf(".");
  return dir + (dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name) + ".toml";
}

/** what a Python Path does with the text: "" and "." are ".", doubled and trailing slashes go */
function normPath(p: string): string {
  if (!p) return ".";
  const abs = p.startsWith("/");
  const parts = p.split("/").filter((x) => x && x !== ".");
  return (abs ? "/" : "") + (parts.join("/") || (abs ? "" : "."));
}

export interface ConfigGenIO { stdout: { write(s: string): unknown }; stderr: { write(s: string): unknown } }

/** __main__ -> config_gen.main(): the exit code */
export async function configGen(argv: string[], io: ConfigGenIO = process): Promise<number> {
  const prog = "mod-rack config";
  const error = (msg: string) => { io.stderr.write(`${usageOf(prog, CONFIG_OPTIONS)}\n${prog}: error: ${msg}\n`); return 2; };
  try {
    const known = new Map<string, Info>();
    for (const item of (parseToml(readFileSync(PLUGINS_PATH, "utf8")).plugins ?? []) as Info[]) known.set(item.uri as string, item);

    let ns: Record<string, unknown>;
    try {
      const [parsed, extras] = parseKnownArgs(prog, CONFIG_OPTIONS, argv);
      if (parsed.help) { io.stdout.write(helpOf(prog, CONFIG_OPTIONS)); return 0; }
      if (extras.length) throw new UsageError(prog, usageOf(prog, CONFIG_OPTIONS), `unrecognized arguments: ${extras.join(" ")}`);
      ns = parsed;
    } catch (e) {
      if (e instanceof UsageError) { io.stderr.write(e.text); return 2; }
      throw e;
    }

    const baseUrl = ((ns.server as string | null) || DEFAULT_SERVER_URL);
    const transport = createNodeTransport({ baseUrl });
    await transport.detectVersion!();                                 // Client.__init__
    const listed = await transport.request(rest.effectList());       // effect_list returns None for an error answer: len() of it fails
    if (listed === null) throw new Error("object of type 'NoneType' has no len()");
    const list = listed as Info[];
    logger.info("Fetched plugins: %s", list.length);

    const parts = [header(baseUrl, ns.routing_mode as string)];
    let count = 0;
    for (const plugin of list) {
      for (const k of ["uri", "name", "brand", "category"]) if (!(k in plugin)) throw keyError(k);
      let info: Info = { uri: plugin.uri, name: plugin.name, brand: plugin.brand, category: plugin.category, disable_ports: [], join_inputs: "false", join_outputs: "false" };
      const fix = known.get(info.uri as string);
      if (!ns.allow_all && !fix) continue;
      if (!ns.no_fix && fix) {
        info = { ...info, ...fix };
        info.join_inputs = pyStr(info.join_inputs).toLowerCase();
        info.join_outputs = pyStr(info.join_outputs).toLowerCase();
      }
      info.disable_ports = jsonDumps(info.disable_ports);
      parts.push(pluginText(info));
      count++;
    }

    let out = normPath(ns.output as string);
    if (existsSync(out) && statSync(out).isDirectory()) out = join(out, "config.toml");
    out = withTomlSuffix(out);
    logger.info("Parsed plugins: %s", count);
    if (!existsSync(dirname(out))) throw new Error(`[Errno 2] No such file or directory: ${pyRepr(out)}`);
    writeFileSync(out, parts.join(""));
    io.stderr.write(`Config saved to '${out}'\n`);
    return 0;
  } catch (e) {
    return error(pyStr(e));
  }
}

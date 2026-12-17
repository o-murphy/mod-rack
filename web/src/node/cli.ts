// `mod-rack headless`: the router as a service. A port of __main__.py (the command line) and service.py's main() (the flow):
// load the config, connect to MOD, run the rack, optionally serve the router configuration (`--rack-ws-port`, the :9000 WebSocket)
// and the web app (`--web-port`, what serve.py did).
import { DEBUG, ColorPrint, logger, pyStr } from "./logger.ts";
import { loadConfig } from "./config-file.ts";
import { createNodeTransport } from "./transport.ts";
import { createModClient } from "../core/mod-client.ts";
import { createRack, type LogKind, type Rack } from "../core/engine.ts";
import { DEFAULT_SERVER_URL } from "../core/transport.ts";
import { configGen } from "./config-gen.ts";
import { createConfigHub } from "./config-hub.ts";
import type { RackLike } from "./config-service.ts";
import { startConfigWsServer, type ConfigWsServer } from "./config-ws-server.ts";
import { startServer, type Listening } from "./app.ts";
import { parseKnownArgs, parseArgs, helpOf, usageOf, UsageError, type OptionSpec } from "./argparse.ts";

export const DEFAULT_CONFIG_PATH = new URL("../../assets/config_example.toml", import.meta.url).pathname;
export const DEFAULT_WEB_PORT = 8080;

export const HEADLESS_OPTIONS: OptionSpec[] = [
  { long: "--server", short: "-s", kind: "value", default: DEFAULT_SERVER_URL, help: "MOD server URL" },
  { long: "--config", short: "-c", kind: "value", default: DEFAULT_CONFIG_PATH, help: "Config" },
  { long: "--rack-ws-port", short: "-p", kind: "optional", type: "int", const: 9000, default: null, metavar: "RACK_WS_PORT", help: "Rack WebSocket server on port (default: 9000 if flag present)" },
  { long: "--web-port", kind: "optional", type: "int", const: DEFAULT_WEB_PORT, default: null, metavar: "WEB_PORT", help: `Serve the web app on this port (default: ${DEFAULT_WEB_PORT} if flag present)` },
  { long: "--no-router", kind: "flag", help: "Do not run the router: serve the web app and the config only (a browser then links the plugins itself); needs --web-port" },
  { long: "--slave", kind: "flag", help: "Slave" },
  { long: "--verbose", kind: "flag", help: "Verbose logging" },
];

export interface HeadlessArgs { server: string; config: string; rack_ws_port: number | null; web_port: number | null; slave: boolean; verbose: boolean; no_router: boolean }

export function parseHeadlessArgs(argv: string[]): HeadlessArgs {
  const ns = parseArgs("mod-rack headless", HEADLESS_OPTIONS, argv) as unknown as HeadlessArgs;
  if (ns.no_router && ns.web_port === null) throw new UsageError("mod-rack headless", usageOf("mod-rack headless", HEADLESS_OPTIONS), "argument --no-router: needs --web-port");
  return ns;
}

export const helpText = (): string => helpOf("mod-rack headless", HEADLESS_OPTIONS, "MOD Rack WebSocket Server");

/** rack.py's `_cp` (coloured stdout + log at DEBUG) and `_log`, as the engine's `log` option */
export function createRackLog(): (msg: string, kind?: LogKind, level?: "warning" | "error") => void {
  const rackLog = logger.getChild("mod_rack.rack"), pluginLog = logger.getChild("mod_rack.plugin");
  const cp = new ColorPrint(rackLog);
  const levels = { warning: 30, error: 40 } as const;
  return (msg, kind = "info", level) => {
    switch (kind) {
      case "green": case "blue": case "red": case "yellow": cp[kind](msg, level ? levels[level] : DEBUG); break;
      default: (msg.startsWith("[PLUGIN]") ? pluginLog : rackLog)[kind](msg);
    }
  };
}

export interface Running { rack: Rack | null; wsServer: ConfigWsServer | null; web: Listening | null; stop(): Promise<void> }

/** service.py main() after the arguments: everything that runs. Rejects when the rack cannot start (e.g. no plugins configured). */
export async function runHeadless(ns: HeadlessArgs): Promise<Running> {
  if (ns.verbose) logger.setLevel(DEBUG);
  const config = loadConfig(ns.config);
  let rack: Rack | null = null, configHolder: RackLike;
  if (ns.no_router) {
    logger.info("Router disabled (--no-router): serving the web app and the config only.");
    configHolder = { config, mode: "MANAGER", reconnectSeamless: async () => {} };         // the config service edits this
  } else {
    logger.info("Connecting to MOD server at %s...", ns.server);
    const transport = createNodeTransport({ baseUrl: ns.server });
    const client = createModClient({ transport, log: (m) => { logger.getChild("mod_rack.mod_client").error(m); } });
    rack = createRack({ client, config, mode: ns.slave ? "observer" : "manager", log: createRackLog() });
    configHolder = rack;
  }
  const hub = createConfigHub({ rack: configHolder, configPath: ns.config, defaultConfigPath: DEFAULT_CONFIG_PATH });

  let wsServer: ConfigWsServer | null = null, web: Listening | null = null;
  if (ns.rack_ws_port !== null) {
    logger.info("Starting Rack WebSocket server on port %s...", ns.rack_ws_port);
    wsServer = await startConfigWsServer({ hub, port: ns.rack_ws_port });
  } else {
    logger.info("Rack WebSocket server disabled (no rack-ws-port flag provided).");
  }
  if (ns.web_port !== null) {
    logger.info("Serving the web app on port %s...", ns.web_port);
    web = await startServer({ mod: new URL(ns.server).host, port: ns.web_port, hub, router: rack !== null });
  }

  try { await rack?.run(); }
  catch (e) { await Promise.all([wsServer?.close(), web?.close()]); rack?.stop(); throw e; }
  return { rack, wsServer, web, async stop() { rack?.stop(); await Promise.all([wsServer?.close(), web?.close()]); } };
}

export interface MainIO { stdout: { write(s: string): unknown }; stderr: { write(s: string): unknown } }

/** __main__.main(): the subcommand, then the service. Returns the exit code once the service has stopped (Ctrl+C / SIGTERM). */
export async function main(argv: string[], io: MainIO = process, signals: Pick<NodeJS.Process, "once"> = process): Promise<number> {
  const [first, ...rest] = argv;
  if (first === undefined || first === "-h" || first === "--help") { io.stdout.write(`usage: mod-rack [-h] {config,headless} ...\n\npositional arguments:\n  {config,headless}\n    config    Generate config\n    headless  Run headless service\n`); return first === undefined ? 2 : 0; }
  if (first !== "headless" && first !== "config") { io.stderr.write(`usage: mod-rack [-h] {config,headless} ...\nmod-rack: error: argument command: invalid choice: '${first}' (choose from 'config', 'headless')\n`); return 2; }
  if (first === "config") { logger.info("--- Starting MOD Rack in %s mode ---", "CONFIG GEN"); return configGen(rest, io); }

  let ns: HeadlessArgs;
  try {
    const [probe] = parseKnownArgs("mod-rack headless", HEADLESS_OPTIONS, rest);
    if (probe.help) { io.stdout.write(helpText()); return 0; }
    ns = parseHeadlessArgs(rest);
  } catch (e) {
    if (e instanceof UsageError) { io.stderr.write(e.text); return 2; }
    throw e;
  }

  logger.info("--- Starting MOD Rack in %s mode ---", "SERVICE (Headless)");
  let running: Running;
  try { running = await runHeadless(ns); }
  catch (e) { io.stderr.write(`Error: ${pyStr(e)}\n`); return 1; }

  return new Promise<number>((done) => {
    let stopping = false;
    const stop = (sig: string) => () => {
      if (stopping) return;
      stopping = true;
      if (sig === "SIGINT") logger.info("Stopping...");
      void running.stop().then(() => done(0));
    };
    signals.once("SIGINT", stop("SIGINT"));
    signals.once("SIGTERM", stop("SIGTERM"));
  });
}

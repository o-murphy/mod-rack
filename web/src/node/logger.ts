// Port of src/mod_rack/logger.py (Python's `logging` as the router uses it): a hierarchy of named loggers under "mod-rack", one console handler on the root
// with the format "%(levelname)s:%(name)s:%(message)s" (the level name coloured), default level INFO, `%`-style arguments, `truncate`, `ColorPrint`.
// Node only (writes to process.stderr / stdout); src/core takes a plain `log(msg)` callback and never imports this.

export const CRITICAL = 50, ERROR = 40, WARNING = 30, INFO = 20, DEBUG = 10, NOTSET = 0;
const LEVEL_NAMES: Record<number, string> = { 50: "CRITICAL", 40: "ERROR", 30: "WARNING", 20: "INFO", 10: "DEBUG", 0: "NOTSET" };

const ANSI = { GREY: "\x1b[38;20m", BLUE: "\x1b[34m", CYAN: "\x1b[36m", YELLOW: "\x1b[33m", RED: "\x1b[31m", BOLD_RED: "\x1b[1;31m", RESET: "\x1b[0m" };
const COLOR_MAP: Record<number, string> = { [CRITICAL]: ANSI.BOLD_RED, [ERROR]: ANSI.RED, [WARNING]: ANSI.YELLOW, [INFO]: ANSI.CYAN, [DEBUG]: ANSI.BLUE };

export const CLI_LOG_FORMAT = "%(levelname)s:%(name)s:%(message)s";

export const levelName = (level: number): string => LEVEL_NAMES[level] ?? `Level ${level}`;

/** Python's repr() of the values a log call passes (str with quotes, None / True / False, numbers as they print, lists, dicts). */
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return Number.isInteger(v) && Object.is(v, -0) ? "-0.0" : String(v);
  if (typeof v === "string") {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    return q + v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t").replace(q === "'" ? /'/g : /"/g, "\\" + q) + q;
  }
  if (Array.isArray(v)) return "[" + v.map(pyRepr).join(", ") + "]";
  if (v instanceof Error) return `${v.constructor.name}(${pyRepr(v.message)})`;
  if (typeof v === "object") return "{" + Object.entries(v as object).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(", ") + "}";
  return String(v);
}

/** Python's str(): strings as they are, everything else like repr (exceptions print their message) */
export const pyStr = (v: unknown): string => typeof v === "string" ? v : v instanceof Error ? v.message : pyRepr(v);

/** `msg % args` for the conversions the router's log calls use: %s %r %d %i %f %% (a message without args is printed as is, like logging does) */
export function formatMessage(msg: string, args: unknown[]): string {
  if (!args.length) return msg;
  let i = 0;
  return msg.replace(/%([sdirf%])/g, (_, c: string) => {
    if (c === "%") return "%";
    const a = args[i++];
    if (c === "s") return pyStr(a);
    if (c === "r") return pyRepr(a);
    if (c === "d" || c === "i") return String(Math.trunc(Number(a)));
    return Number(a).toFixed(6);
  });
}

export interface LogRecord { name: string; levelno: number; levelname: string; message: string }
type Handler = { level: number; format(r: LogRecord): string; emit(line: string): void };

export class Logger {
  level = NOTSET;
  readonly handlers: Handler[] = [];
  private children = new Map<string, Logger>();
  readonly name: string;
  readonly parent: Logger | null;
  constructor(name: string, parent: Logger | null = null) { this.name = name; this.parent = parent; }

  /** Logger.getChild("a.b") -> "<name>.a.b" */
  getChild(suffix: string): Logger {
    const full = `${this.name}.${suffix}`;
    let l = this.children.get(full);
    if (!l) { l = new Logger(full, this); this.children.set(full, l); }
    return l;
  }
  setLevel(level: number) { this.level = level; }
  getEffectiveLevel(): number { for (let l: Logger | null = this; l; l = l.parent) if (l.level) return l.level; return NOTSET; }
  isEnabledFor(level: number) { return level >= this.getEffectiveLevel(); }

  log(level: number, msg: string, ...args: unknown[]) {
    if (!this.isEnabledFor(level)) return;
    const rec: LogRecord = { name: this.name, levelno: level, levelname: levelName(level), message: formatMessage(msg, args) };
    for (let l: Logger | null = this; l; l = l.parent) for (const h of l.handlers) if (level >= h.level) h.emit(h.format(rec));
  }
  debug(msg: string, ...a: unknown[]) { this.log(DEBUG, msg, ...a); }
  info(msg: string, ...a: unknown[]) { this.log(INFO, msg, ...a); }
  warning(msg: string, ...a: unknown[]) { this.log(WARNING, msg, ...a); }
  error(msg: string, ...a: unknown[]) { this.log(ERROR, msg, ...a); }
  critical(msg: string, ...a: unknown[]) { this.log(CRITICAL, msg, ...a); }
}

/** ColoredFormatter + CLI_LOG_FORMAT: "<coloured LEVEL>:<name>:<message>" */
export const formatRecord = (r: LogRecord): string => `${COLOR_MAP[r.levelno] ?? ANSI.RESET}${r.levelname}${ANSI.RESET}:${r.name}:${r.message}`;

/** where the console handler writes; stderr like logging.StreamHandler (tests replace it) */
export const sink = { write: (line: string) => { process.stderr.write(line + "\n"); } };

export const logger = new Logger("mod-rack");
logger.setLevel(INFO);
logger.handlers.push({ level: DEBUG, format: formatRecord, emit: (line) => sink.write(line) });

export function truncate(obj: unknown, maxLen = 100): string {
  const s = pyRepr(obj).replace(/\n/g, "");
  return s.length > maxLen ? s.slice(0, maxLen) + "..." : s;
}

/** ColorPrint: prints the message coloured to stdout AND logs it (at DEBUG unless told otherwise) */
export class ColorPrint {
  readonly logger: Logger;
  private out: { write(s: string): void };
  constructor(logger: Logger, out: { write(s: string): void } = { write: (s) => { process.stdout.write(s); } }) { this.logger = logger; this.out = out; }
  private p(code: number, msg: string, level: number) { this.out.write(`\x1b[${code}m${msg}\x1b[0m\n`); this.logger.log(level, msg); }
  green(msg: string, level = DEBUG) { this.p(32, msg, level); }
  blue(msg: string, level = DEBUG) { this.p(34, msg, level); }
  red(msg: string, level = DEBUG) { this.p(31, msg, level); }
  yellow(msg: string, level = DEBUG) { this.p(33, msg, level); }
}

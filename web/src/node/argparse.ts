// The slice of Python's argparse the CLI uses: long / short options, `--opt=value`, `-oVALUE`, unique-prefix abbreviations, `nargs="?"` with a `const`,
// `store_true`, int conversion, argparse's error texts, and `parse_known_args`.

export interface OptionSpec {
  /** "--rack-ws-port" */
  long: string;
  short?: string;
  /** "flag" = store_true, "value" = one argument, "optional" = `nargs="?"` (the `const` when no value follows) */
  kind: "flag" | "value" | "optional";
  type?: "int" | "str";
  const?: unknown;
  default?: unknown;
  help?: string;
  metavar?: string;
  /** the option strings are declared short first (`"-s", "--server"`): it shows in usage and in error labels */
  shortFirst?: boolean;
  choices?: string[];
}

export class UsageError extends Error {
  readonly prog: string;
  readonly usage: string;
  constructor(prog: string, usage: string, message: string) { super(message); this.prog = prog; this.usage = usage; }
  /** what argparse prints to stderr */
  get text(): string { return `${this.usage}\n${this.prog}: error: ${this.message}\n`; }
}

const dest = (o: OptionSpec) => o.long.slice(2).replace(/-/g, "_");
const strings = (o: OptionSpec) => (o.short ? (o.shortFirst ? [o.short, o.long] : [o.long, o.short]) : [o.long]);
const label = (o: OptionSpec) => strings(o).join("/");
const metavarOf = (o: OptionSpec) => o.metavar ?? (o.choices ? `{${o.choices.join(",")}}` : dest(o).toUpperCase());

function convert(o: OptionSpec, v: string, fail: (m: string) => never): unknown {
  if (o.choices && !o.choices.includes(v)) fail(`argument ${label(o)}: invalid choice: ${pyQuote(v)} (choose from ${o.choices.map(pyQuote).join(", ")})`);
  if (o.type !== "int") return v;
  if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(v)) fail(`argument ${label(o)}: invalid int value: ${pyQuote(v)}`);
  return Number(v.replace(/_/g, ""));
}
const pyQuote = (s: string) => (s.includes("'") && !s.includes('"') ? `"${s}"` : `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);

const argsOf = (o: OptionSpec) => (o.kind === "value" ? ` ${metavarOf(o)}` : o.kind === "optional" ? ` [${metavarOf(o)}]` : "");

/** argparse's usage line, wrapped at `width` columns (the terminal's, minus 2) like HelpFormatter._format_usage */
export function usageOf(prog: string, specs: OptionSpec[], columns = Number(process.env.COLUMNS) || 80): string {
  const prefix = "usage: ";
  const parts = ["[-h]", ...specs.map((o) => `[${strings(o)[0]}${argsOf(o)}]`)];
  const textWidth = Math.max(columns - 2, 11);
  const flat = `${prog} ${parts.join(" ")}`;
  if (prefix.length + flat.length <= textWidth) return prefix + flat;
  const indent = " ".repeat(prefix.length + prog.length + 1);
  const lines: string[] = [];
  let line: string[] = [], len = prefix.length - 1;
  for (const part of [prog, ...parts]) {
    if (len + 1 + part.length > textWidth && line.length) { lines.push(line.join(" ")); line = []; len = indent.length - 1; }
    line.push(part); len += part.length + 1;
  }
  if (line.length) lines.push(line.join(" "));
  return prefix + lines.map((l, i) => (i ? indent : "") + l).join("\n");
}

/** argparse's `-h` text: usage, the description, and the options with their help at column 24 */
export function helpOf(prog: string, specs: OptionSpec[], description = "", columns = Number(process.env.COLUMNS) || 80): string {
  const width = Math.max(columns - 2, 11);
  const rows = [{ names: "-h, --help", help: "show this help message and exit" },
    ...specs.map((o) => ({ names: strings(o).map((n) => n + argsOf(o)).join(", "), help: o.help ?? "" }))];
  const helpPos = Math.min(Math.max(...rows.map((r) => r.names.length + 2)) + 2, 24);
  const helpWidth = Math.max(width - helpPos, 11);
  const wrap = (text: string) => {
    const out: string[] = []; let cur = "";
    for (const w of text.split(/\s+/).filter(Boolean)) { if (cur && cur.length + 1 + w.length > helpWidth) { out.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w; }
    if (cur) out.push(cur);
    return out;
  };
  const body = rows.map((r) => {
    const help = wrap(r.help), head = `  ${r.names}`;
    if (!help.length) return head;
    const first = head.length <= helpPos - 2 ? head.padEnd(helpPos) + help[0] : `${head}\n${" ".repeat(helpPos)}${help[0]}`;
    return [first, ...help.slice(1).map((l) => " ".repeat(helpPos) + l)].join("\n");
  });
  return `${usageOf(prog, specs, columns)}\n\n${description ? description + "\n\n" : ""}options:\n${body.join("\n")}\n`;
}

/** argparse's parse_known_args over `specs`: `[namespace, unrecognized arguments]`. `-h` / `--help` yields `help: true`. */
export function parseKnownArgs(prog: string, specs: OptionSpec[], argv: string[]): [Record<string, unknown>, string[]] {
  const usage = usageOf(prog, specs);
  const fail = (m: string): never => { throw new UsageError(prog, usage, m); };
  const ns: Record<string, unknown> = {};
  for (const o of specs) ns[dest(o)] = o.kind === "flag" ? false : o.default ?? null;
  const extras: string[] = [];
  const isOptionLike = (a: string) => a.startsWith("-") && a.length > 1 && !/^-\d+$/.test(a);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { extras.push(...argv.slice(i + 1)); break; }
    if (!isOptionLike(a)) { extras.push(a); continue; }
    if (a === "-h" || a === "--help") { ns.help = true; continue; }

    let o: OptionSpec | undefined, inline: string | undefined;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      inline = eq < 0 ? undefined : a.slice(eq + 1);
      const exact = specs.find((s) => s.long === name);
      const matches = exact ? [exact] : specs.filter((s) => s.long.startsWith(name));
      if (matches.length > 1) fail(`ambiguous option: ${name} could match ${matches.map((s) => s.long).join(", ")}`);
      if (!matches.length) { extras.push(a); continue; }
      o = matches[0];
    } else {
      o = specs.find((s) => s.short === a.slice(0, 2));
      if (!o) { extras.push(a); continue; }
      if (a.length > 2) inline = a.slice(a[2] === "=" ? 3 : 2);
    }

    if (o.kind === "flag") {
      if (inline !== undefined && a.startsWith("--")) fail(`argument ${label(o)}: ignored explicit argument ${pyQuote(inline)}`);
      ns[dest(o)] = true;
    } else if (inline !== undefined) {
      ns[dest(o)] = convert(o, inline, fail);
    } else if (o.kind === "value") {
      const next = argv[i + 1];
      if (next === undefined || isOptionLike(next)) fail(`argument ${label(o)}: expected one argument`);
      ns[dest(o)] = convert(o, next, fail); i++;
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !isOptionLike(next)) { ns[dest(o)] = convert(o, next, fail); i++; }
      else ns[dest(o)] = o.const;
    }
  }
  return [ns, extras];
}

/** parse_args: unknown arguments are an error */
export function parseArgs(prog: string, specs: OptionSpec[], argv: string[]): Record<string, unknown> {
  const [ns, extras] = parseKnownArgs(prog, specs, argv);
  if (extras.length) throw new UsageError(prog, usageOf(prog, specs), `unrecognized arguments: ${extras.join(" ")}`);
  return ns;
}

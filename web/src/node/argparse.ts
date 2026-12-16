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
}

export class UsageError extends Error {
  readonly prog: string;
  readonly usage: string;
  constructor(prog: string, usage: string, message: string) { super(message); this.prog = prog; this.usage = usage; }
  /** what argparse prints to stderr */
  get text(): string { return `${this.usage}\n${this.prog}: error: ${this.message}\n`; }
}

const dest = (o: OptionSpec) => o.long.slice(2).replace(/-/g, "_");
const label = (o: OptionSpec) => (o.short ? `${o.long}/${o.short}` : o.long);

function convert(o: OptionSpec, v: string, fail: (m: string) => never): unknown {
  if (o.type !== "int") return v;
  if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(v)) fail(`argument ${label(o)}: invalid int value: ${pyQuote(v)}`);
  return Number(v.replace(/_/g, ""));
}
const pyQuote = (s: string) => (s.includes("'") && !s.includes('"') ? `"${s}"` : `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);

export function usageOf(prog: string, specs: OptionSpec[]): string {
  const parts = specs.map((o) => {
    const flag = o.short ?? o.long;
    const mv = o.metavar ?? dest(o).toUpperCase();
    return `[${flag}${o.kind === "value" ? ` ${mv}` : o.kind === "optional" ? ` [${mv}]` : ""}]`;
  });
  return `usage: ${prog} [-h] ${parts.join(" ")}`;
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

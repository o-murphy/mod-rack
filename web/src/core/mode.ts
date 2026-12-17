// Who links the plugins: the mode a client starts in (docs/client-router-design.md, section 4). Decided once at start, never switched silently.
import type { Config } from "./config.ts";

export type RouterMode = "server" | "client" | "off";
/** what the user chose: "auto" follows the rules below */
export type ModePref = "auto" | "client" | "off";

export interface ModeInput {
  pref: ModePref;
  /** /_rack/info: null = no host endpoint */
  info: { router: boolean } | null;
  /** the old Python router on :9000 answered */
  legacyRouter: boolean;
  /** the host config, when there is one */
  config: Config | null;
}

export interface ModeDecision { mode: RouterMode; reason: string }

/** `server`: a router runs on the host (its config is the truth; this client never links). `client`: no router, the host keeps a config: this browser runs the engine.
 *  `off`: the user chose it, or there is no config to link by: cables are edited by hand. Never two routers at once: a running router wins over `client`. */
export function decideMode({ pref, info, legacyRouter, config }: ModeInput): ModeDecision {
  if (pref === "off") return { mode: "off", reason: "chosen by the user" };
  if (legacyRouter || info?.router) return { mode: "server", reason: pref === "client" ? "a router runs on the host, so this browser does not run a second one" : "a router runs on the host" };
  if (info && config) return { mode: "client", reason: "no router on the host, this browser links the plugins" };
  return { mode: "off", reason: info ? "the host has no config" : "no router and no host config" };
}

# Client-side router: design draft

Status: **draft for review, nothing implemented yet.** Context: the web client should work with no server-side router, and the same router code
should be able to run under Node / Bun / Deno (headless, on the Pi) instead of the Python service.

## 1. Goals / non-goals

Goals
- One router implementation in TypeScript that runs in the browser **and** in Node-like runtimes, unchanged.
- The web client works with: a Python router (today), no router at all (patchbay or its own router), later a Node router.
- Python stays the reference until the TS router passes every golden vector and a live-MOD run.

Non-goals (for now): replacing the Python service, multi-user conflict resolution beyond "never two active routers", any UI work (Jacks) beyond
what needs the data layer.

## 2. Layers

```
 UI (DOM)      rack.ts, graph.ts, rail.ts, jacks.ts ...        browser only
 ------------------------------------------------------------------------------
 core          protocol   parseWs, command builders           no DOM, no Node API
 (pure TS)     graph      state store: slots, ports, hw, edges  fed by MOD events
               routing    layout + chainConnections + planSync  (done, golden-tested)
               config     schema, parse / serialize, defaults   same schema as Python
               engine     createRouter({ transport, config, clock })
 ------------------------------------------------------------------------------
 ports         Transport    rest(method, path), send(cmd), onEvent(cb), reconnect
 (interfaces)  ConfigSource get(), set(patch), save(), subscribe(cb)
               Clock        setTimeout / clearTimeout / now     (tests use a fake)
 ------------------------------------------------------------------------------
 adapters      browser: fetch + WebSocket + localStorage
               node:    global fetch / WebSocket (Node >= 22) + fs for the config file
               server-router: ConfigSource that talks to ws://host:9000 (config_get / config_set)
```

Rule: `core/` imports nothing from the DOM, `window`, `location`, `localStorage`, `fs`. Everything it needs from the outside comes through a port.
`erasableSyntaxOnly` is already on, so Node 24+ (the chosen minimum) runs the `.ts` files directly (no build step for the headless entry).

What is already core-shaped today: `routing.ts`, `graph-model.ts` (takes `st` as data), `parseWs` in `mod-api.ts`, `model.ts` (`createState`, `newSlot`,
`applyMeta`). What is mixed: `events.ts` (updates `st` **and** calls `scheduleRender` / `postSkin` / `touchCard`), `connection.ts` (WebSocket + DOM status line),
`mod-api.ts` `createApi` (uses `st.base`), `prefs.ts` (localStorage).

## 3. What the Python Orchestrator does, and where it goes

| Python (`rack.py` Orchestrator / Rack) | TS target |
|---|---|
| `_on_graph_*` handlers: plugin add / remove, hw port add / remove, connect / disconnect, loading start / end, reset | `core/graph` reducer (the data part of today's `events.ts`) |
| `PluginSlot` port lists, `disable_ports`, `join_*` from the whitelist entry | `core/engine` builds `RSlot` from `EffectMeta` + config (live checks already do this by hand) |
| `_schedule_reconnect` (debounce), `reconnect_seamless` (plan, connect first, then disconnect) | `engine.reconcile()` using `planChain`; debounce via `Clock` |
| `_normalize_layout`, `_reorder_slots_by_pos`, `_request_update_positions` (writes `plugin_pos`) | `engine` + `routing.normalize` / `moveSlot` |
| plugins not in the whitelist are removed right after being added | `engine` policy, off in `off` mode |
| `request_add_plugin(_at)`, `request_remove_plugin`, `request_move_slot` | engine commands the UI calls (the UI already does most of this itself) |
| `filter_gui_controls` | UI-side filter on controls, driven by config |
| rack order / param observers pushed to WS clients | not needed: the client sees the same MOD events |

The Python-only parts (WS server on :9000, config file writing, `config_save`) are not ported to the browser; the Node adapter may get a server later.

## 4. Client modes (who is allowed to link)

| mode | when | who links | config comes from |
|---|---|---|---|
| `server` | `config_get` on :9000 answered | the server router; the client only shows and edits its config | the router |
| `client` | no router answered, user did not choose `off` | this client (`engine.reconcile()` with `planChain`) | a client-side ConfigSource |
| `off` | `routing_mode = patchbay`, or chosen by the user | nobody; cables are edited by hand (REST connect / disconnect, echoed back as events) | any |

Rules: the mode is decided at start and shown in the UI; no silent switching while running; if the server router disappears, the client does **not**
promote itself, it shows "router offline" and the user decides. In `server` mode the router's config is the source of truth.

## 5. Config

- One schema for Python and TS: `[hardware]`, `[rack]` (`routing_mode`, `filter_gui_controls`), `[[plugins]]` (`name`, `uri`, `category[]`, `disable_ports[]`, `join_inputs`, `join_outputs`).
- `core/config` parses and serializes TOML (small dependency, e.g. `smol-toml`, works in browser and Node) and validates like pydantic does.
- Tested the same way as routing: Python generates vectors (`parse -> dump`, invalid inputs with the error kind), TS replays them. This also catches things like the string-vs-list `category` bug.
- `ConfigSource` implementations: `server` (via :9000), `local` (browser localStorage), `file` (Node). The UI and the engine never read storage directly.

## 5b. Where the client-mode config lives (decided: one file on the MOD host)

Decision: the config is a file in the user's tree on the MOD host, **the same file for every client**; clients fetch and write it, and a CLI option
overrides the path. (Per-browser `localStorage` is out: two phones with different configs would both link and fight.)

What the MOD API can do with user files (checked in the bundled mod-ui 0.14.4, `mod/webserver.py`): `POST /files/upload` stores a file under a
type directory (`Reverb IRs` by default, or by `filetype`), **renames on a name conflict (never overwrites)**, and there is no endpoint to read
an arbitrary user file back or to delete one (`GET /files/list` lists by type and extension). So the stock API cannot hold a config that is edited in place.

Proposed mechanism: a tiny same-origin endpoint on the process that already serves the web client (`serve.py` today, the Node adapter later), next to MOD:
`GET /_rack/config` and `PUT /_rack/config` (TOML text, or JSON), backed by one file, e.g. `<user data dir>/mod-rack/config.toml`.
- Default path is in the user's tree on the host; `--config <path>` (CLI) overrides it for that process. Clients never choose a path.
- The Python router, when present, reads and writes the same file (today `--config`), so `server` and `client` modes share one source of truth;
  its `config_get` / `config_set` on :9000 stay as they are (and `GET /_rack/config` can simply read the file the router saved).
- Writes are whole-file with a version / mtime check (compare-and-swap), so two clients editing at once get a conflict instead of silent overwrite.
- It is a new endpoint of **our** server, not a MOD API change, so a plain MOD with only the static client still falls back to `off` (patchbay) with an in-memory default config.

To revisit later: MOD devices run a separate File Manager service (port 8081, shown as an iframe in mod-ui; greyed out in MOD Desktop). Its API is unknown
(not in mod-ui's code, nothing found online). If it turns out to read / overwrite arbitrary files, it can become another `ConfigSource` next to our endpoint.

Still open: with the file shared, two clients in `client` mode compute the same plan, so they converge (plans are idempotent). Whether to also require
a manual "be the router" guard is now only a UX question, not a correctness one.

## 6. Testing

1. Pure units: `routing` (done, golden), `config` (golden from Python, new).
2. **Event-stream replay**: record real MOD WS traffic (from the live-MOD recipe), feed it to the Python Orchestrator and to the TS engine with a fake Transport, compare the sequence of REST / WS commands (order-insensitive inside a plan). This is the equivalence test for the engine, like the golden vectors are for routing.
3. Live-MOD checks (`web/tests/live/`) for what mocks cannot show (done for chain modes; add `disable_ports`, joins from the real `config_modep.toml`, MIDI / CV).
4. The browser UI keeps the existing DOM / WS comparison between builds.

## 7. Phases

- **P0** this document, decisions below.
- **P1** `core/config` (+ vectors) and `core/graph` (reducer extracted from `events.ts`, UI effects stay in `events.ts` as a thin subscriber); `ConfigSource` interface with the `server` implementation (what `router-link.ts` does today). No behaviour change; DOM / WS comparison must stay identical.
- **Jacks (read-only) can start after P1**: it needs only the graph state and `ConfigSource.get()` (`routing_mode`).
- **P2** `engine` with fake Transport / Clock, event-stream replay tests against Python.
- **P3** `client` mode in the browser behind a flag; `local` / host-stored config; mode selector in the UI.
- **P4** Node adapter (headless entry, `file` config), live-MOD run, then decide about retiring Python.

## 8. Decisions needed

1. Directory layout: a new `web/src/core/` (no DOM) next to the UI files, moving `routing.ts`, `graph-model.ts`, `model.ts`, `config.ts` there; or keep a flat folder and enforce "no DOM" by an eslint rule. (I would move them: the boundary is then visible.)
2. (decided: host file shared by all clients, CLI override; see 5b.) Confirm the endpoint on our own server (`/_rack/config`), since the MOD API cannot overwrite or read back user files; and whether the manual guard is still wanted.
3. TOML in the client: accept a small dependency (`smol-toml`), or have the client speak JSON and keep TOML only at the Python / file edge?
4. (decided: **Node 24+**; runs `.ts` directly with type stripping, global `fetch` / `WebSocket`, no build step for the headless entry.) The Pi image must then ship Node 24+ (not the distro package); Bun / Deno stay optional.
5. Do the P1 refactor before Jacks (my suggestion), or Jacks first on the current `st`?

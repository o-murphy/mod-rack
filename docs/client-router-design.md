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

To revisit later: MOD devices run a separate File Manager service (port 8081, shown as an iframe in mod-ui; greyed out in MOD Desktop).
**Found in our own code:** the Python router already reads its config from the MODEP file server, `GET http://<host>:8081/download/file/rack/config.toml`
(`Orchestrator._fetch_config` via `Client.download_file`; ported as `ModClient.downloadFile` in `core/mod-client.ts`). So reading a config from the user's file tree
over :8081 works today on MODEP; a **write** API of that service is still unknown (not in mod-ui's code, nothing found online, not testable in MOD Desktop).
Candidate `ConfigSource` kinds, then: `fileserver` (read from :8081, plus write if the API turns out to allow it) next to our own `/_rack/config` endpoint.
A browser needs CORS on :8081 for it; a Node router does not.

Still open: with the file shared, two clients in `client` mode compute the same plan, so they converge (plans are idempotent). Whether to also require
a manual "be the router" guard is now only a UX question, not a correctness one.

## 6. Testing

1. Pure units: `routing` (done, golden), `config` (golden from Python, new).
2. **Event-stream replay**: record real MOD WS traffic (from the live-MOD recipe), feed it to the Python Orchestrator and to the TS engine with a fake Transport, compare the sequence of REST / WS commands (order-insensitive inside a plan). This is the equivalence test for the engine, like the golden vectors are for routing.
3. Live-MOD checks (`web/tests/live/`) for what mocks cannot show (done for chain modes; add `disable_ports`, joins from the real `config_modep.toml`, MIDI / CV).
4. The browser UI keeps the existing DOM / WS comparison between builds.

## 7. Phases

- **P0** this document, decisions below.
- **P1** `core/config` (+ vectors), `core/graph` (reducer), `ConfigSource` interface with the `server` implementation (what `router-link.ts` did). No behaviour change; DOM / WS comparison stays identical.
- **P2** `core/engine`: the Orchestrator (events -> state -> debounced reconcile with `planChain`, layout normalisation / `plugin_pos`, whitelist policy), `core/mod-client` (REST + WS commands behind `Transport`), with fake Transport / Clock and event-stream replay tests against Python.
- **P3** `client` mode in the browser (`/_rack/config` endpoint, mode selector), `serve.py` side of the endpoint.
- **P4** Node adapter (headless entry on Node 24+, `file` config, the config service: express + `/_rack/config`, no thin-client WS protocol: the MicroPython client and `order` / `thumb` / `list` / `param` / `bypass` / `mv` on :9000 are removed, the client reads MOD directly), live-MOD parity with the Python router in every mode, then decide about `config_gen.py`, `micropython/` and the uv + systemd install, freeze the golden vectors, and remove the Python service.
- **Then Jacks** (Front / Back view, read-only first), on top of the finished core. Done (J0-J5, `docs/jacks-plan.md`): the Jacks toggle sits in the top row; editing is allowed only in router mode `off` or `routing_mode = patchbay`. Open: J6, whether Jacks makes the Graph overlay redundant.

## 8. Decisions (all taken)

1. Directory layout: `web/src/core/` (no DOM) next to the UI files; `routing.ts`, `graph-model.ts`, `model.ts` and the new `config.ts` move there.
2. Config location in `client` mode: one host file behind our own endpoint `/_rack/config` (section 5b), CLI override of the path. No "be the router" button for now (shared config + idempotent plans make it a UX question only).
3. TOML in the client: yes, with a small dependency (`smol-toml`); one schema and one format everywhere.
4. Minimum Node: 24+ (type stripping, global `fetch` / `WebSocket`); Bun / Deno optional.
5. Order: the **whole port first** (P1 core / config / graph / `ConfigSource`, P2 engine, P3 client mode, P4 Node adapter and live parity), Python removed after that; **Jacks come after the port**.

UI notes from the owner (for the Jacks / settings work, not for P1): the footer is already crowded, so the host (IP) field and some of the toggles move to a side dialog;
the Jacks (Front / Back) toggle goes into the top row next to Rack / MOD UI.


## 9. Decisions after the first Node steps

- The end goal is **Node.js + the web app only**: when the port is done the Python client / service / `pyproject.toml` / `uv.lock` go. The golden vectors (`tests/golden/*.json`, written by the real Python code) stay as frozen fixtures; their generators go with Python (the git history keeps them).
- The router service on Node is one app: static web client, the proxy to MOD that `web/serve.py` is today, `/_rack/config`, the headless router (core/engine). Framework: **Hono** (+ `@hono/node-server`, `ws` for the WebSocket proxy): its handlers are `(Request) => Response`, so the app also runs on Bun / Deno.
- The thin-client commands of the old router WS (`order`, `thumb`, `list`, `param`, `bypass`, `mv`) and the MicroPython client are gone; the router WS keeps only the configuration (`src/node/config-service.ts`, golden `tests/golden/wsserver.json`). A client with its own router reads MOD directly.
- `ValidationError` texts of the config commands are pydantic's (`src/core/pydantic.ts`, `src/core/pyjson.ts`, golden `tests/golden/pydantic.json`).

## 10. P3 as built (client mode in the browser)

- The Node app answers `GET /_rack/info` -> `{"router": true|false}` (does a router run in that process) next to `/_rack/config` and the config WebSocket `/_rack/ws`. `mod-rack headless --no-router --web-port N` serves the web app and the config without a router (the config service edits the loaded config in memory, `config_save` writes the file).
- `core/mode.ts` `decideMode({pref, info, legacyRouter, config})`: `off` when the user chose it; `server` when a router runs (the Node one per `/_rack/info`, or the old Python one on :9000), also when the user asked for `client` (never two routers); `client` when the host has a config and no router; otherwise `off`.
- `js/router-link.ts` decides once at start and shows a footer chip `Router: server | client | off` (hidden on a plain MOD). Click cycles the preference auto -> client -> off; it is stored in prefs (`routerMode`) and applies after a reload (no switching while running).
- `client`: the page runs `createRack` (the engine of `core/engine.ts`) over its own `createTransport` (same-origin REST, WS `/websocket` through the `wsUrl` option) in `manager` mode with the host config; a config changed elsewhere is adopted by `rack.applyConfig` (whitelist now, routing mode with a seamless re-route; hardware settings still need a restart, as in Python).
- Not done: editing the config from the UI (the PUT endpoint and `config_set` commands exist), a `file server :8081` source.
- Checked live (MOD 0.14.4, headless Chromium): with `--no-router` the page shows `Router: client` and links a plugin added through MOD's REST (capture -> plugin -> playback, position normalised to 220/130 like the Python router); with the router running it shows `Router: server` and does not start the engine.

## 11. Python removed

The port is finished and the Python code is gone: `src/mod_rack/`, `web/serve.py`, `pyproject.toml`, `uv.lock`, the Python tests and golden generators, the pre-commit hooks (uv / mypy / ruff) and `scripts/`.
Last commit that has them: **`a567d07`**. The golden vectors moved to `web/tests/golden/` (frozen, see its README); CI now runs `typecheck`, `lint`, `test`, `build` in `web/`.
The live differential tools against the real Python Rack and Tornado (`web/tests/live/engine.ts`, `pydrv.py`, `serve-parity.ts`) went with it; their results are in `docs/python-parity-audit.md`.

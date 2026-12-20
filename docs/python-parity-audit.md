# Python ↔ TypeScript parity audit

What of `src/mod_rack/` is ported to `web/src/core/`, how it is verified, where the two differ **on purpose**, and what is **not
ported yet**. The Python code is the reference; the TypeScript tests replay vectors that the real Python classes wrote
(`tests/gen_*_golden.py` → `tests/golden/*.json`, kept current by `tests/test_*_golden.py`).

## 1. Ported and verified against Python

| Python | TypeScript | Verified by |
|---|---|---|
| `rack.GridLayoutManager`, `RoutingManager` (`calculate_chain_connections`, `plan_sync`, `plan_chain`, pairs, join rules) | `routing.ts` | `golden/routing.json` (730 cases) |
| `schema.config` (`Config`, `parse`, `to_toml`, lookups, lax bool coercion) | `config.ts`, `coerce.ts` | `golden/config.json` (33 cases, incl. the lookups) |
| `schema.effect` (`Effect` and its parts, validation, defaults) and pydantic's lax int / float / bool / str | `effect.ts`, `coerce.ts` | `golden/schema.json` (every probe value for each type, 40+ effect answers) |
| `mod_client.WsProtocol.parse`, WS command text, REST request shapes, the exact URL `requests` builds (`quote_plus`), `_parse_response`, `ws_url`, `download_file` URL, `_get_version`, `WsConnection` reconnect / close rules | `protocol.ts`, `transport.ts` | `golden/protocol.json` (incl. 9 URL vectors) + `transport.test.js` |
| `mod_client.WsClient` (`on` with `StateSnapshot` replay, `pong`, `effect_*` over WS), `Client` calls used by the router | `mod-client.ts` | `golden/engine.json` (the TS test runs over the real `createModClient`) |
| `controls.PortControl`, `parse_control_ports` | `controls.ts` | `golden/controls.json` (6 effects × probes) |
| `plugin.Plugin` (ports filter / sort, `disable_ports`, control cache, bypass, `param_set`, `bypass`, `load_supported`, `thumbnail`) | `engine.ts` | `golden/engine.json` |
| `rack.PluginSlot`, `HardwareSlot`, `Orchestrator`, `Rack` (all handlers, debounce, normalisation, `reconnect_seamless`, `request_*`, `clear`, OBSERVER / MANAGER, whitelist removal) | `engine.ts` | `golden/engine.json` (35 scenarios: commands with times, WS text, final state, order emissions; init from the file server; failed adds; first / last / only slot removal) + `engine-lock.test.js` |

## 2. Differences that remain

The rule: reproduce Python exactly, because its choices exist to keep the routing from breaking. What is left cannot be done in JS or
belongs to a later phase.

| What | Python | TypeScript | Why |
|---|---|---|---|
| Float text in commands | `f"{1.0}"` → `1.0`; ints stay `1` | `param_set` values are sent as the float repr (`pyFloatStr`); a REST position of a whole number is `220`, not `220.0` | JS cannot tell `1` from `1.0`. MOD parses both. |
| No reconnect after a DNS / SSL error or a 401 / 403 / 404 answer to the upgrade | `WsConnection._is_recoverable` | the browser always reconnects | a browser `WebSocket` does not say why it failed. The Node adapter (P4) gets the error cause and will port the rule. |
| `User-Agent` header | a Firefox string (`HEADERS`) | the browser ignores it; `PYTHON_HEADERS` is exported for the Node adapter | the header is forbidden in browsers |
| MOD version (`Client._get_version`) | read from the redirect of `/` | `detectVersion()` does the same, but a browser cannot read a redirect's `Location`, so there it stays `0.0.0` (MOD answers either way) | platform limit; Node / Deno read it |
| Event listeners | weak references | explicit unsubscribe (`slot.dispose()` when a slot goes) | no GC hook in JS |
| `onAny` | — | extra listener for the UI, no replay | the UI needs every event |
| `StateSnapshot` identity of events Python leaves unmodelled | `UnknownEvent`: the whole message | the whole event as JSON | same effect |
| One event queue | one WS thread | `enqueue`: events one after another; timers run beside it | same model: a handler runs to the end before the next event |

* **Hardware and plugin settings apply live.** Python read `[hardware]` once at start (`restart_required`) and took a plugin's `disable_ports` / `join_*` only when the plugin was loaded; the TS engine rebuilds the hardware slots and the loaded plugins' ports / joins on a config change (`engine.refreshConfig`) and re-routes. The config-service golden replay hides this (the Python behaviour); `web/tests/live-config.test.js` covers the new one. Reason: the router settings panel (`docs/router-settings-panel.md`).

Were differences before and are now ported: the REST timeout (the default is **none**, as `requests`; a caller may set `timeoutMs`),
pydantic lax coercion of config values (`coerce.ts`; bool takes `0 / 1 / "yes" / "off" / ...`), the whole `Effect` model validation
(`effect.ts`: a bad `/effect/get` answer throws and the plugin is not loaded), and the **lock** (`threading.RLock`): while
`reconnect_seamless` applies its plan, `connect` / `disconnect` / position handlers wait, so the cache changes only after the plan
(checked on the real Python with two threads, and by `web/tests/engine-lock.test.js`).

## 3. Not ported yet

| Python | Used by | Plan |
|---|---|---|
| `Client.pedalboard_*`, `snapshot_*`, `banks_*`, `midi_*`, `system_info`, `system_prefs` | nothing in Python (router, service, config_gen) | not needed for parity; the web UI has its own calls where it needs them |
| `Config.load(path)` (file; missing file → defaults + warning) | service | Node adapter (P4); the browser gets the text from `ConfigSource` |
| `service.py` (WS server :9000: `config_get`, `list`, `order`, `param`, `bypass`, `mv`, `config_set`, `plugin_allow/deny/set`, `config_save`; `_set_param` accepts INPUT controls only) | the web UI in `server` mode | P4 (Node adapter) |
| `config_gen.py` + `assets/plugins.toml` (generate a config from MOD's plugin list) | CLI `mod-rack config` | P4 decision: port or keep as a small script |
| `__main__.py` CLI, `logger.py` | — | P4 |

## 4. Quirks of Python kept in the port (so the vectors match)

* A second `add` of a label the rack already has appends the slot again (MOD never sends it).
* `resetConnections` alone clears the connection cache but does not schedule a reconnect; the cache stays empty until the order changes.
* A plugin that fails to load (`/effect/get` error) is neither added nor removed; only a plugin that is *not whitelisted* is removed (after one debounce).
* Values reported before a plugin is loaded are applied when it loads (the snapshot replay) and are forgotten when the socket closes.
* `plan_sync` with an empty wanted set plans nothing, so nothing is disconnected either.

## 5. The web UI model is not replaced by the engine

The browser keeps its own presentation model (`core/graph.ts`, `model.ts`, `graph-model.ts`) next to the engine. Replacing it with the
engine's state was considered and rejected, because they answer different questions:

* the UI shows **every plugin MOD has**, also those the whitelist does not allow (greyed out) and in `patchbay` / `off` mode, with no config at
  all; the engine, like the Python router, ignores and removes plugins that are not whitelisted and cannot start without a config;
* a UI control carries presentation data (`kind`, `group`, `inPanel`, patch parameters, files, output meters, skin state) that `PortControl` does not have;
* the UI keeps hardware ports that the config disables (the Jacks view needs them).

What is shared is the wire (`ModClient`, `protocol`) and the pure routing / layout code. In client mode (P3) both models listen to one
`ModClient`: the engine decides the routing, the UI draws what MOD reports.


## Live-MOD verification (MOD 0.14.4)

`web/tests/live/engine.ts` runs one scenario against a live MOD with the TypeScript engine and with the real Python `Rack`, and diffs the final state of MOD after every step
(links, positions). Result: identical for `hard_bypass`, `tripple_track`, `linear` and `patchbay` (small config) and for the real `config_modep.toml`
(167 of its plugins installed there). Steps: start on an empty graph, three REST adds, bypass, `request_add_plugin`, `request_move_slot(0, 2)`, `request_remove_plugin`,
`request_add_plugin_at`, a non-whitelisted plugin (removed after the debounce), `clear`.
Not covered live: `disable_ports` / `join_*` flags on real plugins, WS reconnect, burst adds (their order depends on timing in Python as well).


## Web server (web/serve.py -> web/src/node/app.ts)

`web/tests/live/serve-parity.ts` starts the real Tornado `serve.py` and the Node app on one fake MOD and compares 25 requests (status, Content-Type, Location, body, Etag / 304,
what MOD receives: method, URL, Host, Content-Type, X-Upload-Config, body) and the WebSocket relay (the Host / Origin MOD sees, text frames both ways). Same: the browser's Host goes
to MOD, only Content-Type / Location come back, GET does not follow redirects and POST follows up to 5 (303, or 301 / 302 of a POST, become a GET), a POST always has a Content-Type
(urlencoded by default), gzip is asked for and unpacked, a down or slow MOD (20 s, POST 120 s) is a 599, `/_mod/` asks for `/?v=<release>` (read once), Tornado's error pages and default
`text/html; charset=UTF-8`, `Etag` (sha1 of the body; sha512 for the bundle) with 304 on `If-None-Match`, `Last-Modified` / `If-Modified-Since` and `Expires` of the bundle, HEAD and other methods are 405.

Deliberate differences:
- A `%`-escape in a path (`/a/b%20c`): Tornado decodes it before it builds the MOD URL and answers 400; the Node app passes the path through unchanged (MOD gets what the browser sent).
- A binary WebSocket frame: Tornado forwards it as a text frame (a bug); the relay keeps the frame type. MOD only sends text.
- No `Range` support for the bundle (Tornado advertises `Accept-Ranges`).

## CLI `mod-rack headless` (web/src/node/cli.ts)

Port of `__main__.py` + `service.py main()`: same flags (`--server/-s`, `--config/-c`, `--rack-ws-port/-p [N]`, `--slave`, `--verbose`; argparse rules: `--opt=v`, `-pN`, unique prefixes, `nargs="?"`, same error texts, exit 2) and the same log lines (`--- Starting MOD Rack in SERVICE (Headless) mode ---`, `Connecting to MOD server at ...`, `Starting Rack WebSocket server on port ...`, `Stopping...`). New (not in Python): `--web-port [N]` serves the web app (what `web/serve.py` did) in the same process.

- Engine log calls carry the Python kind (`_cp.green/blue/red/yellow` print coloured to stdout and log at DEBUG, or `WARNING`/`ERROR`; `_log.debug/warning/error`), mapped to `ColorPrint` and the `mod-rack.mod_rack.rack` / `.plugin` loggers.
- `core/transport.ts` logs the `[MOD WS]` / `[MOD HTTP]` lines of `mod_client.py` through an optional `log` hook, and stops reconnecting after a non-recoverable error (`recoverable` hook); `node/transport.ts` supplies `isRecoverable` (DNS and TLS error codes, 401/403/404 handshake answers stop; refused and everything else retries) and websocket-client's `Origin` header.
- Differences: Python's `Process finished with error code` line is not printed (there is no subprocess); an init failure prints `Error: <message>` and exits 1 instead of a traceback; `%`-formatting of the `[MOD HTTP] GET ... params=` dict uses the JS values (`1` vs `1.0`); `[MOD WS] Parse` / `UnknownEvent` lines are not ported.
- `mod-rack config` is ported (`node/config-gen.ts`), replayed against `tests/golden/configgen.json` (27 cases made by running the real Python command with a fake MOD client: templates, known-plugin fixes, `--no-fix`/`--allow-all`, output path rules incl. `with_suffix`, KeyError / OSError texts, argparse errors and `-h`). Python's two `logger.info("...:", n)` calls were broken (a logging error on stderr): fixed in `config_gen.py` itself (`%s`), the port logs the same lines. A MOD error answer is replayed over HTTP too (`object of type 'NoneType' has no len()`, as in Python). `node/argparse.ts` now also reproduces argparse's usage wrapping, `-h` layout, `choices` and declaration order of option strings.
- Live check against MOD 0.14.4 (mod-desktop, config_modep.toml): the Node service connects, routes (add of a plugin gives the same coloured log sequence), serves `/` and `/_rack/config`, survives mod-ui being killed and restarted (`ECONNREFUSED` retried, `■ Reloading detected`, graph rebuilt) and stops on SIGINT.

## Installer (scripts/install.sh)

Replaces "uv + systemd" for the Node service: Node.js >= 22.18 (system one, or the official tarball with its SHA-256 checked, into `<prefix>/node`), `web/{src,assets,public,modgui*.html,package*.json}` copied to `/opt/mod-rack`, `npm ci --omit=dev`, a `mod-rack` command, `/etc/mod-rack/config.toml` from `mod-rack config` (the example config when MOD is not reachable; an existing config is never touched), `mod-rack.service` (`After=mod-ui.service`, `Restart=on-failure`). Checked here with a fake MOD (install, run the installed copy, re-run, uninstall, the Node download, the unit text with a stub `systemctl`); not run under real systemd or on a Pi yet.

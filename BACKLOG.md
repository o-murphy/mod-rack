# Backlog

Open work for mod-rack, grouped by area and roughly ordered by priority inside each group.
`todo.md` keeps the older core TODO list and the history of what is done.

Legend: **[P1]** next up, **[P2]** soon, **[P3]** later / idea.

## Product goal

**Everything the official MOD web UI can do, with our rack view instead of the pedalboard (graph) view,
plus communication with the router.**

- The client speaks the MOD protocol directly (REST + WS); the router is a separate, optional peer that owns
  routing and slot layout. Router-specific features go over the router WS (`:9000`), everything else over MOD.
- Rack view replaces: free canvas, manual cables, plugin positions as a user concern.
  The router derives connections and positions from the slot order.
- Escape hatch: `routing_mode = "patchbay"` disables auto-routing for people who want manual cables.
- **Decision:** the client is a shell with two tabs, **Rack** (our native view) and **MOD UI** (the official web UI in an
  iframe, same origin through `serve.py` under `/_mod/`). Whatever is not native yet is covered by the MOD UI tab; the
  parity matrix below is the migration plan (each row ends up "in MOD UI tab" or "native").
  `mod-ui` is AGPL-3.0-or-later (this project is LGPL-3.0-or-later); the owner is fine with AGPL, so forking or patching
  the official frontend (e.g. injecting a native "Rack" tab into its sidebar via the proxy) stays an open option. The
  shell with two tabs is kept as the default because the official UI is not mobile-friendly.
- The router already understands the pedalboard standard, so loading a pedalboard in the MOD UI tab is expected to be
  picked up by the router like any other graph change (to be verified end to end).
- Design rules that fall out of this:
  - Anything that replaces the whole graph (load pedalboard / snapshot / reset) must end with the router re-syncing
    its slots and re-routing (the router already reacts to `loading_start` + `add` events; policy for positions and
    connections stored in the pedalboard file still needs to be decided).
  - Anything that edits connections or positions by hand is intentionally NOT exposed in rack view.
  - Only one manager at a time; other clients are observers (see Router).

## Web client (`web/src/`, bundled into `web/public/`)

Single-file, mobile-first client that talks to the **MOD API directly** (REST + WS) and
mirrors the names in `mod_client.py`. Served by `web/serve.py` (same-origin proxy).

The UI language is **English** (decided; all strings in `web/src/`). Inputs are at least 16 px (no iOS zoom on focus).

Done: slot list, rotary knobs (4 per row, immediate touch response, no mouse wheel) or **sliders** (footer chip
"Knobs / Sliders", remembered; integer sliders snap to each value), bypass, drag-handle reorder
(animated, auto-scroll, collapses open slots; on touch it starts after a 350 ms hold on the handle, so scrolling over it
does not reorder), thumbnails with tinted backgrounds, add plugin (picker, non-whitelisted
plugins greyed out via the router WS), file parameters (`atom:Path`) with upload, control types
(toggle / trigger / enum / integer / log), generic output meters (`output_set`), WS auto-reconnect, in-place card updates,
friendly plugin names + brand in slot headers.

Controls in the standard view are **sorted by kind** (knobs, then switches / buttons, then full-width lists) so rows never
mix cell heights; port groups declared by the plugin (`portGroups`, only ~4 of 238 plugins do) become section headings.
Switches are large (64x38, above the 44 px touch target). Plain **patch parameters** (`atom:String / Int / Float / Bool`, e.g. Notes: text area +
font-height knob) are supported in the standard view (`patch_set` / `patch_get`); a skin that loads late gets every
remembered `patch_set` value in its `init` (so the Notes text survives a reload).

**Double-tap a knob = default** (`ranges.default` from `/effect/get`; not for toggles / lists / triggers or plugins without
a default), in the standard view and in the MOD view (`modgui-embed.html`); in the standard view tapping the value
also lets you type a number (patch parameters: typing only, no default). **Clear all** is in the slot menu next to
Delete (confirm, then removes the plugins one by one; not yet checked against the router's re-sync). The slot menu keeps
Add before / after, Replace + view switch and Delete + Clear all in one row each.

**Rack style** (footer chip "Cards / Rack", remembered; first iteration, CSS only): the list looks like studio rack gear - two steel rails
with holes, faceplates with screws in the corners, a stamped unit number, silkscreen-style name (upper case, spaced), the plugin's colour as
a strip on the left edge, and the bypass as a push button with a green / dark-red LED. Works with the Patchbay rail and all open modes.
Ideas, not done: real patchbay jack sockets (IN / OUT, linked by the rail lines), 1U / 2U faceplate heights by plugin type, an LED for
the signal level, engraved knob rings, a matching look for the MOD view and the graph.

**Plugin presets**: slot menu -> "Presets" sheet: the plugin's presets from `/effect/get` (`presets`), tap to load
(`/effect/preset/load`), the current one is marked (WS `preset /graph/<label> <uri|null>`), "Save current as new",
and for the currently loaded user preset (it has a bundle `path`) overwrite (`save_replace`) and delete; MOD refuses both for
a preset that is not loaded in that instance (returns `false`). Checked live with MVerb
(save_new / load / delete). Not done: the MOD view's own preset UI, presets in the picker, snapshots.

**Compared with the official UI** (read from `desktop.js` / `modgui.js`, 2026-12): the official plugin settings show factory and
user presets in two tabs, with Save, Save as, Rename, Delete (Save / Rename / Delete only for the loaded user preset) and
MIDI "assign". Ours has one list; missing: Rename (= `save_replace` with a new name), the factory / user split, assign (waits
for MIDI mapping). After Save as / Save the saved preset becomes the current one (fixed in ours).
File parameters: the official picker lists folders (`dir://` entries, back arrow) and the plugin's own default file
(`ranges.default`, preset icon), escapes backslashes in Windows paths, and offers Tone3000 browsing for NAM / cabsim / IR;
ours is one flat list with the folder shown under the name, search and upload (upload is not in the official widget).

**Units** (standard view): values are shown like MOD does (1200 Hz -> 1.20 kHz, 1500 ms -> 1.50 s, 0.25 s -> 250 ms, dB / % with one
decimal, MIDI notes by name `C#4 (61)`; `fmtUnit`), and the typed value accepts suffixes (`1.2k`, `1.5 s`, `250ms`, `C#4`;
`parseTyped`), always converted to the port's own unit before it is sent. Not done: MOD's own `units.render` templates
(e.g. `%.1f RPM`) are not parsed, the MOD view still uses MOD's own formatting.

Layout: compact slot header, sticky header (connection row, tabs Rack / MOD UI), **fixed footer** (CPU / xruns / RAM /
temp / BPM chips, three mode chips (open behaviour, "Knobs / Sliders", "Patchbay"), "Graph", "Log", "+ Add plugin"),
log in a side drawer, MOD UI tab (official UI in an iframe, scale from the window width, `?modzoom=`, `?modw=`).

**Open behaviour** (one footer chip, cycles, remembered, coloured by mode): **Auto-collapse** (default; opening a plugin
collapses the others; for performing live), **Keep open** (several plugins open; the expanded ids are remembered in
`localStorage`, they survive reloads and pedalboard loads), **Popups** (the plugin opens as a full-screen dialog between
the header and the footer, closed by the X or Escape; the most comfortable one while setting up the board).
The remembered expanded state is by instance id (a pedalboard name is not available: `/pedalboard/current` is a 404);
the view (standard / MOD skin) stays per plugin URI.

Slots **without any audio / MIDI / CV port** (only Notes among the 238 installed plugins) have no bypass button, are not
numbered and sit in their own "No signal ports" group below the chain; the rail does not squeeze them and the OUT
terminals stay above them.

**Transport dialog** (tap the BPM chip): play / stop, tempo (20-280) and beats per bar (1-16, the denominator is always 4)
with `transport-rolling|bpm|bpb`. MOD does not echo these back to any client, so the chip is updated locally.

Slot actions: long press / right click on a header opens a menu with icons (add before / add after in one row, replace,
delete, switch view).
Long press only works on the header (decided: not on the plugin body, for now).

Plugin view: standard view (panel parameters first, "all parameters" toggle) or the **MOD skin** (`modgui-embed.html`
in an iframe, kept alive while collapsed, loading ring, remembered height). The choice is remembered per plugin URI in
`localStorage`; default is the standard view.

**Graph drawer** (footer "Graph"): built from MOD's own `add_hw_port` / `connect` / `disconnect` events, not from the
router (so it shows what any MOD client sees). Layered layout in a snake, curved routes, colours by signal kind
(audio violet, MIDI blue, CV yellow), AUDIO / MIDI / CV terminals, stereo links as double lines with an arrow on each,
`Σ` (several sources into one input) and `⇉` (one signal split over several inputs), dashed taps (dead ends such as a
recorder), arrows in the middle of the lines. Nodes are the plugin **thumbnails** (`?gthumbs=0` brings back the name
blocks); a bypassed plugin is greyed with an orange dashed frame, a tap (dead end) has a grey dashed frame, both sized to
the picture. Lines use the same style as the rack rail (thin stereo pairs with their own shade, end dots, shared ends for
one port, plain arrows).

**Links rail** (footer "Patchbay", off by default, remembered): a column of lines to the right of the rack cards, from
the same MOD events as the graph. Stereo pairs are two tight lines of one shade (each pair has its own), every line has
its own end dot, inputs sit above the card's anchor and outputs below it, lines of the same port share one end (fork /
sum), lanes by interval colouring. Tried and rejected: rails on both sides of the list, a "patchbay" view with a row of
jacks per plugin and bezier cables (not readable), a translucent band for pairs.

- [x] **Router settings panel** (⚙ button next to the router chip; `docs/router-settings-panel.md`): routing mode, `filter_gui_controls`,
  hardware ports / join, the whitelist (search, categories, thumbnails, per-plugin ports and join switches, `+ Add` for plugins in MOD outside the
  whitelist), a Changes tab, Save / Discard, a "changed elsewhere" banner. Everything applies live. Verified live against mod-desktop (two browsers).
  Open: the MODEP build run, Firefox pass, a router address setting for a server on another host (security work).
- [x] Picker: plugins outside the router whitelist are greyed out (router WS `config_get`).
  Still open: a "hide / show all" toggle and showing the reason; and the router **removes** non-whitelisted plugins from
  MOD right after they are added (seen with Record Mini), so the list must stay in sync with the whitelist.
- [ ] **[P1] MIDI mapping of controls** (MIDI learn, as in the official web UI)
  - API (verified in `mod-ui` sources): `POST /effect/parameter/address//graph/<label>/<symbol>` with JSON
    `{uri, label, minimum, maximum, value, steps}`
    - `uri: "/midi-learn"` starts learning: the next incoming MIDI CC is bound to the control
    - `uri: "/midi-custom_Ch.<channel 1-16>_CC#<0-127>"` binds a fixed channel / CC without learning
    - `uri: "/midi-unlearn"` removes the mapping
  - WS event `midi_map /graph/<label> <symbol> <channel> <cc> <min> <max>` reports a mapping (also replayed on connect);
    events with `channel < 0`, `cc < 0` or `min >= max` must be ignored
  - UI: on each control a small "MIDI" button (long list: learn / set CC manually / clear), badge `Ch1 CC74` on mapped
    controls, and a "waiting for MIDI…" state while learning. Toggle / trigger / enum need the right `steps`
    and `momentary` flags. The MIDI range (min / max) should be editable per mapping.
  - Open questions: mappings are stored in the pedalboard (so they depend on pedalboard save / load, see below),
    and the router must not fight them. Hardware actuators (USB-MIDI controllers) use the same
    endpoint, so this is the first step towards the physical controls goal (see "Reference hardware setup").
- [ ] [P2] Edit / Live switch: Edit = Popups (set up the board), Live = Auto-collapse + large bypass buttons, no knobs, no drag
  handles / delete (nothing to touch by accident); the single chips stay for fine tuning
- [ ] [P2] Picker: categories, favourites, brand filter
- [ ] [P2] Undo for delete / reorder
- [ ] [P3] Presets: Rename and a factory / user split; file picker: folder navigation and the plugin's default file (see "Compared
  with the official UI")
- [ ] [P2] **Split the web client into modules + esbuild bundle** (in progress). Sources in `web/src/` (`index.html`,
  `style.css`, `js/main.js` + modules), `npm run build` (esbuild, `build.mjs`) writes `web/public/` (`app.js`, `app.css`,
  `index.html` with a content hash in the URLs), which `serve.py` serves; `public/` is **committed** (the Pi has no Node).
  Targets safari12 / chrome70 / firefox78 / ios12: syntax and CSS are lowered, **missing APIs are not polyfilled**.
  `npm run build -- --dev` = readable + source maps, `npm run watch`, `npm test` (node:test on the pure modules), `npm run typecheck`, `npm run lint` (ESLint `no-undef`: the bundler does not catch a missing import, the browser does, at run time).
  Done: build setup, CSS and the script moved out of `index.html`, `units.js`, `mod-api.js` (REST, WS commands, `parseWs`;
  `createApi({ st, log, isDemo })`), `prefs.js`, `model.js` (`createState`, `newSlot`, `applyMeta`) `controls.js` (knob, slider, switch, trigger, list, patch
  parameters; `createControls({ st, effectParamSet, wsSend })`, plus the pure `valueMap`), `graph-model.js` (pure: node ids, `buildGraph`,
  snake `layoutGraph`, shared line ends `makeEnds`), `graph.js` (drawer), `rail.js`, `svg.js`, `picker.js` (plugin picker, file chooser) and `sheets.js` (slot menu, presets, transport), the pure parts with tests; the
  graph and rail SVG were compared with the pre-split build on the live board (identical). Next, one module per step with a browser check and a commit each:
  `rack.ts` (cards, render, drag, popup: done, `main.ts` 939 -> 560 lines; the rendered DOM and the WS traffic were compared with the pre-split build
  in 12 states, identical). Then, one commit each with the same DOM / WS comparison: `modgui.ts`, `params.ts` (meters, outputs, panel),
  `status.ts` (footer chips), `demo.ts`, `router-link.ts`, then `toolbar.ts` (log, graph overlay, view toggles), `slots.ts` (router order, signal ports),
  `events.ts` (WS event reducer), `connection.ts` (WebSocket link), `views.ts` (rack / MOD UI tabs): all done, `main.ts` 939 -> 86 lines, now only the wiring.
  DOM and WS traffic were compared with the previous build after each step (14 mocked states + the demo + a fake modgui iframe), identical.
  **TypeScript**: all modules are `.ts` (shared types in `types.ts`; `npm run typecheck` = `tsc`, clean; Node runs the `.ts` tests directly, esbuild strips the types;
  `erasableSyntaxOnly`, so no enums). Typing is loose (`strict` off); no explicit `any` is left in `src/js`.
  Remember to run `npm run build` before committing a change to `src/`.
  **Handoff (for the agent doing the `rack.ts` step on another machine)**: branch `fix/plugin-log-format`, everything is pushed, working tree was clean.
  Setup: `cd web && npm install`; checks: `npm run typecheck && npm run lint && npm test && npm run build` (all clean, 29 tests). `public/` is committed:
  rebuild before committing. Dev server: `cd web && uv run serve.py --port 8080` (proxy to the MOD host on :18181; the live board is the user's, restore anything you change).
  (Done in the step after this note: `src/js/rack.ts`.) `rack.ts` = cards (`cards` map, `makeCard`/render, header long-press menu, grip drag-reorder, popup) out of `src/js/main.ts` (~900 lines; the
  wiring pattern is `createX({ st, ... })` like `picker.ts` / `sheets.ts`). Keep the DOM/CSS unchanged: compare the rendered rack before/after
  (collapsed, expanded, Rack style, bypass, drag, popup). (All of the planned steps are done, see above.)
  Constraints: never touch `main`; commit/push only when the user asks, without a `Co-Authored-By` trailer; UI text in English.
- [x] [P3] Router in TypeScript (done: `web/src/core/engine.ts`, Node service `web/src/node/`, client mode in the browser; the Python service was removed, see `docs/client-router-design.md`). The notes below are the original plan.
  Why it is plausible: the router only sends REST / WS commands to MOD, the routing core already exists as `web/src/js/routing.ts` (`planChain`,
  `planSync`, layout, normalize) with golden vectors from the Python reference, and the client is already strict-ish TS that Node runs directly.
  To port: `service.py` (WS server on :9000, config, observers), `mod_client.py` (REST + WS), `reconnect_seamless` glue, config / whitelist loading.
  Open questions: ARM builds of the runtime on the Pi image (Node, Bun fine; Deno has fewer), the install story (uv + systemd today), and keeping
  the Python router as the reference until the TS one passes every golden vector and a live-MOD run; then generate the vectors from TS.
  Plan and decisions: `docs/client-router-design.md` (core / ports / adapters, modes, config in one host file behind `/_rack/config`, Node 24+, `smol-toml`).
  Order decided by the owner: the **whole port first, then Jacks**; Python is removed only after the Node router has live parity.
  Done (P1): `web/src/core/` (DOM-free, enforced by eslint): `routing`, `graph-model`, `model`, `types`, `config` (+ golden vectors from the Python schema),
  `graph` (event reducer with effects), `config-source` (`ConfigSource` + the router-on-:9000 implementation).
  P2 started: `protocol` (WS event parser aligned with `WsProtocol.parse`, command and REST builders; 121 golden vectors from the real Python client,
  plus 33 real messages recorded from a live MOD parsed identically by both; not modelled on purpose: `truebypass`, `size`, `pb_size`).
  `transport` (REST with a timeout, WebSocket with backoff reconnect; `interpretResponse`, ws URL and file-server URL checked against Python) and `mod-client`
  (the calls the Python router uses + typed events; run against a live MOD by `web/tests/live/mod-client.ts`). `engine` (`web/src/core/engine.ts`): a line-by-line port of PluginSlot/HardwareSlot/Plugin.load_supported/Orchestrator/Rack; 21 replay scenarios recorded from the real Python Rack (`tests/gen_engine_golden.py`, mock MOD + manual timers) must give identical commands (with times), state and order emissions. Python quirks kept on purpose: a second `add` of a known label appends the slot again; `resetConnections` alone does not trigger a reconnect (the cache stays empty until the order changes). The engine also ports the `Plugin` cache (controls via `core/controls.ts`, bypass, `param_set` / `bypass` calls) and is replayed over the real `createModClient` (StateSnapshot replay, pong, WS command text) against the real Python `WsClient`; 25 scenarios. Audit: `docs/python-parity-audit.md` (what is ported, intentional differences, what is still missing). The UI's own graph model stays (it shows plugins the whitelist rejects and needs no config; see §5 of the audit). P3 (client mode, `/_rack/info`, `--no-router`, footer chip) is done, see `docs/client-router-design.md` §10. Was next: P4 Node adapter (service.py, Config.load, version detection, config_gen).
  Requirement: the web client must also work with no server-side router (the client gets its own router). Slots, ports, links and the hardware
  ports already come from MOD events; what is missing is the router config (whitelist, `routing_mode`, `join_*`, `disable_ports`), which today
  only `config_get` on :9000 provides (the client uses just the whitelist URIs). Needs a client-side config store with the same TOML schema as the
  Python router, and an explicit client mode chosen at start: `server` (router answered `config_get`: the client shows and edits its config,
  never links by itself), `client` (no router: the client applies `planChain` itself), `off` (patchbay, manual cables). Never two routers at once;
  no silent switching while running. Code that needs the config (Back view, Auto) should read it through one "config source" abstraction.
  Live-MOD recipe (no GUI, no sound card): unpack the `mod-desktop-<ver>-linux-x86_64.tar.xz` release, then with `JACK_DRIVER_DIR=<dir>/jack`,
  `JACK_DEFAULT_SERVER=mod-desktop`, `MOD_DEVICE_HOST_PORT=18182`, `LV2_PATH=<dir>/plugins`, `MOD_DATA_DIR=<dir>/data`, `LD_LIBRARY_PATH=<dir>:<dir>/lib`:
  `./jackd -n mod-desktop -r -p256 -C jack/jack-session.conf -ddummy -r48000 &` (loads mod-host), then `./mod-ui &` (web UI on :18181). Needs libqt5 only for the GUI launcher.
- [ ] [P3] After Jacks (Back view) exists, decide whether the Graph overlay is still needed (the user expects Jacks may make it redundant).
- [x] [P2] Jacks view: plan in `docs/jacks-plan.md`, J0 model, J1 shell, J2 plates, J3 cables, J4 checks (Chromium + Firefox, 360-430 px, routing modes live), J5 editing (off / patchbay only) are done. Left: J6 review (the entry above)
- [ ] [P3] Patchbay view: jacks (outputs on top, inputs below) joined by hanging cables (rope physics, plugs, LEDs). Draft: `web/experiments/patchbay.html`
  (standalone, not wired to the app; the user liked the look). Idea: an alternative to the graph for editing links.
- [ ] [P2] **MODEP differences** (read from `BlokasLabs/modep-debs` and its mod-ui fork 1.13, Jan 2025; not yet checked against a running MODEP):
  - plugins can be downloaded from Patchstorage inside the UI (`PATCHSTORAGE_*` settings, `Patchstorage-Item` / `Patchstorage-Item-Version` headers, `/package/uninstall`, `/sdk/install`); a freshly installed plugin is outside the router whitelist, so the router removes it:
    one-tap "add to whitelist" for such a plugin (part of the router settings panel) and a hint in the picker
  - banks (`/banks/`, `/banks/save/`) are not supported by mod-rack: decide whether the rack should show / switch banks
  - MODEP serves MOD-UI on port 80 (not 18181) and its units are `modep-*.service`; `/effect/*`, WS events, router and Jacks were checked against the real MODEP packages built for x86_64 (see the installer entry); a real Patchbox OS / Pi is still to do
- [ ] [P2] Pedalboard save / load and snapshots
- [x] Meters: generic output-port meters (tuner included); open: input / output level in the footer, pin a tuner
- [ ] [P2] Show router state: mode (manager / observer), per-slot "ignored by router" badge
- [x] Transport dialog (play / stop, BPM, beats per bar); open: sync mode, Ableton Link, `tapTempo` ports, tap button
- [ ] [P2] Slot order vs. signal order: the rack order often differs from the real signal path (the rail then jumps around);
  decide whether the router should keep them equal
- [ ] [P3] Rail: verify CV links, many branches and the phone / Firefox rendering; click a line to highlight its plugins
- [ ] [P3] Long press on the plugin body (standard view: empty areas; MOD skin: the embed forwards the gesture), not on controls
- [ ] [P3] Graph: verify CV links, MIDI plugin chains, `tripple_track` / `patchbay` modes; edit links in patchbay mode only
- [ ] [P3] Graph: click a link to see its ports; show router vs MOD differences
- [ ] [P3] PWA manifest, wake lock, landscape layout

## Router (`web/src/core`, `web/src/node`)

- [x] WS config commands: `config_get`, `config_set`, `plugin_allow`, `plugin_deny`, `plugin_set`, `config_save`
  (not yet exercised against a running router)
- [x] **[P1] Test the config commands**: ported to the TS config hub / service (`web/tests/node-config-service.test.js`, `config.test.js`, goldens from the Python reference)
- [x] [P1] Apply hardware config live: done (`engine.refreshConfig`, called by `config-service` and `applyConfig`: the hardware slots are rebuilt from every announced port, joins and per-plugin ports / join are taken over by the plugins already in the rack, then the graph is re-routed; `web/tests/live-config.test.js`). `restart_required` is still sent for protocol compatibility
- [ ] [P2] Whitelist from MOD catalog: scan installed plugins and generate / extend `config_modep.toml`
  (category strings vs lists: `config_modep.toml` uses strings, the schema requires lists)
- [x] [P2] Extract a pure `plan(snapshot)` from `reconnect_seamless` (done: `planChain` / `planSync` in `web/src/core/routing.ts`; the Python original is gone).
  Done so far: golden vectors from the real Python (`tests/gen_routing_golden.py` -> `tests/golden/routing.json`, checked by
  `tests/test_routing_golden.py`: order, normalize, move_slot, insertion coords, connection pairs, every routing mode), the TypeScript
  port `web/src/js/routing.ts` (`web/tests/routing.test.js` replays all vectors; `tests/routing_diff.py` replays random ones) and the
  web client now uses its `sortSlots` (the old y/x/label sort disagreed with Python when rows differ by < 200 in y).
  `reconnect_seamless` now goes through `RoutingManager.plan_chain` / `plan_sync` (the same diff as `planChain` / `planSync` in TS, both with
  golden vectors); the README routing section was rewritten to match the code, and the `mv` message without `from_idx` / `to_idx` no longer
  closes the service handler. Checked against a live MOD (mod-desktop 0.14.4, dummy jack): the Python router (`hard_bypass`) linked
  capture -> Gain -> KnightFuzz -> Compressor -> playback, and TS `planChain` on the same plugins' real ports gave exactly those links (empty diff);
  after removing the middle plugin the router re-linked Gain -> Compressor and the web client's Chain graph followed. Also live, five plugins in two rows (mono and stereo): `hard_bypass`, `tripple_track` and `linear` each gave exactly the links `routing.ts` wants (10 of 10,
  also after bypassing a plugin), `patchbay` gave none; in patchbay a manual REST connect / disconnect is echoed as `connect` / `disconnect` events
  (what an editable Back view needs). Scripts: `web/tests/live/`. A second set with a chain-breaking Tuner (no audio out), a MIDI-only plugin and `join_inputs = true` on a Gain 2x2 (13 links) also matched in all
  modes, but the three modes still gave identical links there; where they differ depends on the whitelist config (`join_*`, `disable_ports`, plugins
  lacking a port kind), so that needs a live set built from the real `config_modep.toml`. Not covered live: CV chains, `disable_ports`.
  Quirk kept on purpose: `RoutingMode.LINEAR` is routed like `tripple_track` (`_calculate_linear_connections` is unused).
- [ ] [P2] Report "plugin ignored (not in whitelist)" to clients instead of dropping it silently
- [ ] [P2] Consistent recorder taps: `Record-Stereo/Quad Mini` have `disable_ports` for the outputs (a tap, the signal
  does not pass through), `Record-Mono Mini` does not (it sits inline). Pick one rule in the catalog
- [ ] [P2] `filter_gui_controls` could use `gui.ports` (the ports on the MOD panel) with a fallback for plugins that have
  none; the commented-out version in `controls.py` "was not working properly"
- [ ] [P2] Whitelist maintenance: ~100 server plugins are still outside (generators, 27 CV plugins, 13 MIDI with more than one
  in / out; CV terminals / yellow links in the graph were never seen live because of that). MIDI chains were checked on the graph for `MIDI CC Map`; other MIDI plugins and stereo / multi-output ones
  may need `disable_ports` / `join_*`
- [ ] [P2] Only one manager at a time: detect a second manager and fall back to observer
- [ ] [P3] Replace plugin keeping its position (also in `todo.md`)
- [ ] [P3] Output parameters (also in `todo.md`)
- [x] [P3] Formatting debt (`ruff`): obsolete, the Python code was removed

## MOD web UI parity matrix

Source: routes and WS commands of `mod-ui` (`webserver.py`, desktop 0.14.4).
Status: **done** / **partial** / **todo** / **n/a** (replaced by rack view, intentionally absent).

| Area | MOD endpoint / command | Status | Rack-view note |
|---|---|---|---|
| Plugin list, search, thumbnails | `/effect/list`, `/effect/get`, `/effect/image/*` | done | add categories, favourites, brand filter |
| Add / remove plugin | `/effect/add`, `/effect/remove` | done | router assigns label and position |
| Control values, bypass | WS `param_set` | done | all port kinds (toggle / trigger / enum / int / log) |
| Output ports (meters) | WS `output_set` | done | generic meters; open: level meters in the footer, CV meter |
| File and patch parameters | `patch_get/set`, `/files/list`, `/files/upload` | partial | files: no delete / rename, no `audiotrack` previews; plain patch parameters (text / numbers / switches, e.g. Notes) done |
| Plugin presets | `/effect/preset/*` | todo | P1 |
| Parameter addressing: MIDI learn / CC | `/effect/parameter/address`, WS `midi_map` | todo | P1, see "MIDI mapping" above |
| Parameter addressing: hardware actuators | same endpoint, actuator URIs | todo | needed for the physical controls goal |
| CV addressing | `/pedalboard/cv_addressing_plugin_port/*` | todo | P3 |
| Manual connect / disconnect | `/effect/connect`, `/effect/disconnect` | n/a | router owns routing; patchbay mode for manual use |
| Plugin position on canvas | WS `plugin_pos` | n/a | used internally for slot order |
| Pedalboard list / load / save / remove | `/pedalboard/list|load_*|save|remove|info` | todo | P1; load must trigger router re-sync |
| Pedalboard save as, duplicate, factory copy | `/pedalboard/save`, `/pedalboard/factorycopy/` | todo | |
| Pedalboard pack / share | `/pedalboard/pack_bundle`, `/pedalboard/load_bundle` | todo | P3 |
| Pedalboard thumbnails | `/pedalboard/image/*` | todo | graph screenshot is meaningless in rack view: render our own slot strip |
| Snapshots | `/snapshot/*` | todo | P1 for live use |
| Banks | `/banks`, `/banks/save` | todo | |
| Transport (play, BPM, bpb, sync) | WS `transport`, `transport-rolling|bpm|bpb`, `/pedalboard/transport/set_sync_mode`, `set_internal_transport_source` | partial | dialog on the BPM chip (play / stop, BPM, beats per bar); open: sync mode, Link, tap |
| Ableton Link, MIDI clock slave | WS `link_enable`, `midi_clock_slave_enable` | todo | |
| System stats (CPU, xruns, RAM, temp) | WS `stats`, `sys_stats`, `/reset_xruns/` | done | |
| Buffer size | `/set_buffersize/(128\|256)` | todo | plus sample rate, audio card |
| True bypass | `/truebypass/(Left\|Right)/(true\|false)` | todo | device only |
| CPU frequency governor | `/switch_cpu_freq/` | todo | device only |
| MIDI devices | `/jack/get_midi_devices`, `/jack/set_midi_devices` | todo | |
| Tuner / input monitoring | special tuner plugin, `/hello` | todo | |
| Recording / playback | `/recording/*` | todo | P3 |
| Plugin store / install / update | `/effect/install`, `/package/uninstall`, `/sdk/*`, `/update/*`, `/controlchain/*` | todo | needs cloud account (`/auth/*`, `/tokens/*`); P3 |
| Plugin licenses | `/effect/licenses/*` | todo | P3 |
| Favourites | `/favorites/add|remove` | todo | |
| Settings / prefs | `/system/prefs`, `/config/set` | todo | |
| Reset / reboot / restore / cleanup | `/reset`, WS `reboot`, `restore`, `/system/cleanup` | todo | destructive: confirm dialogs |
| Plugin custom GUIs (modgui) | `/effect/file`, `/resources` | done | `modgui-embed.html` renders the official skin per slot; needs the official `main.css` base; open: file params inside the skin, many open skins (performance) |
| Connection graph (read-only) | WS `add_hw_port`, `connect`, `disconnect` | done | graph drawer, no editing; editing stays in patchbay / MOD UI |
| Shell / SDK pages | `/allguis`, `/sdk`, `/settings` | n/a | |

Router-only additions (not in the official UI): slot reorder, whitelist, routing mode, router status.

## Devices and distribution

- [x] [P2] Installer: `scripts/install.sh` (Node.js, `/opt/mod-rack`, config from the MOD plugins, `mod-rack` command, systemd unit); tested with a fake MOD and a stub systemctl, then in Docker (Debian 12 = Raspberry Pi OS base, real systemd 252, privileged, host network) against a live MOD 0.14.4: install, auto-restart after `kill -9`, stop, re-run (update keeps the config), `--uninstall`. Read against `BlokasLabs/modep-debs` (the real MODEP packaging): MOD-UI is `modep-mod-ui.service` on port **80**, so the installer now detects the server (:80, then :18181) and orders after `modep-mod-ui.service`; checked in Docker with MOD-UI on :80. The 7 MODEP packages (`modep-debs`, submodules mod-host / mod-ui / midi-merger / hylia / browsepy) also build for x86_64 in Debian 12 and their real units install (`modep-mod-ui.service` is ordered before `mod-rack.service`); the Blokas mod-ui fork (needs its own `tornado4`, shimmed with 4.5.3 + `collections.abc` patches; start order jack, mod-host, then mod-ui) then answered on :80 and **the whole stack ran against it**: installer (port detected, config from its 13 plugins), router linked capture -> MVerb -> Auto-wah -> playback and the Jacks view drew 4 plates / 12 jacks / 7 cables; `/effect/add` there returns the full plugin JSON (harmless, the UI follows events). Plugins must exist before mod-host starts (it reads the LV2 list at start). The installer no longer hangs on such a MOD-UI (`timeout 120` around the config generation, falls back to the example config). Not yet on a real Patchbox OS / Pi (arm64 Node download, the real MODEP units, the Blokas apt repo)
- [x] [P2] Split a PyPI package: obsolete (no Python; the Node app is one package)
- [ ] [P2] Protocol documentation (router WS protocol, MOD WS events used)
- [ ] [P2] **Reference hardware setup** (replaces the earlier MCU-client / encoder-layer plans): a Raspberry Pi Zero 2 W or
  better running MODEP + the router, a USB hub, and a **USB-MIDI controller** (bought, or built on RP2040 / ESP32-S3 as a
  class-compliant USB-MIDI device: CircuitPython `usb_midi` / TinyUSB, e.g. the YD-2040 board with 4 buttons, CC 20-23 or
  notes). The controller is plugged in by USB, not the network; its buttons / knobs are bound to controls by MIDI learn
  (see "MIDI mapping of controls"), so MOD itself handles them and no custom client protocol or event layer is needed.
  Needs: MIDI mapping in the UI (P1), MIDI devices (`/jack/get_midi_devices`, `/jack/set_midi_devices`, see matrix),
  a documented setup (hub power, which USB-MIDI devices to enable).
- [x] [P2] Thin-client API cut from the router WS (`:9000`): `order`, `thumb`, `list`, `param`, `bypass`, `mv` are gone together with the MicroPython client
  (`micropython/`, `tests/test_service_mv.py`). The WS keeps only the configuration (`config_get` / `config_set` / `plugin_*` / `config_save`); the client reads MOD directly
  (order from the events, parameters / bypass / thumbnails / plugin list from MOD) and reorders by writing positions.
- [ ] [P3] Mobile: Flutter shell (WebView / PWA) around the client first; a native engine on Android (Oboe + lilv,
  plugins rebuilt with the NDK, no JACK) is a separate large project (`mod-host` is tied to JACK)
- [ ] [P3] Flutter / web client on the MOD protocol, able to act as router
- [ ] [P3] Router core in Rust (PyO3 / flutter_rust_bridge / wasm): **deliberately postponed** until the web client and `plan()` tests exist

## Security

- [ ] [P2] The Node service listens on `0.0.0.0` without auth (`web/src/node/app.ts`, `--host`): bind to localhost by default, add a token for LAN use
- [ ] [P2] `/_rack/ws` and `PUT /_rack/config` are unauthenticated and accept any origin: same treatment, they expose config writes

## Notes

- **Decision:** the Qt (PySide6) window, its `examples` and the `gui` subcommand were removed: it only duplicated a small part of
  the web client. `mod-rack` now has `config` and `headless`; the client is `web/`. Never rebuild a second UI.

- UX reference for the Rack tab: Guitarix (a vertical effect chain with expandable modules, rotary knobs, always-visible
  tuner and input / output meters, preset browser as the primary way to work). Ideas to borrow: tuner and level meters
  pinned in the header, quick preset / snapshot switching, Live mode with large bypass buttons.

- Browser quirks seen (not bugs of ours): Firefox applies a plugin's stylesheet after the GUI is rendered, so knobs of
  modgui skins stayed disabled until the embed nudged them (`resize`) and waits for all stylesheets; the Firefox warning
  "template was forced before the page loaded" comes from DevTools (`stylesheets-manager.js`), and the passive
  `touchmove` warning from the official UI (`desktop.js`, `body` listener).
- Performance: JACK at 128 frames gave ~30 xruns/s on this machine (HDA Intel, RT priority 10, PipeWire running);
  mod-desktop is set to a 256 buffer (`AudioBufferSize` in `~/.config/MOD Audio/MOD Desktop.conf`).
- `refactor/ports` diverged from `main` (16–17 conflicting files) and is intentionally left alone; typed ports from `main` are kept.
- Local MOD (`mod-desktop 0.14.4`) corresponds to upstream `mod-ui` tag `v1.14.0.3373`.
- `src/mod_rack/_version.py` is generated by hatch-vcs and is git-ignored (no code imports it).

- [x] [P1] Python removed (client, service, serve.py, pyproject / uv.lock, Python tests); goldens frozen in `web/tests/golden/`; last commit with the Python code: `a567d07`

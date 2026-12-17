# Jacks view (Front / Back): plan

Decisions (owner): **read-only first**; the toggle goes in the **top row next to Rack / MOD UI** (the footer stays as it is); **Graph and the Patchbay rail stay**, to be reviewed after Jacks has lived for a while.
Draft to port: `web/experiments/rack-jacks-prerender.html` (rack look, IN jacks above and OUT jacks below each faceplate, cables drawn over the plates).

## What it is

Rack view = faceplates tight together, the rail on the right shows who feeds whom. **Jacks view** = the same plates spread apart, collapsed, each with its IN row on top and OUT row
below, and a cable from every output jack to the input jack it feeds, drawn over the rack. Hardware is a plate too: "Audio in" (capture + MIDI in) first, "Audio out" last.
Same data as Rack and Graph (MOD events), a different picture: the first view where you can read *which port* goes to *which port* (stereo pairs, joins, CV, MIDI).

## Data (what already exists)

- `st.slots` (ports with kinds, names, symbols), `st.hw` (hardware ports), the connection set from `connect` / `disconnect` events (`graph-model.ts`: `buildGraph`, `linkPorts`, `makeEnds` work at node level; Jacks needs the port level).
- Router config (`ConfigSource`) for ports the whitelist disables (`disable_ports`): shown dimmed, not hidden (`docs/python-parity-audit.md`: the UI keeps hardware ports the config disables for this view).

## Steps

**J0. Model (done: `core/jacks-model.ts`, `buildJacks(st, labels, {disabled})`; test `jacks-model.test.js` on `web/tests/fixtures/jacks-live.json`, a chain recorded from a live MOD by `web/tests/live/jacks-fixture.ts`: mono, 1 to 3, stereo, MIDI, CV, a mix into one input; ghost jacks for ports missing from the metadata, dangling connections reported, `mixed` cables, cable groups for stereo pairs)** (`core/jacks-model.ts`, DOM-free, unit tests): from the state build `plates[] = {id, label, hw, ins[], outs[]}` (ports grouped by kind: audio, MIDI, CV; each port `{path, name, short, kind, disabled}`) and `cables[] = {from: port path, to: port path, kind}`. Order of plates = the router's slot order (`orderedLabels`), hardware first / last. Tests: fixtures from a live MOD event dump (a mixed chain: stereo, mono, join, MIDI, CV) and the demo slots.

**J1. Shell (done).** `body.jacks` class, a toggle in the header (`#tabs` row), remembered in prefs, available in the Rack view only (MOD UI view unaffected). Jacks forces the rack look and collapsed plates (as in the prerender); built as `st.jacks` + `body.jacks`, the header button `#jacksbtn` (hidden in the MOD UI view), the rack look forced through `body.rackstyle` without touching the Cards / Rack choice, `rack.ts` keeps every plate collapsed and ignores head clicks, `rail.ts` hides the rail; checked live in headless Chromium (toggle, reload, back to the open plate, MOD UI view); the open modes (auto-collapse / keep open / popups) apply again when you switch back to Rack.

**J2. Plates (done: `js/jacks.ts`, hardware plates `.jplate` inside `#chain`, jack rows inside the cards; jack labels: the port's own short name when it is <= 3 characters, else its number when there are several ports of that kind and side, else the kind tag (MIDI `M`, CV `CV`, a lone audio port none); a used jack takes its cable's colour (audio: per source output, MIDI blue, CV yellow); switched-off ports from the router config are dimmed, ports missing from the metadata are dashed; checked live on the recorded 7-plugin chain at 420 px).** `js/jacks.ts` (`createJacks({ st, $, getCards, orderedLabels })`): jack rows inside each card (IN above the head, OUT below), the hardware plates, kind colours and port names (short: `L`, `R`, `1`..`n`, tap shows the full name). Reuse the cards from `rack.ts`, do not make a second list.

**J3. Cables (done: one SVG `#jcab` in `#chainwrap`, drawn at the end of `jacks.ts` `sync()`; the prerender's path routing with the jack-avoidance probe and gutter lanes; cable set = the 11 recorded edges, checked live at 420 px; tap = select, tap again = clear; hidden in a popup). Original plan:** One SVG over the chain: adjacent plates = a bezier; farther ones go around through a gutter lane (the prerender's `pathFor` with the jack-avoidance probe); colour = kind (audio per source port, MIDI blue, CV yellow); a stereo pair = two tight cables. Redraw on events, on collapse / resize (`ResizeObserver`, as the rail does), hidden while a popup is open. Tap a cable = highlight it and dim the rest, tap again to clear.

**J4. Polish and checks (done: a test that the cables equal the Graph edges per plate pair and kind on the recorded chain; checked live at 360 and 430 px — no horizontal overflow, a 4-input plugin wraps its jack row, 11 cables; demo mode / plates without ports checked live (no errors, no jack rows); fan-out, mix and a feedback link covered by a synthetic patchbay-style test; Firefox 155 checked live (same 11 cables, tap highlight works); the demo now seeds virtual capture/playback ports and a capture -> tuner -> playback wiring so Jacks shows jacks and cables without a MOD; hard_bypass, linear and tripple_track run live with the router on (3 plugins: 10 MOD edges = 10 cables in each mode, no page errors); patchbay has no router wiring, its user-made edges are the `off` case already covered; also checked against the real MODEP packages built for x86_64: capture -> MVerb -> Auto-wah -> playback gave 4 plates / 12 jacks / 7 cables). Original plan:** Many-port plugins (mixers: wrap the row), plates without signal ports (no jack rows), demo mode, phone widths 360 to 430 px, Firefox. Checked live: mod-desktop + headless Chromium screenshots of the same chains in `hard_bypass`, `tripple_track`, `patchbay`, compared with Rack / Graph for the same state (the cables must be the same set as the Graph's edges, per port).

**J5. Editing (done: `jacks.ts` — tap an output (it lights, valid same-kind inputs get a green ring), tap an input = `/effect/connect`; tap a cable = select, its x = `/effect/disconnect`; allowed only when `st.routerMode === "off"` or the config says patchbay, otherwise a "Read-only: the router owns the cables" toast; the view follows MOD's echo events; Esc / tap elsewhere clears; checked live: 11 -> 12 -> 11 cables, read-only toast in the router modes; also with the router running and routing_mode = patchbay: 7 -> 8 -> 7 cables, the router did not interfere). Original plan:** Tap an output (valid inputs of the same kind light up), then an input: REST `/effect/connect//graph/a,/graph/b`; tap a cable: delete. Only when nobody else links (mode `off`, or `routing_mode = patchbay`); in `server` / `client` router modes the cables belong to the router: show "Read-only: the router owns the cables" (the prerender's toast). MOD's echo events were checked live (`web/tests/live/patchbay-edit.ts`), so the view updates from the events, not from its own guess.

**J6. Review.** Does Jacks make the Graph overlay redundant? Decide with the owner after a trial period; the rail stays as the Rack-view look.

## Risks / open points

- Layout of plates with many ports on a phone; the cables of far plates must stay readable (lanes) and not cover the jacks.
- Redrawing cost while MOD sends bursts of events (batch with `requestAnimationFrame`, like the rail).
- Hardware plates need the hardware port list before the first plugin appears (MOD sends `add_hw_port` first; empty until then).
- Rack look is CSS only today ("Cards / Rack" chip): Jacks assumes it. If the user is in "Cards", Jacks switches the look on and restores it on exit.

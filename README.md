# mod-rack

A router and a mobile web UI for MODEP / MOD-UI (an LV2 plugin host, e.g. on a Raspberry Pi). Written in TypeScript; runs in the browser and on Node.js
(>= 22.18; Bun / Deno should work).

## Features

- Mobile web UI: the rack as cards (knobs / sliders, MOD GUI skins), plugin picker, links rail and graph, snapshots of the MOD state
- Jacks view (top row `Jacks` button): the rack as faceplates with IN / OUT jacks and the cables between them, hardware plates first and last; read-only when a router links the plugins, editable otherwise (see below)
- Router (`web/src/core/engine.ts`): reactive, MOD is the source of truth; automatic audio, MIDI and CV routing with smart channel pairing
- Routing modes: `linear`, `hard_bypass`, `tripple_track`, `patchbay`; plugin whitelist with per-plugin port overrides
- The router runs where you choose: on the host as a service (`server` mode) or in the browser (`client` mode), never both
- Node service: static web app, same-origin proxy to MOD, router configuration endpoint (`/_rack/config`), headless router

## Architecture

The rack uses a **reactive architecture** where the server is the source of truth:

```
Client wants to add plugin:
  rack.requestAddPlugin(uri) → REST request
    ├─ OK: do nothing, wait for WS feedback
    └─ ERROR: signal error to UI
  ...
  WS: "add /graph/label ..." → PluginSlot created, connected

Client wants to remove plugin:
  rack.requestRemovePlugin(label) → REST request
    ├─ OK: do nothing, wait for WS feedback
    └─ ERROR: signal error to UI
  ...
  WS: "remove /graph/label" → PluginSlot removed
```

This enables synchronization with the MOD-UI browser interface, multi-client use and external changes reflected automatically.

Layout of `web/`:

| path | what |
|---|---|
| `src/core/` | DOM-free core: MOD client (`mod-client`, `transport`, `protocol`), router (`engine`, `routing`, `graph-model`), config (`config`, `pydantic`, `pyjson`), client modes (`mode`, `config-source`) |
| `src/node/` | Node adapter: CLI (`cli`, `argparse`, `config-gen`), web server (`app`, `ws-proxy`), config service (`config-hub`, `config-service`), `logger`, `transport` |
| `src/js/` | the browser UI |
| `public/` | the built UI (committed; `npm run build`) |
| `tests/` | unit tests; `tests/golden/` = frozen vectors written by the original Python implementation (see its README); `tests/live/` = checks against a running MOD |

The router started as a Python package (`mod_rack`); it was ported line by line and the Python code was then removed. The comments that say
"mirrors src/mod_rack/x.py" refer to commit `a567d07`, the last one that has it. Notes: `docs/client-router-design.md`, `docs/python-parity-audit.md`.

## Installation

On the MODEP / MOD-UI host (Patchbox OS with the MODEP module, or any host with MOD-UI), from a checkout of this repository. MODEP serves MOD-UI on port 80 and mod-desktop on 18181: the installer takes the first one that answers unless you pass `--server`:

```bash
sudo scripts/install.sh
```

It uses Node.js >= 22.18 (downloads the official build into `/opt/mod-rack/node` when the system has none), installs the program into
`/opt/mod-rack`, writes `/etc/mod-rack/config.toml` from the plugins of the MOD server (kept on re-runs), adds the `mod-rack` command and the
`mod-rack.service` systemd unit (router, config WebSocket on :9000, web app on :8080). Options: `--server`, `--web-port`, `--rack-ws-port`,
`--routing-mode`, `--user`, `--prefix`, `--config`, `--no-systemd`; `sudo scripts/install.sh --uninstall` removes it (the config stays).
The unit starts after `modep-mod-ui.service` (or `mod-ui.service`) and restarts itself on failure; if the MOD server does not answer while the config is made, the example config is used (run `mod-rack config` later). Checked in Docker (Debian 12, real systemd) against mod-desktop and against the MODEP packages built from `BlokasLabs/modep-debs` for x86_64; a real Patchbox OS / Raspberry Pi (arm64 / armv7l Node build) is still to be tried. MODEP differences to keep in mind (Patchstorage downloads, banks): `BACKLOG.md`.

Without the installer:

```bash
cd web && npm ci
node src/node/main.ts config -s http://127.0.0.1:18181 -o config.toml        # a config from the plugins MOD has
node src/node/main.ts headless -c config.toml --web-port                      # router + web app on :8080
```

### Command line

```
mod-rack headless [--server URL] [--config PATH] [--rack-ws-port [N]] [--web-port [N]] [--no-router] [--slave] [--verbose]
mod-rack config   [-s URL] [-o PATH] [--routing-mode MODE] [--no-fix] [--allow-all]
```

`--rack-ws-port` (default 9000) serves the router configuration over a WebSocket; `--web-port` (default 8080) serves the web app; `--no-router` serves the
web app and the config only, so that a browser links the plugins itself (`client` mode); `--slave` only watches. Run `mod-rack headless -h` for the rest.

### Router mode in the web UI

The footer chip `Router: server | client | off` shows who links the plugins. It is decided once at start: `server` when a router runs on the host,
`client` when the host serves a config but runs no router (this browser runs the engine), `off` when you chose it or there is no config. Click the chip to
choose auto / client / off; it applies after a reload. With `routing_mode = "patchbay"` the chip reads `Router: server · patchbay`: the router still runs (it enforces the plugin whitelist) but leaves the cables to you, so the Jacks view is editable. `Router: off` means no router at all: nothing is removed or linked.

The ⚙ button beside the chip opens the **router settings panel** (shown whenever the host has a config, also with `Router: off`): routing mode, hardware ports and join, and the plugin whitelist (add a plugin that is in MOD but outside the whitelist, switch ports off, join inputs / outputs per plugin). Edits are a draft: the Changes tab shows the difference, Save sends it to the host, which applies it to the running router at once and writes the config file (when it is not writable the changes apply to the running router only). Every open browser gets the new config.

### Jacks view

The `Jacks` button next to `Rack` / `MOD UI` turns the rack into faceplates: every plugin has its IN jacks above the head and OUT jacks below, with
`Audio in` / `Audio out` hardware plates at the ends. Cables are drawn between jacks (audio per source output, MIDI blue, CV yellow; a stereo pair is two
cables); tap a cable to highlight it. Ports the router config switches off are dimmed.

Editing is allowed only when nobody else links: router mode `off`, or `routing_mode = "patchbay"`. Tap an output (valid inputs of the same kind get a green
ring), then an input to connect; tap a cable, then its `x` to disconnect. With a router linking the plugins (`server` / `client`, other routing modes) the
view is read-only ("Read-only: the router owns the cables"). The view follows MOD's own connect events. Plan and status: `docs/jacks-plan.md`.

### Avoiding xruns

On the development machine (HDA Intel PCH ALC887-VD, RT priority 10, PipeWire
running) JACK at a **128-frame** buffer produced ~30 xruns/s. Raising the
mod-desktop audio buffer to **256** removed them.

In `~/.config/MOD Audio/MOD Desktop.conf`:

```ini
[General]
AudioBufferSize=256
```

Restart mod-desktop after changing it. The cost is higher latency
(256 frames at 48 kHz is about 5.3 ms per period). The web client's footer
shows an **Xruns** chip; tap it to reset the counter and check whether a
change helped.

## Configuration

Create `config.toml`:

```toml
[server]
url = "http://127.0.0.1:18181/"

[hardware]
# Hardware ports are auto-detected from MOD-UI by default.
# Uncomment to override with specific ports:
# inputs = ["capture_1", "capture_2"]   # Hardware inputs (from audio interface)
# outputs = ["playback_1", "playback_2"] # Hardware outputs (to audio interface)

[rack]
routing_mode = "hard_bypass"

# Supported plugins (whitelist)
[[plugins]]
name = "DS1"
uri = "http://moddevices.com/plugins/mod-devel/DS1"
category = "distortion"

# Plugin with port override (use stereo plugin as mono)
[[plugins]]
name = "MVerb"
uri = "http://distrho.sf.net/plugins/MVerb"
category = "reverb"
inputs = ["lv2_audio_in_1"]     # Use only first input
outputs = ["lv2_audio_out_1"]   # Use only first output
```

### Port Override

Use `inputs` and `outputs` arrays to override which ports are used for routing.
This is useful for:
- Using stereo/quad plugins in mono chain
- Selecting specific channels from multi-channel plugins

### Slot Order

The chain order is not the order in the config: it comes from the plugins' positions in MOD (the same rule as `GridLayoutManager.sort_slots`).
Plugins are grouped into rows (a plugin joins the current row while its `y` is within 200 of the `y` of the row's first plugin), each row is
read left to right by `x`, ties by label. `Input -> [slot 0] -> [slot 1] -> ... -> Output` follows that order.

### Routing Modes

The `routing_mode` parameter controls how audio, MIDI and CV signals are routed through the chain (each kind is routed on its own):

- **`hard_bypass`** (default) — each source looks for the nearest following slot that has an input of the same kind and connects to it.
  If that slot has no output of that kind (a meter, a sink) the search goes on, so the signal also reaches the next slot; a slot that has an
  output of that kind, or the hardware output, ends the search. Plugins without matching ports are skipped.
- **`tripple_track`** — one chain per kind, each through the slots that have ports of that kind (an audio-only plugin is not in the MIDI chain).
- **`linear`** — currently routed exactly like `tripple_track` (the dedicated strict 1→2→3 function exists but is not used).
- **`patchbay`** — no automatic routing: the router leaves the connections alone and they are made by hand (the web client's links rail / graph).

### Port Pairing

Between two connected slots the ports of one kind are paired like this (`get_connection_pairs`):

- if `join_outputs` of the source or `join_inputs` of the destination is set: every output to every input (all-to-all);
- if the number of outputs and inputs has a different parity (odd vs even, e.g. mono -> stereo, stereo -> mono, 2 -> 3): all-to-all as well;
- otherwise the ports are grouped evenly: output `o` goes to input `int(o * n_in / n_out)` (more outputs than inputs), or input `i` is fed
  by output `int(i * n_out / n_in)` (more inputs than outputs).

| outputs -> inputs | connections |
| --- | --- |
| mono -> mono | `out0 -> in0` |
| mono -> stereo | `out0 -> in0, in1` (parity: all-to-all) |
| stereo -> mono | `out0, out1 -> in0` (parity: all-to-all) |
| stereo -> stereo | `out0 -> in0, out1 -> in1` |
| 4 -> 2 | `out0, out1 -> in0; out2, out3 -> in1` |
| 2 -> 4 | `out0 -> in0, in1; out1 -> in2, in3` |

The router then compares the wanted connections with the existing ones and only connects / disconnects the difference (`RoutingManager.plan_chain`,
pure and covered by golden tests shared with the web client: `web/tests/golden/routing.json`).

### Join Mode (All-to-All Routing)

For plugins that need all outputs connected to all inputs (e.g., mixers, splitters), use `join_inputs` or `join_outputs`:

```toml
[[plugins]]
name = "Triple chorus"
uri = "http://drobilla.net/plugins/fomp/triple_chorus"
category = "modulator"
join_outputs = true  # All outputs connect to all inputs of next plugin
```

- `join_outputs = true` on source plugin: all its outputs connect to all inputs of the next plugin
- `join_inputs = true` on destination plugin: all outputs from previous plugin connect to all its inputs

### Hardware Port Auto-Detection

By default, hardware ports are automatically detected from MOD-UI via WebSocket on startup.
The detected ports (e.g., `capture_1`, `capture_2`, `playback_1`, `playback_2`) are used for routing.

To override auto-detection, specify ports explicitly in config:

```toml
[hardware]
inputs = ["capture_1"]   # Override: use only first input
outputs = ["playback_1", "playback_2"]
```

### Hardware Join Mode

Similar join routing is available for hardware inputs/outputs:

```toml
[hardware]
join_inputs = true   # All hardware inputs connect to all inputs of first plugin
join_outputs = true  # All outputs of last plugin connect to all hardware outputs
```

This is useful for:
- Summing stereo input to mono plugin
- Duplicating mono output to stereo hardware outputs

## Usage (library)

```ts
import { createRack } from "./src/core/engine.ts";
import { createModClient } from "./src/core/mod-client.ts";
import { createNodeTransport } from "./src/node/transport.ts";   // in a browser: createTransport from core/transport.ts
import { loadConfig } from "./src/node/config-file.ts";

const client = createModClient({ transport: createNodeTransport({ baseUrl: "http://127.0.0.1:18181" }) });
const rack = createRack({ client, config: loadConfig("config.toml"), mode: "manager" });
await rack.run();                                              // init, then the WebSocket (MOD replays the graph)

const label = await rack.requestAddPlugin("http://moddevices.com/plugins/mod-devel/DS1");   // REST only, then wait for WS feedback
await rack.requestRemovePlugin(label);
await rack.paramSet(label, "gain", 0.5);
await rack.requestMoveSlot(0, 2);
await rack.clear();
rack.stop();
```

## Development

```bash
cd web
npm ci
npm run typecheck && npm run lint && npm test && npm run build
```

`public/` is committed: rebuild it before committing UI changes. Live checks against a running MOD are in `web/tests/live/` (recipe in `BACKLOG.md`).

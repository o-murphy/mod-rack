# mod-rack

Python client for MODEP/MOD-UI audio plugin host.

## Features

- REST API client for MOD-UI
- WebSocket client for real-time parameter feedback
- Reactive architecture (Server-as-Source-of-Truth)
- Automatic audio and MIDI routing with smart channel pairing
- Multiple routing modes (linear, hard_bypass, tripple_track, patchbay)
- Plugin whitelist with port override support

## Architecture

The rack uses a **reactive architecture** where the server is the source of truth:

```
Client wants to add plugin:
  orchestrator.request_add_plugin(uri) → REST request
    ├─ OK: do nothing, wait for WS feedback
    └─ ERROR: signal error to UI
  ...
  WS: "add /graph/label ..." → _on_graph_plugin_add() → PluginSlot created, connected

Client wants to remove plugin:
  orchestrator.request_remove_plugin(label) → REST request
    ├─ OK: do nothing, wait for WS feedback
    └─ ERROR: signal error to UI
  ...
  WS: "remove /graph/label" → _on_graph_plugin_remove() → PluginSlot removed
```

This enables:
- Synchronization with MOD-UI browser interface
- Multi-client support (future)
- External changes reflected automatically

## Installation

### Node.js service (router + web app)

On the MODEP / MOD-UI host, from a checkout of this repository:

```bash
sudo scripts/install.sh
```

It uses Node.js >= 22.18 (downloads the official build into `/opt/mod-rack/node` when the system has none), installs the program into
`/opt/mod-rack`, writes `/etc/mod-rack/config.toml` from the plugins of the MOD server (kept on re-runs), adds the `mod-rack` command and the
`mod-rack.service` systemd unit (router, config WebSocket on :9000, web app on :8080). Options: `--server`, `--web-port`, `--rack-ws-port`,
`--routing-mode`, `--user`, `--prefix`, `--config`, `--no-systemd`; `sudo scripts/install.sh --uninstall` removes it (the config stays).
Without the installer: `cd web && npm ci && node src/node/main.ts headless --web-port` (`mod-rack config` writes a config from the MOD plugins).

### Python client (legacy)

```bash
pip install -e .
```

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
pure and covered by golden tests shared with the web client: `tests/golden/routing.json`).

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

## Usage

```python
from mod_rack import Config, Orchestrator

config = Config.load("config.toml")
orch = Orchestrator("http://127.0.0.1:18181", config)

# Request to add plugin (async - waits for WS feedback)
label = orch.request_add_plugin("http://moddevices.com/plugins/mod-devel/DS1")

# Request to remove plugin
orch.request_remove_plugin(label)

# Access plugin controls (after slot is created via WS feedback)
slot = orch.get_slot_by_label(label)
if slot:
    plugin = slot.plugin
    plugin.param_set("gain", 0.5)
    plugin.bypass(True)

# Reorder slots
orch.move_slot(from_idx=0, to_idx=2)

# Clear all plugins
orch.clear()

# Access installed plugins (cached from server)
installed = orch.list_installed_plugins()
plugin_info = orch.lookup_installed("http://moddevices.com/plugins/mod-devel/DS1")
orch.refresh_installed_plugins()  # refresh cache
```

## API

### Config

- `Config.load(path)` - Load config from TOML file
- `Config.parse(data)` - Parse config from TOML string
- `config.is_supported(uri)` - Check if plugin URI is in whitelist
- `config.get_plugin_by_uri(uri)` - Get PluginConfig by URI
- `config.get_plugin_by_name(name)` - Get PluginConfig by name
- `config.get_plugins_by_category(category)` - List plugins by category

### Orchestrator

- `Orchestrator(server_url, config=None)` - Create orchestrator with server URL and optional config
- `orch.request_add_plugin(uri)` - Request to add plugin (returns label or None)
- `orch.request_remove_plugin(label)` - Request to remove plugin (returns bool)
- `orch.move_slot(from_idx, to_idx)` - Reorder slots in chain
- `orch.get_slot_by_label(label)` - Find slot by label
- `orch.clear()` - Request removal of all plugins
- `orch.list_installed_plugins()` - List plugins installed on server (cached)
- `orch.lookup_installed(uri)` - Find installed plugin by URI in cache
- `orch.refresh_installed_plugins()` - Refresh installed plugins cache

### PluginSlot

- `slot.label` - Plugin label (unique identifier)
- `slot.plugin` - The Plugin instance
- `slot.audio_inputs` / `slot.audio_outputs` - Audio port paths
- `slot.midi_inputs` / `slot.midi_outputs` - MIDI port paths

### Plugin

- `plugin.param_set(symbol, value)` - Set parameter value
- `plugin.bypass(state)` - Toggle bypass
- `plugin.bypassed` - Bypass state
- `plugin.controls` - Dict of ControlPort instances

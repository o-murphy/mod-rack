# TODO

## Future

- [ ] Output parameters
- [ ] Replace plugin with position preservation
- [ ] Kiosk UI on a Pi box: Tauri + WebKitGTK vs Chromium; re-measure on a real Pi, touch test X11 vs Wayland (see `docs/notes/kiosk-webview-benchmark.md`)


## Done

- [x] **Reactive Architecture (Server-as-Source-of-Truth)**
  - Slot always contains a plugin (no empty slots)
  - Slot is identified by label
  - WS feedback = source of truth
  - Client controls order and routing
  - `request_add_plugin()` / `request_remove_plugin()` - REST request only
  - `_on_plugin_added()` / `_on_plugin_removed()` - reaction to WS
  - UI callbacks: `on_slot_added`, `on_slot_removed`
- [x] Make-before-break plugin switching
- [x] Bypass feedback in UI
- [x] Hardware port auto-detection
- [x] Hardware join config
- [x] WebSocket callbacks for params/bypass
- [x] Smart channel routing (mono/stereo conversion)
- [x] Plugin whitelist with port override
- [x] MIDI routing (ports, routing modes: linear, hard_bypass, tripple_track)

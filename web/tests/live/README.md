# Live-MOD checks

Not part of `npm test` (they need a running MOD on :18181). Recipe for a MOD without GUI or sound card: see BACKLOG.md ("Router in TypeScript").

- `node tests/live/check-links.ts <mode>`: reads the slots, ports and links from the live MOD and compares them with what `routing.ts`
  wants for that routing mode (run the Python router in the same mode first). Prints `missing` / `extra` links.
- `node tests/live/patchbay-edit.ts`: connects and disconnects links through REST (`/effect/connect//graph/a,/graph/b`) and prints the
  `connect` / `disconnect` events MOD sends back (what an editable Back view relies on). Needs plugins `g1` (Gain) and `f1` on the MOD.
- `node tests/live/engine.ts <config.toml>...`: the parity check of the TypeScript router. The same scenario (reset, REST adds, bypass, `request_add_plugin`, `request_move_slot`,
  `request_remove_plugin`, `request_add_plugin_at`, a non-whitelisted plugin, `clear`) is run once with `createRack` (core/engine.ts) and once with the real Python `Rack`
  (`tests/live/pydrv.py`, driven over stdin); a raw WebSocket watcher records what MOD ends up holding after each step (links, positions, labels normalised) and the two are diffed.
  Needs `uv` for the Python side; takes about 2 minutes per config. Space the REST adds out: a burst makes the order of two plugins in one row depend on timing, in Python as well.
- `node tests/live/mod-client.ts`: drives the real `Transport` + `ModClient` (core/transport.ts, core/mod-client.ts) through add / link / move / parameter / bypass / remove and
  checks the events that come back. Things it showed about MOD 0.14.4: a WS command (`plugin_pos`, `param_set`) is echoed only to the *other* sockets, not to the sender;
  a REST parameter change is echoed to nobody; positions are kept as whole numbers (120.5 -> 120); `/effect/remove` of a plugin that is not there never answers
  (the transport has no timeout by default, like Python's `requests`).

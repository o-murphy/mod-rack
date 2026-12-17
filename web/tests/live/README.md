# Live-MOD checks

Not part of `npm test` (they need a running MOD on :18181). Recipe for a MOD without GUI or sound card: see BACKLOG.md ("Router in TypeScript").

- `node tests/live/check-links.ts <mode>`: reads the slots, ports and links from the live MOD and compares them with what `routing.ts`
  wants for that routing mode (run the Python router in the same mode first). Prints `missing` / `extra` links.
- `node tests/live/patchbay-edit.ts`: connects and disconnects links through REST (`/effect/connect//graph/a,/graph/b`) and prints the
  `connect` / `disconnect` events MOD sends back (what an editable Back view relies on). Needs plugins `g1` (Gain) and `f1` on the MOD.
- (removed with Python) `tests/live/engine.ts` and `pydrv.py` ran one scenario with the TS engine and with the real Python `Rack` on a live MOD and diffed the results: identical in hard_bypass, tripple_track, linear and patchbay (commit `f6689cb`); `serve-parity.ts` did the same for the web server against Tornado `serve.py` (commit `15a480d`). Both are in git history together with the Python code (`a567d07`).
- `node tests/live/mod-client.ts`: drives the real `Transport` + `ModClient` (core/transport.ts, core/mod-client.ts) through add / link / move / parameter / bypass / remove and
  checks the events that come back. Things it showed about MOD 0.14.4: a WS command (`plugin_pos`, `param_set`) is echoed only to the *other* sockets, not to the sender;
  a REST parameter change is echoed to nobody; positions are kept as whole numbers (120.5 -> 120); `/effect/remove` of a plugin that is not there never answers
  (the transport has no timeout by default, like Python's `requests`).

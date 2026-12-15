# Live-MOD checks

Not part of `npm test` (they need a running MOD on :18181). Recipe for a MOD without GUI or sound card: see BACKLOG.md ("Router in TypeScript").

- `node tests/live/check-links.ts <mode>`: reads the slots, ports and links from the live MOD and compares them with what `routing.ts`
  wants for that routing mode (run the Python router in the same mode first). Prints `missing` / `extra` links.
- `node tests/live/patchbay-edit.ts`: connects and disconnects links through REST (`/effect/connect//graph/a,/graph/b`) and prints the
  `connect` / `disconnect` events MOD sends back (what an editable Back view relies on). Needs plugins `g1` (Gain) and `f1` on the MOD.

# Golden vectors

Frozen test fixtures. Every `*.json` here was written by the **real Python implementation** this project started from (router, client, service, config schema,
logger, config generator), and the TypeScript port replays them in `web/tests/*.test.js`. They are the record of what "identical to Python" means; do not
edit them by hand.

- Produced by commit **`a567d07`** (`P3: client mode in the browser ...`): `tests/gen_*_golden.py` there are the generators, `src/mod_rack/` is the code they run.
  To regenerate or extend a file: `git checkout a567d07`, `uv sync`, `uv run python tests/gen_<name>_golden.py`, copy the result here.
- `fixtures/` holds the config files the `config.json` vectors name (copies of `config_modep.toml` and `config_example.toml` as of that commit).

| file | what Python produced it | replayed by |
|---|---|---|
| `routing.json` | `routing.py` chains, link plans | `routing.test.js` |
| `config.json`, `schema.json` | `Config` parse / dump, pydantic models | `config.test.js`, `schema.test.js` |
| `pydantic.json` | model validation and `ValidationError` texts, `json.loads` reads | `pydantic.test.js`, `pyjson.test.js` |
| `controls.json` | `PortControl` | `port-control.test.js` |
| `protocol.json` | `mod_client` commands and WS events | `protocol.test.js`, `transport.test.js` |
| `engine.json` | the Rack / Orchestrator over a mock MOD | `engine.test.js` |
| `wsserver.json` | the config WebSocket service | `node-config-service.test.js` |
| `logger.json` | `logging` setup, `ColorPrint` | `node-logger.test.js` |
| `configgen.json` | `mod-rack config` | `node-config-gen.test.js` |

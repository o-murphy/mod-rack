"""Golden vectors for the router configuration, produced by the REAL Python schema (the reference implementation).

The web client re-implements the schema in TypeScript (web/src/core/config.ts) and its test (web/tests/config.test.js)
must reproduce every vector: the parsed value, the text of `Config.to_toml()`, and which inputs are rejected (with the
location of the first error). Python is the reference.

Deliberately not covered: pydantic's lax coercions (a string "yes" for a bool, 1 for a bool). The TypeScript side is
stricter there, and the shipped configs do not rely on them.

Usage:
    uv run python tests/gen_config_golden.py            # (re)write tests/golden/config.json
    uv run python tests/gen_config_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import json
import sys
import tomllib
from pathlib import Path

from pydantic import ValidationError

from mod_rack.schema.config import Config

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "config.json"
FILES = ["config_modep.toml", "src/mod_rack/assets/config_example.toml"]

PLUGIN = '[[plugins]]\nname = "Gain"\nuri = "urn:g"\n'

TEXTS: list[tuple[str, str]] = [
    ("empty", ""),
    ("defaults for every table", "[hardware]\n[rack]\n"),
    ("only rack", '[rack]\nrouting_mode = "tripple_track"\nfilter_gui_controls = false\n'),
    ("every routing mode: linear", '[rack]\nrouting_mode = "linear"\n'),
    ("every routing mode: hard_bypass", '[rack]\nrouting_mode = "hard_bypass"\n'),
    ("every routing mode: patchbay", '[rack]\nrouting_mode = "patchbay"\n'),
    ("hardware", '[hardware]\ndisable_ports = ["capture_2"]\njoin_inputs = true\njoin_outputs = true\n'),
    ("minimal plugin", PLUGIN),
    (
        "full plugin",
        '[[plugins]]\nname = "Comp"\nuri = "urn:c"\ncategory = ["Dynamics", "Gate"]\n'
        'disable_ports = ["in_r"]\njoin_inputs = true\njoin_outputs = true\n',
    ),
    (
        "plugin order is kept",
        PLUGIN + '[[plugins]]\nname = "A"\nuri = "urn:a"\n[[plugins]]\nname = "B"\nuri = "urn:b"\n',
    ),
    ("unknown keys and tables are ignored", '[server]\nurl = "http://x/"\n' + PLUGIN + 'brand = "ACME"\n'),
    ("unicode and escapes in strings", '[[plugins]]\nname = "Ґейн \\"q\\" \\\\ tab\\t"\nuri = "urn:\\u00e9"\n'),
    ("comments and blank lines", '# top\n\n[rack] # trailing\nrouting_mode = "linear"\n\n# x\n' + PLUGIN),
    ("category as a list in an inline table array", '[[plugins]]\nname = "N"\nuri = "u"\ncategory = []\n'),
    # ---- rejected ----
    ("invalid: category is a string", PLUGIN + 'category = "distortion"\n'),
    ("invalid: unknown routing mode", '[rack]\nrouting_mode = "serial"\n'),
    ("invalid: plugin without uri", '[[plugins]]\nname = "Gain"\n'),
    ("invalid: plugin without name", '[[plugins]]\nuri = "urn:g"\n'),
    ("invalid: disable_ports is a string", PLUGIN + 'disable_ports = "in_l"\n'),
    ("invalid: plugins is not a list", "plugins = 3\n"),
    ("invalid: rack is not a table", "rack = 3\n"),
    ("invalid: join_inputs is a list", PLUGIN + "join_inputs = []\n"),
    ("lax bool: yes / no words", PLUGIN + 'join_inputs = "YES"\njoin_outputs = "off"\n'),
    ("lax bool: 1 and 0", PLUGIN + "join_inputs = 1\njoin_outputs = 0\n"),
    ("lax bool: 1.0", PLUGIN + "join_inputs = 1.0\n"),
    ("lax bool in hardware and rack", '[hardware]\njoin_inputs = "on"\n[rack]\nfilter_gui_controls = "no"\n'),
    ("invalid: bool is 2", PLUGIN + "join_inputs = 2\n"),
    ("invalid: bool is a word", PLUGIN + 'join_outputs = "maybe"\n'),
    ("invalid: bool is padded", PLUGIN + 'join_outputs = " true"\n'),
    ("invalid: category holds a number", PLUGIN + "category = [1]\n"),
    ("broken toml", "[rack\n"),
]


def queries(cfg: Config) -> dict:
    """What the lookup methods of Config answer: by name (case-insensitive), by uri, by category."""
    names = [n for p in cfg.plugins for n in (p.name, p.name.upper(), p.name.lower())] + ["nope"]
    uris = [p.uri for p in cfg.plugins] + ["urn:nope"]
    cats = cfg.list_categories() + ["nope"]
    uri_of = lambda p: p.uri if p else None  # noqa: E731
    return {
        "by_name": {n: uri_of(cfg.get_plugin_by_name(n)) for n in names},
        "by_uri": {u: uri_of(cfg.get_plugin_by_uri(u)) for u in uris},
        "is_supported": {u: cfg.is_supported(u) for u in uris},
        "by_category": {c: [p.uri for p in cfg.get_plugins_by_category(c)] for c in cats},
        "categories": cfg.list_categories(),
    }


def case(name: str, text: str, source: str | None = None) -> dict:
    out: dict = {"name": name, "text": text} if source is None else {"name": name, "file": source}
    try:
        cfg = Config.parse(text)
    except tomllib.TOMLDecodeError:
        out["expected"] = {"error": "toml"}
    except ValidationError as e:
        out["expected"] = {"error": "schema", "loc": ".".join(str(p) for p in e.errors()[0]["loc"])}
    else:
        out["expected"] = {"config": cfg.model_dump(mode="json"), "toml": cfg.to_toml(), "queries": queries(cfg)}
    return out


def build() -> dict:
    cases = [case(n, t) for n, t in TEXTS]
    cases += [case(f"shipped {f}", (ROOT / f).read_text(), f) for f in FILES]
    return {"version": 1, "cases": cases}


def render(data: dict) -> str:
    """One case per line: small file, line-based diffs."""
    lines = [json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in data["cases"]]
    return '{"version":' + str(data["version"]) + ',"cases":[\n' + ",\n".join(lines) + "\n]}\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run `uv run python tests/gen_config_golden.py`")
            return 1
        print("golden is up to date")
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN} ({len(build()['cases'])} cases)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

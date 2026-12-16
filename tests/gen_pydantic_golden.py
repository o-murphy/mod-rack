"""Golden vectors for the validation errors of the config models (PluginConfig / HardwareConfig / RackConfig), produced by the REAL pydantic.

The router WebSocket shows `str(ValidationError)` to the user (`config_set`, `plugin_allow`, `plugin_set`), so the TypeScript port
(web/src/core/pydantic.ts, web/src/core/pyjson.ts) must print the same text: every error (not only the first), the error type, the
`input_value` as Python's repr (truncated the way pydantic-core does it) and `input_type`. Also covered: how Python's `json.loads`
reads the text a client sends (ints vs floats, NaN, big integers, escapes), because the repr depends on it.
Python is the reference.

Usage:
    uv run python tests/gen_pydantic_golden.py            # (re)write tests/golden/pydantic.json
    uv run python tests/gen_pydantic_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import itertools
import json
import sys
from pathlib import Path

from pydantic import ValidationError

from mod_rack.schema.config import HardwareConfig, PluginConfig, RackConfig

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "pydantic.json"

MODELS = {"PluginConfig": PluginConfig, "HardwareConfig": HardwareConfig, "RackConfig": RackConfig}

# JSON texts (what a client sends); the data is whatever Python's json.loads makes of them
POOL = [
    "null",
    "true",
    "false",
    "0",
    "1",
    "2",
    "-1",
    "0.0",
    "1.0",
    "-0.0",
    "0.5",
    "2.0",
    "-1.0",
    "1e30",
    "1e-7",
    "1e16",
    "1e15",
    "123456789012345678.0",
    "9223372036854775807",
    "9223372036854775808",
    "-9223372036854775808",
    "-9223372036854775809",
    "9223372036854775807.0",
    "9223372036854775808.0",
    "1000000000000000000000000000000",
    "NaN",
    "Infinity",
    "-Infinity",
    '""',
    '"x"',
    '"yes"',
    '"Yes"',
    '"0"',
    '"1"',
    '"on"',
    '"off"',
    '"t"',
    '"f"',
    '"n"',
    '"y"',
    '"true"',
    '"False"',
    '"2"',
    '"maybe"',
    '" yes"',
    '"linear"',
    '"LINEAR"',
    '"hard_bypass"',
    '"tripple_track"',
    '"patchbay"',
    '"é"',
    '"日本語"',
    '"tab\\there\\nnl"',
    '"it\'s"',
    '"say \\"hi\\""',
    '"both \' and \\""',
    '"\\u001b[0m"',
    '"\\u00e9\\ud83d\\ude00"',
    '"\\ud800"',
    '["\\ud800"]',
    '["\\ud800", 1]',
    '"\\u0000"',
    '"\\u200b"',
    '"\\u00a0"',
    "[]",
    "[1]",
    '["a"]',
    '["a", 1]',
    '["a", null, 2.5, [1], {"k": "v"}, true]',
    "{}",
    '{"a": 1}',
    '{"a": 1.0, "b": [1, null, true]}',
    '{"k": "' + "v" * 60 + '"}',
    "[" + ", ".join(str(i) for i in range(40)) + "]",
    '"' + "m" * 49 + '"',
    '"' + "m" * 48 + '"',
    '"' + "m" * 50 + '"',
    '"' + "é" * 60 + '"',
    '"' + "é" * 24 + '"',
    '"' + "é" * 25 + '"',
    '"' + "é" * 26 + '"',
    '"' + "日" * 16 + '"',
    '"' + "日" * 17 + '"',
    '"' + "😀" * 12 + '"',
    '"' + "😀" * 13 + '"',
    '"' + "a'b" * 30 + '"',
    '{"a": "' + "x" * 80 + '", "b": 1}',
]

FIELDS = {
    "PluginConfig": ["name", "uri", "category", "disable_ports", "join_inputs", "join_outputs"],
    "HardwareConfig": ["disable_ports", "join_inputs", "join_outputs"],
    "RackConfig": ["routing_mode", "filter_gui_controls"],
}
BASE = {
    "PluginConfig": {"name": "a", "uri": "u"},
    "HardwareConfig": {},
    "RackConfig": {},
}


def validate(model: str, text: str) -> dict:
    """text: JSON of the whole input; the result is what the router would answer."""
    data = json.loads(text)
    try:
        value = MODELS[model].model_validate(data)
    except ValidationError as err:
        return {
            "ok": False,
            "message": str(err),
            "errors": [
                {"loc": ".".join(str(p) for p in e["loc"]), "type": e["type"], "msg": e["msg"]} for e in err.errors()
            ],
        }
    return {"ok": True, "value": value.model_dump(mode="json")}


def case(model: str, text: str) -> dict:
    return {"model": model, "json": text, **validate(model, text)}


def build() -> dict:
    cases = []
    # one field at a time, every pool value
    for model, fields in FIELDS.items():
        for field in fields:
            for v in POOL:
                base = json.dumps(BASE[model])[:-1]
                text = (base + ", " if BASE[model] else "{") + f'"{field}": {v}' + "}"
                cases.append(case(model, text))
    # several wrong fields at once (error order, plural), a missing field, extra keys
    bad = ['"maybe"', "3", "null", "[1]", '"x"', '{"a": 1}']
    for combo in itertools.product(bad, repeat=3):
        cases.append(case("PluginConfig", '{{"name": {}, "uri": {}, "category": {}}}'.format(*combo)))
    for combo in itertools.product(bad, repeat=2):
        cases.append(case("HardwareConfig", '{{"disable_ports": {}, "join_inputs": {}}}'.format(*combo)))
        cases.append(case("RackConfig", '{{"routing_mode": {}, "filter_gui_controls": {}}}'.format(*combo)))
    for text in [
        "{}",
        '{"name": "a"}',
        '{"uri": "u"}',
        '{"name": null}',
        '{"name": 1}',
        '{"extra": 1, "name": "a", "uri": "u"}',
        '{"name": "' + "a" * 60 + '"}',
        '{"name": "a", "uri": "u", "category": ["a", 1, null, 2.5, [1], true, {"k": 1}]}',
        '{"name": "a", "uri": "u", "disable_ports": ["x", "y", 3], "category": "z", "join_inputs": "maybe", "join_outputs": []}',
    ]:
        cases.append(case("PluginConfig", text))
    # not an object
    for model in MODELS:
        for v in ["null", "5", '"s"', "[1]", "1.5", "true", "[]", '"' + "s" * 70 + '"']:
            cases.append(case(model, v))

    # how Python reads JSON and prints it back (repr): ints / floats / escapes / invalid text
    texts = [
        "1",
        "1.0",
        "-0.0",
        "1e2",
        "1E2",
        "1e+2",
        "1.5e-3",
        "12345678901234567890",
        "-12345678901234567890",
        "0.1",
        "5e-324",
        "1.7976931348623157e308",
        "1e400",
        "-1e400",
        "NaN",
        "Infinity",
        "-Infinity",
        "true",
        "false",
        "null",
        '"a"',
        '"\\u00e9"',
        '"\\ud83d\\ude00"',
        '"\\ud800"',
        '"\\/"',
        '"\\b\\f\\n\\r\\t"',
        '"\\u0000"',
        '"\\u007f"',
        '"\\u0085"',
        '"\\u2028"',
        '"\\u00ad"',
        '"\\ue000"',
        "[]",
        "{}",
        "[1, 2.0, 3.5]",
        '{"a": {"b": [1, {"c": null}]}}',
        '{"a": 1, "a": 2}',
        '{"b": 1, "a": 2}',
        " [1] ",
        "\t\n 1 \r\n",
        "[1,2,]",
        "[1 2]",
        "{1: 2}",
        "{'a': 1}",
        "01",
        "1.",
        ".5",
        "+1",
        "-",
        "--1",
        "1e",
        "0x10",
        "nan",
        "infinity",
        "tru",
        '"abc',
        '"a\nb"',
        '"\\x41"',
        '"\\u12"',
        "",
        " ",
        "[",
        "]",
        "{",
        '{"a"}',
        '{"a":}',
        "[1]x",
        "1 2",
        "- 1",
        "-Infinity5",
        "[NaN, Infinity, -Infinity]",
        "-0",
        "-0e0",
        "0e0",
        "1e5",
        "100000000000000000000000000.0",
        "1e22",
        "1.5e16",
        "123456789.123456789",
        '"' + "x" * 100 + '"',
        "[" + ", ".join(["1"] * 60) + "]",
    ]
    reads = []
    for t in texts:
        try:
            value = json.loads(t)
        except json.JSONDecodeError:
            reads.append({"text": t, "error": True})
            continue
        reads.append({"text": t, "repr": repr(value), "type": type(value).__name__})
    return {"cases": cases, "reads": reads}


def render(data: dict) -> str:
    return json.dumps(data, indent=0, ensure_ascii=True) + "\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run uv run python tests/gen_pydantic_golden.py")
            return 1
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

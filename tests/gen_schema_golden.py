"""Golden vectors for pydantic's lax coercion and for the Effect model, produced by the REAL Python schemas.

The web client re-implements both in TypeScript (web/src/core/coerce.ts, effect.ts); web/tests/schema.test.js replays every vector:
what bool / int / float / str accept for a long list of inputs, and which /effect/get answers validate (the validated value) or are
rejected (the location of the first error). Python is the reference.

Usage:
    uv run python tests/gen_schema_golden.py            # (re)write tests/golden/schema.json
    uv run python tests/gen_schema_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import copy
import json
import math
import sys
from pathlib import Path

from pydantic import ValidationError

from mod_rack.schema.config import HardwareConfig
from mod_rack.schema.effect import Effect, Ranges

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "schema.json"

PROBES: list = [
    0, 1, 2, -1, 0.0, 1.0, 0.5, 2.0, -0.0, 1e15, 1e18, 1e19, 1e20, 3.0000000001,
    True, False, None, [], {}, [1], {"a": 1},
    "", " ", "0", "1", "2", "-1", "+1", "-0", "00", "1_0", "1__0", "_1", "1_", "1.0", "1.", ".5", "5.", "1.5", "1e3", "1E3", "-1e-3", "1e400", "0x10", "0x1",
    " 1 ", "\t7\n", " +3 ", "1 2", "1,5",
    "yes", "YES", "Yes", "y", "Y", "n", "no", "No", "on", "ON", "off", "t", "T", "f", "F", "true", "True", "TRUE", "false", "False", "FALSE", "x", "maybe", " true", "true ",
    "nan", "NaN", "inf", "-inf", "+inf", "Infinity", "-Infinity", "infinity", "０", "１２", "١", "12345678901234567890",
]  # fmt: skip


def out(v):
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return {"float": "nan" if math.isnan(v) else ("inf" if v > 0 else "-inf")}
    return v


def probe(model, field, extra) -> list:
    rows = []
    for p in PROBES:
        try:
            v = getattr(model.model_validate({**extra, field: p}), field)
            rows.append({"in": p, "out": out(v)})
        except ValidationError:
            rows.append({"in": p, "error": True})
    return rows


EFFECT_MIN = {"uri": "urn:x", "name": "X"}


def port(i, sym, **kw):
    return {"index": i, "name": sym.title(), "symbol": sym, **kw}


REAL_LIKE = {
    "uri": "urn:real",
    "name": "Real",
    "brand": "ACME",
    "label": "real",
    "category": ["Distortion"],
    "microVersion": 2,
    "minorVersion": 3,
    "release": 0,
    "builder": 1,
    "licensed": 1,
    "version": "1.2",
    "stability": "testing",
    "author": {"name": "Me", "homepage": "http://x", "email": "a@b"},
    "bundles": ["a.lv2"],
    "gui": {
        "brand": "ACME",
        "ports": [{"index": 0, "name": "Gain", "symbol": "gain"}],
        "monitoredOutputs": ["level"],
        "unknown_key": 1,
    },
    "ports": {
        "audio": {"input": [port(0, "in")], "output": [port(0, "out")]},
        "control": {
            "input": [
                port(
                    0,
                    "gain",
                    ranges={"minimum": -60, "maximum": 12.5, "default": "0"},
                    units={"label": "decibels", "render": "%f dB", "symbol": "dB", "_custom": "yes"},
                    properties=["integer", "weird"],
                    rangeSteps="5",
                    scalePoints=[{"value": "1", "label": "One"}, {"valid": 0, "value": 2, "label": "Two"}],
                )
            ],
            "output": [port(1, "level", ranges=None)],
        },
    },
    "parameters": [
        {
            "uri": "urn:p",
            "label": "P",
            "type": "http://lv2plug.in/ns/ext/atom#Path",
            "ranges": {"minimum": "0", "maximum": "1", "default": "0"},
            "fileTypes": ["nam"],
        }
    ],
    "presets": [{"uri": "urn:pre", "label": "Pre"}],
    "extra_top_level": {"anything": True},
}


def mutate(base: dict, *path_and_value):
    """A deep copy of base with one value replaced (path as keys / indexes) or removed (value is the string '<missing>')."""
    d = copy.deepcopy(base)
    *path, last, value = path_and_value
    cur = d
    for k in path:
        cur = cur[k]
    if value == "<missing>":
        del cur[last]
    else:
        cur[last] = value
    return d


EFFECT_CASES: list[tuple[str, object]] = [
    ("minimal", EFFECT_MIN),
    ("real-like answer with coercions", REAL_LIKE),
    ("ports are optional", {**EFFECT_MIN, "ports": {}}),
    ("empty groups", {**EFFECT_MIN, "ports": {"audio": {}, "control": {"input": []}}}),
    ("not a dict", []),
    ("a string", "x"),
    ("missing uri", {"name": "X"}),
    ("missing name", {"uri": "u"}),
    ("uri is a number", {"uri": 1, "name": "X"}),
    ("valid is a word", {**EFFECT_MIN, "valid": "no"}),
    ("integer fields from strings", {**EFFECT_MIN, "microVersion": "3", "release": 4.0, "licensed": True}),
    ("integer field from 1.5", {**EFFECT_MIN, "release": 1.5}),
    ("binary is a string", {**EFFECT_MIN, "binary": "/x/y.so"}),
    ("binary is a number", {**EFFECT_MIN, "binary": 3}),
    ("binary is null", {**EFFECT_MIN, "binary": None}),
    ("category is a string", {**EFFECT_MIN, "category": "Delay"}),
    ("category holds a number", {**EFFECT_MIN, "category": ["a", 1]}),
    ("author without name", {**EFFECT_MIN, "author": {"homepage": "x"}}),
    ("author is null", {**EFFECT_MIN, "author": None}),
    ("author is a string", {**EFFECT_MIN, "author": "me"}),
    ("gui is null", {**EFFECT_MIN, "gui": None}),
    ("gui port without symbol", {**EFFECT_MIN, "gui": {"ports": [{"index": 0, "name": "x"}]}}),
    ("ports is null", {**EFFECT_MIN, "ports": None}),
    ("ports.audio is a list", {**EFFECT_MIN, "ports": {"audio": []}}),
    ("input is a dict", {**EFFECT_MIN, "ports": {"audio": {"input": {}}}}),
    (
        "second port lacks symbol",
        {**EFFECT_MIN, "ports": {"audio": {"input": [port(0, "a"), {"index": 1, "name": "b"}]}}},
    ),
    ("port index is 1.5", {**EFFECT_MIN, "ports": {"midi": {"output": [port(1.5, "m")]}}}),
    ("port index is a string", {**EFFECT_MIN, "ports": {"midi": {"output": [port("2", "m")]}}}),
    ("port name is a number", {**EFFECT_MIN, "ports": {"cv": {"input": [{"index": 0, "name": 5, "symbol": "c"}]}}}),
    (
        "ranges with strings",
        {
            **EFFECT_MIN,
            "ports": {
                "control": {"input": [port(0, "k", ranges={"minimum": "0.5", "maximum": " 2 ", "default": "1e0"})]}
            },
        },
    ),
    ("ranges with a word", {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", ranges={"minimum": "low"})]}}}),
    ("ranges is null", {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", ranges=None)]}}}),
    ("ranges is a number", {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", ranges=3)]}}}),
    (
        "units custom by name (alias only)",
        {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", units={"symbol": "dB", "custom": True})]}}},
    ),
    (
        "scale point without label",
        {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", scalePoints=[{"value": 1}])]}}},
    ),
    (
        "scale point value is a word",
        {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", scalePoints=[{"value": "a", "label": "x"}])]}}},
    ),
    (
        "properties holds a number",
        {**EFFECT_MIN, "ports": {"control": {"input": [port(0, "k", properties=["toggled", 1])]}}},
    ),
    (
        "parameter ranges are numbers (str fields)",
        {**EFFECT_MIN, "parameters": [{"uri": "p", "label": "P", "ranges": {"minimum": 0, "maximum": 1}}]},
    ),
    ("parameter without label", {**EFFECT_MIN, "parameters": [{"uri": "p"}]}),
    ("preset without uri", {**EFFECT_MIN, "presets": [{"label": "x"}]}),
    ("stability is a number", {**EFFECT_MIN, "stability": 1}),
]
for p in ("valid", "readable", "writable"):
    EFFECT_CASES.append((f"parameter {p} from 0 / 1", {**EFFECT_MIN, "parameters": [{"uri": "p", "label": "P", p: 0}]}))


def effect_case(name, raw) -> dict:
    c: dict = {"name": name, "raw": raw}
    try:
        c["expected"] = {"value": Effect.model_validate(raw).model_dump(mode="json")}
    except ValidationError as e:
        c["expected"] = {"error": ".".join(str(p) for p in e.errors()[0]["loc"])}
    return c


def build() -> dict:
    return {
        "doc": "pydantic lax coercion and the Effect model, from the real Python schemas. See tests/gen_schema_golden.py.",
        "primitives": {
            "bool": probe(HardwareConfig, "join_inputs", {}),
            "int": probe(Effect, "microVersion", EFFECT_MIN),
            "float": probe(Ranges, "minimum", {}),
            "str": probe(Effect, "brand", EFFECT_MIN),
        },
        "effects": [effect_case(n, r) for n, r in EFFECT_CASES],
    }


def render(data: dict) -> str:
    lines = [json.dumps(c, ensure_ascii=False, separators=(",", ":"), allow_nan=False) for c in data["effects"]]
    head = {k: v for k, v in data.items() if k != "effects"}
    return (
        json.dumps(head, ensure_ascii=False, separators=(",", ":"), allow_nan=False)[:-1]
        + ',"effects":[\n'
        + ",\n".join(lines)
        + "\n]}\n"
    )


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print("tests/golden/schema.json is out of date: run `uv run python tests/gen_schema_golden.py`")
            return 1
        print("schema golden is up to date")
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

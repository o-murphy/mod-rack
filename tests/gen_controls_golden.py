"""Golden vectors for the control ports (PortControl / parse_control_ports), produced by the REAL Python code.

The web client re-implements them in TypeScript (web/src/core/controls.ts); web/tests/port-control.test.js replays every
vector: the parsed controls of an /effect/get answer, and for each control the results of clamp / normalize / denormalize /
format_value / get_scale_point_label / the value setter for a list of probe values. Python is the reference.

Usage:
    uv run python tests/gen_controls_golden.py            # (re)write tests/golden/controls.json
    uv run python tests/gen_controls_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import json
import math
import random
import sys
from pathlib import Path

from mod_rack.controls import parse_control_ports
from mod_rack.schema.effect import Effect

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "controls.json"


def port(
    index,
    symbol,
    *,
    lo=0.0,
    hi=1.0,
    dflt=0.0,
    props=(),
    steps=0,
    units=None,
    scale=(),
    valid=True,
    ranges=True,
    short="",
):
    p: dict = {"index": index, "name": symbol.title(), "symbol": symbol, "properties": list(props), "valid": valid}
    if ranges:
        p["ranges"] = {"minimum": lo, "maximum": hi, "default": dflt}
    if steps:
        p["rangeSteps"] = steps
    if units:
        p["units"] = {"label": units, "render": "%f " + units, "symbol": units}
    if scale:
        p["scalePoints"] = [{"value": v, "label": lab} for v, lab in scale]
    if short:
        p["shortName"] = short
    return p


EFFECTS: dict[str, dict] = {
    "knobs": {
        "uri": "urn:knobs",
        "name": "Knobs",
        "ports": {
            "control": {
                "input": [
                    port(0, "gain", lo=-60.0, hi=12.0, dflt=0.0, units="dB"),
                    port(1, "freq", lo=20.0, hi=20000.0, dflt=1000.0, props=["logarithmic"], units="Hz"),
                    port(2, "mix", lo=0.0, hi=1.0, dflt=0.5, short="Mix"),
                    port(3, "steps", lo=0.0, hi=10.0, dflt=5.0, steps=5),
                    port(4, "count", lo=1.0, hi=16.0, dflt=4.0, props=["integer"]),
                    port(5, "bad_log", lo=0.0, hi=100.0, dflt=1.0, props=["logarithmic"]),
                    port(6, "flat", lo=3.0, hi=3.0, dflt=3.0),
                    port(7, "no_ranges", ranges=False),
                    port(8, "ties", lo=0.0, hi=10.0, dflt=0.125, units="s"),
                ],
                "output": [port(0, "level", lo=-90.0, hi=6.0, dflt=-90.0, units="dB")],
            }
        },
    },
    "switches": {
        "uri": "urn:switches",
        "name": "Switches",
        "ports": {
            "control": {
                "input": [
                    port(0, "on", lo=0.0, hi=1.0, dflt=1.0, props=["toggled"]),
                    port(1, "kick", lo=0.0, hi=1.0, dflt=0.0, props=["trigger"]),
                    port(
                        2,
                        "mode",
                        lo=0.0,
                        hi=3.0,
                        dflt=1.0,
                        props=["enumeration", "integer"],
                        scale=[(0.0, "Clean"), (1.0, "Crunch"), (2.0, "Lead"), (3.0, "Fuzz")],
                    ),
                    port(3, "scaled", lo=0.0, hi=10.0, dflt=2.0, scale=[(2.0, "Two"), (5.5, "Five and a half")]),
                    port(4, "hidden", props=["notOnGUI"]),
                    port(5, "invalid", valid=False),
                ],
                "output": [
                    port(0, "meter", lo=0.0, hi=1.0),
                    port(1, "hidden_out", props=["notOnGUI"]),
                    port(2, "dead_out", valid=False),
                ],
            }
        },
    },
    "empty": {"uri": "urn:empty", "name": "Empty", "ports": {}},
}

PROBES = [
    -1000.0,
    -100.0,
    -60.0,
    -1.0,
    -0.5,
    -0.125,
    0.0,
    0.1,
    0.125,
    0.25,
    0.375,
    0.5,
    0.75,
    1.0,
    1.5,
    2.5,
    3.5,
    4.0,
    5.0,
    5.5,
    7.0,
    12.0,
    16.0,
    100.0,
    1000.0,
    20000.0,
    1e6,
]


def clean(v):
    """JSON-safe: NaN / inf are written as strings."""
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return "nan" if math.isnan(v) else ("inf" if v > 0 else "-inf")
    return v


def safe(fn, *args):
    try:
        return clean(fn(*args))
    except (ValueError, ZeroDivisionError, OverflowError) as err:
        return {"error": type(err).__name__}


def describe(c) -> dict:
    rng = random.Random(c.symbol)
    probes = PROBES + [round(rng.uniform(c.minimum - 5, c.maximum + 5), 4) for _ in range(6)]
    out = {
        "symbol": c.symbol,
        "index": c.index,
        "name": c.name,
        "short_name": c.shortName,
        "direction": c.direction.value,
        "default": c.default,
        "minimum": c.minimum,
        "maximum": c.maximum,
        "range_steps": c.range_steps,
        "properties": list(c.properties),
        "flags": [c.is_toggled, c.is_integer, c.is_logarithmic, c.is_enumeration, c.is_trigger, c.is_continuous],
        "initial_value": c.value,
        "initial_format": c.format_value(),
        "probes": [],
    }
    for v in probes:
        c2 = type(c)(c.port, c.port_type, c.direction)
        c2.value = v
        out["probes"].append(
            {
                "v": v,
                "clamp": safe(c.clamp, v),
                "normalize": safe(c.normalize, v),
                "denormalize": safe(c.denormalize, v),
                "label": c.get_scale_point_label(v),
                "format": safe(c.format_value, v),
                "stored": c2.value,
                "stored_format": c2.format_value(),
            }
        )
    return out


def build() -> dict:
    cases = []
    for name, data in EFFECTS.items():
        effect = Effect.model_validate(data)
        for filt in (True, False):
            controls = parse_control_ports("x", effect, filter_gui_controls=filt)
            cases.append(
                {
                    "name": f"{name}, filter_gui_controls={filt}",
                    "effect": data,
                    "filter": filt,
                    "controls": [describe(c) for c in controls],
                }
            )
    return {
        "doc": "Control port vectors from the real Python PortControl. See tests/gen_controls_golden.py.",
        "cases": cases,
    }


def render(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print("tests/golden/controls.json is out of date: run `uv run python tests/gen_controls_golden.py`")
            return 1
        print("controls golden is up to date")
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN.relative_to(ROOT)}: {len(build()['cases'])} cases")
    return 0


if __name__ == "__main__":
    sys.exit(main())

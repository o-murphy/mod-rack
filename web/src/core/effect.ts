// The /effect/get answer as a validated model: a port of src/mod_rack/schema/effect.py (pydantic). `validateEffect` fills the defaults, coerces
// like pydantic's lax mode (see coerce.ts) and throws a SchemaError whose `loc` is the first bad field. Python is the reference
// (tests/gen_schema_golden.py -> tests/golden/schema.json).
import { validateModel } from "./coerce.ts";
import type { Model } from "./coerce.ts";

const str = { type: "str" as const, def: () => "" };
const strs = { type: { list: "str" as const }, def: () => [] };
// ControlProperty = Literal["toggled", ...] | str: for a value that is not a string the first error names the Literal branch
const CONTROL_PROPERTY = "literal['toggled','integer','logarithmic','enumeration','trigger','hasStrictBounds','notOnGUI']";
const props = { type: { list: { strTagged: CONTROL_PROPERTY } }, def: () => [] };
const bool = (d: boolean) => ({ type: "bool" as const, def: () => d });
const int = { type: "int" as const, def: () => 0 };
const sub = (m: Model) => ({ type: { opt: { model: m } }, def: () => null });
const list = (m: Model) => ({ type: { list: { model: m } }, def: () => [] });

export const Author: Model = { name: { type: "str", required: true }, homepage: str, email: str };
export const GuiPort: Model = { valid: bool(true), index: { type: "int", required: true }, name: { type: "str", required: true }, symbol: { type: "str", required: true } };
export const Gui: Model = {
  resourcesDirectory: str, iconTemplate: str, settingsTemplate: str, javascript: str, stylesheet: str, screenshot: str, thumbnail: str,
  discussionURL: str, documentation: str, brand: str, label: str, model: str, panel: str, color: str, knob: str,
  ports: list(GuiPort), monitoredOutputs: strs,
};
export const Ranges: Model = { minimum: { type: "float", def: () => 0 }, maximum: { type: "float", def: () => 0 }, default: { type: "float", def: () => 0 } };
export const Units: Model = { label: str, render: str, symbol: str, custom: { type: "bool", def: () => false, alias: "_custom" } };
export const ScalePoint: Model = { valid: bool(true), value: { type: "float", required: true }, label: { type: "str", required: true } };
export const Port: Model = {
  valid: bool(true), index: { type: "int", required: true }, name: { type: "str", required: true }, symbol: { type: "str", required: true },
  shortName: str, ranges: sub(Ranges), units: sub(Units), comment: str, designation: str, properties: props, rangeSteps: int, scalePoints: list(ScalePoint),
};
export const PortGroup: Model = { input: list(Port), output: list(Port) };
const group = { type: { model: PortGroup }, def: () => validateModel(PortGroup, {}) };
export const Ports: Model = { audio: group, control: group, cv: group, midi: group };
export const ParameterRanges: Model = { minimum: str, maximum: str, default: str };
export const Parameter: Model = {
  valid: bool(true), readable: bool(false), writable: bool(true), uri: { type: "str", required: true }, label: { type: "str", required: true },
  type: str, ranges: sub(ParameterRanges), units: sub(Units), comment: str, shortName: str, fileTypes: strs, supportedExtensions: strs,
};
export const Preset: Model = { valid: bool(true), uri: { type: "str", required: true }, label: { type: "str", required: true }, path: str };
export const Effect: Model = {
  valid: bool(true), uri: { type: "str", required: true }, name: { type: "str", required: true }, binary: { type: { opt: "str" }, def: () => null },
  brand: str, label: str, license: str, comment: str, buildEnvironment: str, category: strs,
  microVersion: int, minorVersion: int, release: int, builder: int, licensed: int, iotype: int, hasExternalUI: bool(false),
  version: str, stability: { type: "str", def: () => "stable" }, author: sub(Author), bundles: strs, gui: sub(Gui),
  ports: { type: { model: Ports }, def: () => validateModel(Ports, {}) }, parameters: list(Parameter), presets: list(Preset),
};

/** Effect.model_validate */
export function validateEffect(data: unknown): Record<string, any> {
  return validateModel(Effect, data);
}

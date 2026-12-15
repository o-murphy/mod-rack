// Shared types: the data the client keeps (state, slots, controls) and the events MOD sends over its WebSocket.
// Only erasable syntax here (interfaces / type aliases): the files are also run directly by `node --test`.

export type PortKind = "audio" | "midi" | "cv";
export type ControlKind = "knob" | "toggle" | "trigger" | "enum";
export type ViewMode = "accordion" | "multi" | "popup";

export interface ScalePoint { value: number; label: string }

/** A control port (from /effect/get ports.control.input) turned into what the widgets need. */
export interface Control {
  symbol: string;
  name: string;
  kind: ControlKind;
  points: ScalePoint[];
  group: string;
  inPanel: boolean;
  integer: boolean;
  log: boolean;
  def: number;
  min: number;
  max: number;
  unit: string;
  value: number;
  /** patch parameters send patch_set instead of param_set */
  send?: (value: number | string) => void;
  /** set by the widget so incoming values update it in place */
  redraw?: () => void;
}

/** A monitored output port (meters, readouts). */
export interface OutputPort {
  symbol: string;
  name: string;
  min: number;
  max: number;
  def: number;
  unit: string;
  integer: boolean;
  points: ScalePoint[];
  enumeration: boolean;
  value: number;
  /** set by the meter */
  redraw?: () => void;
}

export type PatchKind = "text" | "int" | "float" | "bool";

/** A writable patch parameter that is not a file (Notes text, font height, ...). */
export interface PatchProp {
  uri: string;
  name: string;
  kind: PatchKind;
  tchar: string;
  min?: number;
  max?: number;
  unit: string;
  value: string | number;
  sync?: () => void;
}

/** A patch parameter holding a file (atom:Path): NAM models, cab IRs, ... */
export interface FileParam { uri: string; name: string; fileTypes: string[]; value: string }

/** A loaded MOD GUI skin (modgui.ts): its iframe and whether it has said `ready`. */
export interface SkinState { frame: HTMLIFrameElement; ready: boolean; box: HTMLElement; reveal?: () => void }

export interface Slot {
  /** MOD-skin iframe state (main.ts) */
  skin?: SkinState | null;
  label: string;
  uri: string;
  x: number;
  y: number;
  bypassed: boolean;
  name: string;
  brand?: string;
  controls: Map<string, Control>;
  values: Map<string, number>;
  files: Map<string, FileParam>;
  fileValues: Map<string, string>;
  outputs: Map<string, OutputPort>;
  outputValues: Map<string, number>;
  props?: Map<string, PatchProp>;
  /** uri -> [type char, value] of every patch_set seen (survives skin reloads) */
  patchValues?: Map<string, [string, string]>;
  demo?: boolean;
  /** uri of the currently loaded plugin preset ("" = none) */
  preset?: string;
}

/** /effect/get, the part the client reads. */
export interface EffectPort {
  symbol: string;
  name?: string;
  valid?: boolean;
  properties?: string[];
  ranges?: { minimum?: number; maximum?: number; default?: number };
  units?: { symbol?: string };
  scalePoints?: { value: number | string; label: string; valid?: boolean }[];
  group?: string;
}
export interface EffectPreset { valid?: boolean; uri: string; label: string; path: string }
export interface EffectMeta {
  uri?: string;
  name?: string;
  brand?: string;
  category?: string[] | string;
  ports?: {
    audio?: { input?: EffectPort[]; output?: EffectPort[] };
    midi?: { input?: EffectPort[]; output?: EffectPort[] };
    cv?: { input?: EffectPort[]; output?: EffectPort[] };
    control?: { input?: EffectPort[]; output?: EffectPort[] };
  };
  portGroups?: { uri?: string; name?: string }[];
  parameters?: { uri: string; type?: string; writable?: boolean; label?: string; shortName?: string; ranges?: { minimum?: number; maximum?: number; default?: number }; units?: { symbol?: string }; fileTypes?: string[] }[];
  presets?: EffectPreset[];
  gui?: { iconTemplate?: string; ports?: { symbol: string }[] };
}

export interface Transport { rolling: boolean; bpm: number; bpb: number }

/** The one shared state object (createState() in model.js). */
export interface State {
  base: string;
  wsUrl: string;
  ws: WebSocket | null;
  slots: Map<string, Slot>;
  meta: Map<string, EffectMeta>;
  colors: Map<string, string>;
  catalog: EffectMeta[] | null;
  open: Set<string>;
  saved: string[];
  mode: ViewMode;
  readonly accordion: boolean;
  readonly popups: boolean;
  popup: string | null;
  dragging: string | null;
  allParams: Set<string>;
  hw: Map<string, { kind: PortKind; dir: number }>;
  edges: Set<string>;
  allowed: Set<string> | null;
  skin: Map<string, string>;
  skinH: Map<string, number>;
  renderQueued: boolean;
  renderPending?: boolean;
  reorder?: boolean;
  sliders?: boolean;
  rail?: boolean;
  rackStyle?: boolean;
  transport?: Transport;
  pickTarget?: { label: string; where: string } | null;
  manualClose?: boolean;
  reconnectTimer?: number;
}

/** What parseWs() returns. */
export type WsEvent =
  | { type: "add"; label: string; uri: string; x: number; y: number; bypassed: boolean }
  | { type: "remove"; label: string }
  | { type: "removeAll" }
  | { type: "pos"; label: string; x: number; y: number }
  | { type: "param"; label: string; symbol: string; value: number }
  | { type: "patch"; label: string; uri: string; vtype: string; value: string }
  | { type: "output"; label: string; symbol: string; value: number }
  | { type: "stats"; cpu: number; xruns: number }
  | { type: "sysStats"; mem: number; freq: number; temp: number }
  | ({ type: "transport" } & Transport)
  | { type: "preset"; label: string; uri: string }
  | { type: "loadingStart" }
  | { type: "hwPort"; path: string; kind: string; dir: number }
  | { type: "hwPortRemove"; path: string }
  | { type: "connect" | "disconnect"; src: string; dst: string };

/** One plugin card of the rack (rack.ts): the element and the parts that are updated in place. */
export interface Card {
  el: HTMLElement;
  slot: Slot;
  /** what the expanded panel was built from; the panel is rebuilt only when it changes */
  sig: string;
  /** nodes added after the head (params / skin box) */
  extra: HTMLElement[];
  tinted: boolean;
  idx: HTMLElement;
  lbl: HTMLElement;
  sub: HTMLElement;
  byp: HTMLElement;
  img: HTMLImageElement;
  idxNum?: number;
  wasOpen?: boolean;
  /** time of the last long press (the click that ends it is ignored) */
  lpAt?: number;
  skinBox?: HTMLElement | null;
  skinUri?: string;
  applyTint?: () => void;
}

/** The getElementById helper main.ts hands to the modules. */
export type Dom = <T extends HTMLElement = HTMLElement>(id: string) => T;

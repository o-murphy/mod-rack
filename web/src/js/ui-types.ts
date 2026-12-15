// Types of the DOM side (the cards of the rack, the getElementById helper). The data types live in ../core/types.ts.
import type { Slot } from "../core/types.ts";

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

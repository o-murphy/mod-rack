import { createApi } from "./mod-api.ts";
import { prefLoad, prefSave } from "./prefs.ts";
import { createControls } from "./controls.ts";
import { createRail } from "./rail.ts";
import { createGraph } from "./graph.ts";
import { createPickers } from "./picker.ts";
import { createSheets } from "./sheets.ts";
import { createRack } from "./rack.ts";
import { createModgui } from "./modgui.ts";
import { createParams } from "./params.ts";
import { createStatus } from "./status.ts";
import { createToolbar } from "./toolbar.ts";
import { createSlotList } from "./slots.ts";
import { createEvents } from "./events.ts";
import { createConnection } from "./connection.ts";
import { createViews } from "./views.ts";
import { createJacks } from "./jacks.ts";
import { startDemo } from "./demo.ts";
import { startRouterLink } from "./router-link.ts";
import { createSettings } from "./settings.ts";
import { createState } from "../core/model.ts";

/*
 * Mirror of the MOD protocol subset used by src/mod_rack/mod_client.py.
 * Names follow mod_client.py where possible:
 *   WsProtocol.parse   -> parseWs()
 *   effect_get         -> effectGet()
 *   effect_image       -> effectImageUrl()
 *   effect_add         -> effectAdd()
 *   effect_remove      -> effectRemove()
 *   effect_param_set   -> effectParamSet()
 *   effect_bypass      -> effectBypass()
 *   plugin_pos         -> effectPosition()
 * WS: text commands on ws://<host>:18181/websocket. REST: http://<host>:18181.
 */
(() => {
  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const st = createState(prefLoad);

  // The modules are wired in dependency order; a callback that points at a module created later is a lambda.
  const { log, setLog, setGraph, refreshGraph } = createToolbar({
    st, $, prefLoad, prefSave, scheduleRail: () => scheduleRail(), renderGraph: () => graph.render(),
    scheduleRender: () => scheduleRender(), closePopup: () => closePopup(), saveOpen: () => saveOpen(), scheduleJacks: () => jacks.schedule() });
  const { hasSignalPorts, orderedSlots, orderedLabels, displaySlots } = createSlotList({ st });
  const jacks = createJacks({ st, getCards: () => cards, displaySlots, apiGet: (p) => apiGet(p) });

  const isDemo = (label) => { const sl = st.slots.get(label); return !!(sl && sl.demo); };   // synthetic slots stay local
  const { apiGet, effectList, effectGet, effectImageUrl, effectAdd, presetCall, effectRemove,
          wsSend, effectParamSet, effectBypass, effectPatchSet, effectPosition } = createApi({ st, log: (m) => log(m), isDemo });
  const { makeControl, makeProp } = createControls({ st, effectParamSet, wsSend });
  const { scheduleRail, railRO } = createRail({ st, $, getCards: () => cards, orderedLabels, hasSignalPorts });
  const graph = createGraph({ st, $, getCards: () => cards, orderedLabels, effectImageUrl, closeGraph: () => setGraph(false) });
  const { openPicker, closePicker, openFilePicker, closeFilePicker, refreshPicker } = createPickers({
    st, $, log, apiGet, effectList, effectImageUrl, effectAdd, effectRemove, effectPatchSet,
    orderedSlots: () => orderedSlots(), reorderSlots: (list, from, to) => reorderSlots(list, from, to), scheduleRender: () => scheduleRender(), connect: () => connect() });
  const { openSlotMenu, syncTransportSheet, presetChanged, closeSlotMenu } = createSheets({
    st, $, log, wsSend, effectGet, presetCall, openPicker, prefSave,
    removeSlot: (s) => removeSlot(s), clearAll: () => clearAll(), hasModgui: (s) => hasModgui(s), wantsModSkin: (s) => wantsModSkin(s), scheduleRender: () => scheduleRender() });

  // ---------- status chips (status.ts) and the WS event reducer (events.ts) ----------
  const { updateStats } = createStatus({ st, $, log, presetChanged, syncTransportSheet });
  const { applyEvent } = createEvents({
    st, log, wsSend, effectGet, scheduleRender: () => scheduleRender(), touchCard: (s) => touchCard(s), orderChanged: () => orderChanged(),
    postSkin: (s, msg) => postSkin(s, msg), updateStats, refreshGraph });
  const { connect, start: startConnection } = createConnection({ st, $, log, applyEvent });

  // ---------- rack: the cards, render loop, popup, drag-reorder (rack.ts) ----------
  const { cards, scheduleRender, saveOpen, removeSlot, clearAll, closePopup, touchCard, orderChanged, reorderSlots } = createRack({
    st, $, log, prefSave, effectRemove, effectBypass, effectPosition, effectImageUrl, railRO, scheduleRail, refreshGraph,
    openSlotMenu: (s) => openSlotMenu(s), hasSignalPorts: (s) => hasSignalPorts(s), wantsModSkin: (s) => wantsModSkin(s), buildSkin: (s) => buildSkin(s),
    buildParams: (s) => buildParams(s), postSkin: (s, msg) => postSkin(s, msg), skinMaxH: () => skinMaxH(), displaySlots: () => displaySlots(), jacks });

  // ---------- MOD GUI skins (modgui.ts) ----------
  const { hasModgui, wantsModSkin, postSkin, skinMaxH, buildSkin } = createModgui({ $, st, log, prefSave, effectBypass, effectParamSet, wsSend, touchCard });

  // ---------- parameter panel (params.ts) ----------
  const { buildParams } = createParams({ st, makeControl, makeProp, openFilePicker, scheduleRender, prefSave });

  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closePopup(); setLog(false); setGraph(false); closeSlotMenu(); closePicker(); closeFilePicker(); } });

  const views = createViews({ $ });

  // ---------- demo and router link (demo.ts, router-link.ts) ----------
  startDemo({ st, applyEvent, scheduleRender });
  const settings = createSettings({ st, $, log, effectList, effectGet, effectImageUrl });
  startRouterLink({ st, $, log, refreshPicker, prefLoad, prefSave, scheduleJacks: () => jacks.schedule(), onConfig: settings.onConfig });

  startConnection();
  views.restore();
})();

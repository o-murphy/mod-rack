// Adding a plugin and choosing a file: the plugin picker, the file chooser (GET /files/list, POST /files/upload/, then patch_set).
// createPickers({ ... }) -> { openPicker, closePicker, openFilePicker, closeFilePicker, refreshPicker }

// the dirs MOD knows how to list (webserver.FilesList); other fileTypes are skipped
export const KNOWN_FILETYPES = ["audioloop", "audiorecording", "audiosample", "audiotrack", "cabsim", "h2drumkit", "ir",
                                "midiclip", "midisong", "sf2", "sfz", "aidadspmodel", "nammodel", "easyspinprog"];
export const knownTypes = (f) => f.fileTypes.filter((t) => KNOWN_FILETYPES.includes(t));

// upload: the MOD file type for a file name (by extension, when this parameter accepts it), else the parameter's first type
export function uploadFileType(name, types) {
  const ext = (name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
  const byExt = { ".nam": "nammodel", ".aidax": "aidadspmodel", ".sf2": "sf2", ".sfz": "sfz" };
  return byExt[ext] && types.includes(byExt[ext]) ? byExt[ext] : types[0];
}

// Label and coordinates follow Rack._generate_label / GridLayoutManager.get_insertion_coords
// (append to the end of the chain: right of the last slot, same row).
const BASE_X = 150, BASE_Y = 100, X_STEP = 500, X_MIN_SPACING = 70;

export function labelFromUri(uri) {                       // PluginSlot._label_from_uri
  const path = uri.split("#")[0].replace(/\/+$/, "");
  return path.split("/").pop().replace(/[# -]/g, "_");
}
export function newLabel(uri, rand = Math.random) {       // Rack._generate_label
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let uid = "";
  for (let i = 0; i < 8; i++) uid += alphabet[Math.floor(rand() * alphabet.length)];
  return `${labelFromUri(uri)}_${uid}`;
}
export function appendCoords(list) {                      // list = slots in rack order
  if (list.length === 0) return [BASE_X, BASE_Y];
  const last = list[list.length - 1];
  return [last.x + X_STEP + X_MIN_SPACING, last.y];
}

export const catText = (e) => Array.isArray(e.category) ? e.category.join(", ") : (e.category || "");
// the picker list: search in name / brand / category; the plugins the router accepts first (allowed = Set of URIs or null), then by name
export function filterCatalog(catalog, q, allowed) {
  return catalog
    .filter((e) => !q || `${e.name} ${e.brand} ${catText(e)}`.toLowerCase().includes(q))
    .sort((a, b) => {
      const oa = allowed && !allowed.has(a.uri), ob = allowed && !allowed.has(b.uri);
      return (Number(oa) - Number(ob)) || a.name.localeCompare(b.name);
    });
}

export function createPickers({ st, $, log, apiGet, effectList, effectImageUrl, effectAdd, effectRemove, effectPatchSet,
                                orderedSlots, reorderSlots, scheduleRender, connect }) {
  // ---------- file chooser (GET /files/list, POST /files/upload/, then patch_set) ----------
  const fpick = $("filepick"), fpList = $("fp-list"), fpSearch = $("fp-search");
  let fpTarget = null, fpFiles = [];

  async function loadFiles() {
    const types = knownTypes(fpTarget.f);
    if (!types.length) { fpFiles = []; return; }
    try { fpFiles = (await apiGet("/files/list", { types: types.join(",") })).files || []; }
    catch (e) { log(`files/list: ${e.message}`); fpFiles = []; }
  }
  function renderFiles() {
    const q = fpSearch.value.trim().toLowerCase();
    fpList.innerHTML = "";
    const items = fpFiles.filter((x) => !q || `${x.dirname} ${x.basename}`.toLowerCase().includes(q));
    if (!items.length) { fpList.innerHTML = '<div class="empty">No files. Press “Upload”</div>'; return; }
    for (const x of items) {
      const row = document.createElement("div");
      row.className = "pk-item";
      row.innerHTML = '<div><div class="pk-name"></div><div class="pk-sub"></div></div>';
      row.querySelector(".pk-name").textContent = x.basename;
      row.querySelector(".pk-sub").textContent = x.dirname || "";
      if (x.fullname === fpTarget.f.value) row.style.outline = "2px solid var(--accent)";
      row.addEventListener("click", () => chooseFile(x.fullname));
      fpList.appendChild(row);
    }
  }
  async function openFilePicker(slot, f) {
    fpTarget = { slot, f };
    fpSearch.value = "";
    fpick.classList.add("show");
    fpList.innerHTML = '<div class="empty">Loading…</div>';
    await loadFiles();
    renderFiles();
  }
  function closeFilePicker() { fpick.classList.remove("show"); fpTarget = null; }
  function chooseFile(path) {
    const { slot, f } = fpTarget;
    f.value = path; slot.fileValues.set(f.uri, path);      // optimistic; MOD echoes patch_set
    effectPatchSet(slot.label, f.uri, path);
    log(`patch_set ${slot.label} ${path.split("/").pop()}`);
    closeFilePicker();
    scheduleRender();
  }
  async function uploadFile(file) {
    const types = knownTypes(fpTarget.f);
    const filetype = uploadFileType(file.name, types);
    if (!filetype) { log("no known file type for this parameter"); return; }
    try {
      const r = await fetch(`${st.base}/files/upload/`, {
        method: "POST", body: file,
        headers: { "X-Upload-Config": encodeURIComponent(JSON.stringify({ filename: file.name, filetype })) },
      });
      const j = await r.json();
      log(`upload ${file.name}: ok=${j.ok} -> ${j.result ? j.result.basename : "?"}`);
      if (j.ok && j.result) { await loadFiles(); renderFiles(); }
    } catch (e) { log(`upload failed: ${e.message}`); }
  }
  $("fp-upload").addEventListener("click", () => $("fp-input").click());
  $("fp-input").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f && fpTarget) uploadFile(f); });
  $("fp-close").addEventListener("click", closeFilePicker);
  fpSearch.addEventListener("input", renderFiles);


  // ---------- add plugin ----------
  const waitSlot = async (label, ms = 4000) => {
    for (let t0 = Date.now(); Date.now() - t0 < ms; ) { if (st.slots.has(label)) return st.slots.get(label); await new Promise((r) => setTimeout(r, 80)); }
    return null;
  };
  // put the freshly added slot next to `anchor` (positions are swapped among the existing ones)
  async function placeNear(label, anchorLabel, where) {
    if (!(await waitSlot(label))) return false;
    const list = orderedSlots();
    const from = list.findIndex((s) => s.label === label), a = list.findIndex((s) => s.label === anchorLabel);
    if (from < 0 || a < 0) return true;
    reorderSlots(list, from, where === "before" ? a : a + 1);
    return true;
  }
  async function addPlugin(uri) {
    const label = newLabel(uri);
    const [x, y] = appendCoords(orderedSlots());
    const target = st.pickTarget;
    closePicker();
    try {
      const res = await effectAdd(label, uri, x, y);
      if (target && res && res.valid !== false) {
        const ok = await placeNear(label, target.label, target.where === "before" ? "before" : "after");
        if (ok && target.where === "replace") { await effectRemove(target.label); log(`replace ${target.label} -> ${label}`); }
      }
      log(`add ${label}: valid=${res && res.valid} ${res && res.name ? res.name : ""}`);   // MOD then broadcasts `add` over WS
      // safety net: if the `add` event never arrived, resync by reconnecting (MOD replays all plugins)
      setTimeout(() => {
        if (res && res.valid !== false && !st.slots.has(label)) { log(`add ${label}: no event received, resyncing`); connect(); }
      }, 1500);
    } catch (e) { log(`add ${label} failed: ${e.message}`); }
  }

  const picker = $("picker"), pkList = $("pk-list"), pkSearch = $("pk-search");

  function renderPicker() {
    const q = pkSearch.value.trim().toLowerCase();
    pkList.innerHTML = "";
    if (!st.catalog) { pkList.innerHTML = '<div class="empty">Loading…</div>'; return; }
    const items = filterCatalog(st.catalog, q, st.allowed);
    if (items.length === 0) { pkList.innerHTML = '<div class="empty">Nothing found</div>'; return; }
    for (const e of items) {
      const row = document.createElement("div");
      row.className = "pk-item";
      row.innerHTML = '<img loading="lazy" alt=""><div><div class="pk-name"></div><div class="pk-sub"></div></div>';
      row.querySelector("img").src = effectImageUrl(e.uri);
      row.querySelector("img").onerror = (ev: Event) => { (ev.target as HTMLElement).style.visibility = "hidden"; };
      row.querySelector(".pk-name").textContent = e.name;
      row.querySelector(".pk-sub").textContent = [e.brand, catText(e)].filter(Boolean).join(" · ");
      if (st.allowed && !st.allowed.has(e.uri)) {            // the router would drop it right after adding
        row.classList.add("off");
        row.title = "Not in the router whitelist";
        row.insertAdjacentHTML("beforeend", '<span class="pk-tag">not whitelisted</span>');
      } else row.addEventListener("click", () => addPlugin(e.uri));
      pkList.appendChild(row);
    }
  }
  async function openPicker(target) {
    picker.classList.add("show");
    st.pickTarget = target && target.label ? target : null;
    pkSearch.value = "";
    renderPicker();
    if (!st.catalog) {
      try { st.catalog = await effectList(); }
      catch (e) { log(`effect/list: ${e.message}`); st.catalog = []; }
      renderPicker();
    }
    pkSearch.focus();
  }
  function closePicker() { picker.classList.remove("show"); st.pickTarget = null; }

  $("add").addEventListener("click", () => openPicker(null));

  $("pk-close").addEventListener("click", closePicker);
  pkSearch.addEventListener("input", renderPicker);

  const refreshPicker = () => { if (picker.classList.contains("show")) renderPicker(); };   // redraw if open (the router whitelist changed)

  return { openPicker, closePicker, openFilePicker, closeFilePicker, refreshPicker };
}

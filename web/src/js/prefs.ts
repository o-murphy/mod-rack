// View preferences in localStorage (keys "modrack.*"). Only arrays are read back: store scalars as [value].
export function prefLoad(key, dflt) {
  try { const v = JSON.parse(localStorage.getItem("modrack." + key)); return Array.isArray(v) ? v : dflt; }
  catch (e) { return dflt; }
}
export function prefSave(key, val) { try { localStorage.setItem("modrack." + key, JSON.stringify(val)); } catch (e) {} }

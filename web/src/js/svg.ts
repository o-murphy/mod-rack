// SVG element helper: sv("path", { d: "..." }, [children])

export const SVGNS = "http://www.w3.org/2000/svg";
export const sv = (tag, attrs = {}, kids = []) => { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); kids.forEach((c) => c && e.appendChild(c)); return e; };

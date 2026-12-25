// public/field-measure-labels.js — the measure editor's on-map labels, drawn as MapLibre markers (no glyph font needed, and
// they turn with the map). One label per edge and open line ("25ft 6in" along the line, above it) and one per facet (pitch
// over roof area at the centroid), the way Roofr's editor shows them (T1 side-by-side 2026-10-31). Text comes from
// ./field-labels.js (pure, tested); this file only owns the markers. "Show numbers" hides them through .r-hide-numbers.
import { edgeLabels, facetLabels } from './field-labels.js';

export function initLabels({ map, Marker }) {
  const marks = new Map(); // key -> { m, el, span }
  function ensure(key, kind, at) {
    let r = marks.get(key);
    if (r) return r;
    const el = document.createElement('div');
    el.className = `roofr-map-label roofr-map-label-${kind}`;
    const span = document.createElement('span');
    el.appendChild(span);
    // Position before addTo: a marker added without a lng/lat throws inside MapLibre's render loop (seen live 2026-10-31).
    const m = new Marker({ element: el, anchor: 'center', rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat(at);
    m.addTo(map);
    r = { m, el, span };
    marks.set(key, r);
    return r;
  }
  // edges: the computed facet edges; lines: open draft lines; rubber: the half-drawn segment { a, b } while the pointer moves.
  function update({ edges = [], facets = [], lines = [], rubber = null, units = 'ftin' } = {}) {
    const keep = new Set();
    const all = [...edges, ...lines.map((l) => ({ id: `line:${l.id}`, a: l.a, b: l.b, type: l.type })), ...(rubber && rubber.a && rubber.b ? [{ id: 'rubber', a: rubber.a, b: rubber.b }] : [])];
    for (const l of edgeLabels(all, { units })) {
      const key = `e:${l.id}`; keep.add(key);
      const r = ensure(key, 'edge', l.at);
      if (r.span.textContent !== l.text) r.span.textContent = l.text;
      if (r.el.dataset.type !== (l.type || '')) r.el.dataset.type = l.type || '';
      r.m.setLngLat(l.at).setRotation(l.rotation);
    }
    for (const l of facetLabels(facets)) {
      const key = `f:${l.id}`; keep.add(key);
      const r = ensure(key, 'facet', l.at);
      const text = l.lines.join('\n');
      if (r.span.textContent !== text) r.span.textContent = text;
      r.m.setLngLat(l.at);
    }
    for (const [key, r] of marks) if (!keep.has(key)) { r.m.remove(); marks.delete(key); }
  }
  return { update, clear: () => update(), count: () => marks.size };
}

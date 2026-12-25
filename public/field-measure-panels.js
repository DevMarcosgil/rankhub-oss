// public/field-measure-panels.js — the Facets list and the Totals/Waste tables of the roof measure page. They render from
// the page's element helpers only (no map, no fetch), so they live here and the editor module stays within its 600-line
// budget (est2 CI run on main ebe9f72 failed at 604 lines after the G6/G7 panels). test/measure-panels.pure.test.js runs
// them in Node on a stand-in DOM.
export function initPanels({ state, x, el, fmt, $ }) {
  function renderFacets(list, all) {
    const ol = $('measure-facets');
    if (!ol) return;
    if (!list.length) {
      ol.replaceChildren(el('li', { class: 'muted' }, all?.length ? 'No facets on this layer.' : x.read_only ? 'No facets.' : 'No facets yet. Press Draw facet and click each corner of one roof plane.'));
      return;
    }
    ol.replaceChildren(...list.map((f) => {
      const n = (all || list).findIndex((g) => g.id === f.id) + 1; // numbered as in the report, whatever layer is shown
      const li = el('li', { 'data-id': f.id, 'aria-current': String(f.id === state.selectedFacet) });
      const sel = el('select', { 'data-pitch': f.id, 'aria-label': `Facet ${n} pitch`, ...(x.read_only ? { disabled: '' } : {}) });
      for (let p = x.limits.pitch_min; p <= x.limits.pitch_max; p++) sel.append(el('option', { value: String(p), ...(p === f.pitch ? { selected: '' } : {}) }, `${p}/12`));
      li.append(el('strong', {}, `Facet ${n} `), el('span', { class: `roofr-badge roofr-badge-${f.pitch_source}` }, f.pitch_source), ' ', sel, ` ${fmt(f.area_sqft, 0)} sq ft`);
      // r13 Roofr #23: which building this facet is on (blank = Main); the report and CSV subtotal per structure.
      li.append(el('label', { class: 'r13-structure' }, 'Structure ', el('input', { 'data-structure': f.id, value: f.structure || '', placeholder: 'Main', maxlength: '40', size: '10', list: 'r13-structure-names', 'aria-label': `Facet ${n} structure`, ...(x.read_only ? { disabled: '' } : {}) })));
      if (f.lidar) li.append(el('small', { class: 'muted' }, f.lidar.reason ? ` · ${f.lidar.reason}` : ` · rms ${f.lidar.rms_ft} ft · ${f.lidar.points} pts`));
      if (!x.read_only) {
        const btn = (label, act) => el('button', { type: 'button', class: 'btn-ghost', 'data-act': act, 'data-id': f.id }, label);
        const lock = el('label', {}, el('input', { type: 'checkbox', 'data-lock': f.id, ...(f.pitch_locked ? { checked: '' } : {}) }), ' lock pitch');
        li.append(el('div', { class: 'row lane4-flags' },
          el('label', {}, el('input', { type: 'checkbox', 'data-dormer': f.id, ...(f.dormer ? { checked: '' } : {}) }), ' Dormer'),
          el('label', {}, el('input', { type: 'checkbox', 'data-two-story': f.id, ...(f.two_story ? { checked: '' } : {}) }), ' Two story'),
          el('label', {}, el('input', { type: 'checkbox', 'data-two-layer': f.id, ...(f.two_layer ? { checked: '' } : {}) }), ' Two layer')));
        // Roofr help center HC-08a: Delete pitch (back to 0/12) sits with the facet; hidden once the facet is 0/12
        li.append(el('div', { class: 'row' }, lock, ...(Number(f.pitch) > 0 ? [btn('Delete pitch', 'delete-pitch')] : []), btn('Duplicate', 'duplicate'), btn('Mirror', 'mirror'), btn('Turn left', 'turn-left'), btn('Turn right', 'turn-right'), btn('Delete', 'delete')));
      }
      return li;
    }));
  }
  function renderTotals(t) {
    const tb = $('measure-totals');
    if (tb) {
      tb.replaceChildren(
        ...x.measure_keys.map((k) => el('tr', {}, el('th', { scope: 'row' }, x.labels[k] || k), el('td', { class: 'num' }, fmt(t[k], k === 'area_sqft' ? 0 : 2)))),
        el('tr', {}, el('th', { scope: 'row' }, 'Predominant pitch'), el('td', { class: 'num' }, t.predominant_pitch || '—')),
      );
    }
    const wb = $('measure-waste');
    if (wb) {
      wb.replaceChildren(...t.waste.map((w) => el('tr', w.recommended ? { class: 'roofr-recommended' } : {},
        el('td', { class: 'num' }, `${w.pct} %`), el('td', { class: 'num' }, fmt(w.area_sqft, 0)), el('td', { class: 'num' }, fmt(w.squares, 2)), el('td', {}, w.recommended ? 'recommended' : ''))));
    }
  }
  return { renderFacets, renderTotals };
}

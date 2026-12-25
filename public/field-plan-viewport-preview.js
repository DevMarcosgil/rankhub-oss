import { areaSqft, depthQuantities, parseRatio, pathLengthFt } from './field-plan-math.js';
import { prepareViewportScales, resolveViewportScale, VIEWPORT_LIMITS } from './field-plan-viewports.js';

const empty = () => ({ feet: 0, sqft: 0, wall_sqft: 0, cuft: 0, marks: 0 });
const round = n => Math.round(n * 1000) / 1000;
const finite = Number.isFinite;
const errors = {
  'overlapping-regions': 'Regions cannot overlap or touch.',
  'invalid-region': 'Use two different corners inside the sheet and a valid scale.',
  'invalid-crop': 'This sheet does not have a usable coordinate frame.',
  'missing-or-invalid-default': 'Set a default sheet scale first.',
  'region-limit': 'A sheet can have up to 16 regions.',
};

// Fail closed rather than blocking the editor or presenting a partial total as complete.
export function previewTotals(page, regions, markups) {
  const prepared = prepareViewportScales({ ...page, viewport_scales: { version: 1, regions } });
  if (!prepared.ok) return prepared;
  if (markups.length > 2000) return { ok: false, reason: 'work-limit' };
  let work = 0;
  for (const m of markups) {
    const expected = (m.vertices_pt?.length ?? 0) + (m.attrs?.cutouts ?? []).reduce((n, h) => n + h.length, 0);
    work += 2 * expected ** 2 + (expected + 1) * (regions.length + 1);
    if (work > VIEWPORT_LIMITS.checks) return { ok: false, reason: 'work-limit' };
  }
  const totals = new Map([[null, empty()], ...regions.map(r => [r.id, empty()])]);
  const blocked = [];
  for (const m of markups) {
    const s = resolveViewportScale(prepared.context, m);
    if (s.scope === 'not_dimensional') continue;
    if (s.scope === 'unsupported') { blocked.push(m.id); continue; }
    const a = m.attrs || {};
    const feet = m.type === 'length' ? pathLengthFt(m.vertices_pt, s.ft_per_pt, a) : 0;
    const sqft = m.type === 'area' ? areaSqft(m.vertices_pt, s.ft_per_pt, a.cutouts, a.slope) : 0;
    if (![feet, sqft].every(n => finite(n) && n >= 0 && n <= 999999999.999)) {
      blocked.push(m.id);
      continue;
    }
    const depth = depthQuantities(m.type, round(feet), round(sqft), a.depth);
    const t = totals.get(s.region_id);
    t.feet += round(feet); t.sqft += round(sqft);
    t.wall_sqft += depth.wall_area_sqft ?? 0; t.cuft += depth.volume_cuft ?? 0;
    t.marks++;
  }
  return { ok: true, totals, blocked };
}

const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
const describe = t => t ? [`${format.format(t.feet)} ft`, `${format.format(t.sqft)} sq ft`,
  ...(t.wall_sqft ? [`${format.format(t.wall_sqft)} wall sq ft`] : []),
  ...(t.cuft ? [`${format.format(t.cuft)} cu ft`] : [])].join(' · ') : 'Totals unavailable';
const rectangle = ([x0,y0], [x1,y1]) => [Math.min(x0,x1), Math.min(y0,y1), Math.max(x0,x1), Math.max(y0,y1)];

export function mountViewportPreview({ root, toggle, sheet, markups, revision, blocked, redraw, onOpen }) {
  const get = id => root.querySelector(`[data-vp="${id}"]`);
  const coords = [...root.querySelectorAll('[data-vp-coordinate]')];
  let open = false, picking = false, first = null, edit = null, key, serial = 0, regions = [];
  const msg = value => { get('status').textContent = value; };
  const frame = () => { const pg = sheet(); return JSON.stringify([pg?.id, pg?.status, pg?.crop_box, pg?.rotation, pg?.scale?.ft_per_pt, revision()]); };
  const clearForm = () => {
    edit = null; picking = false; first = null;
    get('pick').setAttribute('aria-pressed', 'false');
    for (const field of [...coords, get('name'), get('ratio')]) field.value = '';
    get('apply').textContent = 'Add to preview';
  };
  function drawSummary() {
    const pg = sheet();
    const result = previewTotals(pg, regions, markups());
    const list = get('list');
    list.replaceChildren();
    const row = (name, values) => {
      const li = document.createElement('li');
      li.append(`${name}: ${describe(values)}`);
      list.append(li);
      return li;
    };
    row('Outside regions', result.totals?.get(null));
    for (const r of regions) {
      const li = row(`${r.name} (${r.ratio})`, result.totals?.get(r.id));
      for (const label of ['Edit', 'Remove']) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'plan-btn'; b.textContent = label;
        b.setAttribute('aria-label', `${label} region ${r.name}`);
        b.addEventListener('click', () => {
          if (!sync()) return;
          if (label === 'Remove') {
            regions = regions.filter(x => x.id !== r.id);
            if (edit === r.id) clearForm();
            drawSummary(); redraw(); get('name').focus();
          } else {
            clearForm(); edit = r.id;
            get('name').value = r.name; get('ratio').value = r.ratio;
            r.bbox_pt.forEach((v,i) => { coords[i].value = v; });
            get('apply').textContent = 'Update preview';
            get('name').focus();
          }
        });
        li.append(' ', b);
      }
    }
    get('coverage').textContent = !result.ok ? 'Preview totals unavailable for this sheet.'
      : result.blocked.length ? `Partial totals. ${result.blocked.length} measurement(s) cross an edge or could not be verified and were excluded.`
      : 'Length and area totals cover all supported marks on this sheet, including hidden layers. Counts and angles are unchanged.';
  }
  function close(focus = false) {
    if (!open) return false;
    open = false; regions = []; clearForm(); root.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (focus) toggle.focus();
    redraw();
    return true;
  }
  function sync() {
    const pg = sheet();
    const ready = Boolean(pg?.status === 'ready' && pg.raster_px_per_pt > 0 && Array.isArray(pg.crop_box) && pg.scale?.ft_per_pt > 0);
    toggle.disabled = !ready || blocked();
    if (!open) return false;
    if (!ready || blocked() || key !== frame()) { close(); return false; }
    return true;
  }
  toggle.addEventListener('click', () => {
    if (open) return close(true);
    if (toggle.disabled) return;
    onOpen();
    open = true; key = frame(); root.hidden = false; clearForm(); msg('');
    toggle.setAttribute('aria-expanded', 'true'); drawSummary(); get('name').focus(); redraw();
  });
  get('close').addEventListener('click', () => close(true));
  get('pick').addEventListener('click', () => {
    if (!sync()) return;
    picking = !picking; first = null;
    get('pick').setAttribute('aria-pressed', String(picking));
    msg(picking ? 'Tap the first corner on the sheet.' : 'Corner selection canceled.');
  });
  get('apply').addEventListener('click', () => {
    if (!sync()) return;
    const raw = coords.map(c => c.value.trim());
    if (!raw.every(s => s && finite(Number(s)))) { msg('Enter four coordinates or pick two corners on the sheet.'); return; }
    let scale;
    const ratio = get('ratio').value.trim();
    try { scale = parseRatio(ratio); }
    catch { msg('Enter a scale such as 1/8 in = 1 ft or 1:100.'); return; }
    const [x0,y0,x1,y1] = raw.map(Number);
    const next = { id: edit || `v${serial + 1}`, name: get('name').value.trim() || `Region ${serial + 1}`,
      bbox_pt: rectangle([x0,y0], [x1,y1]), ft_per_pt: scale.ft_per_pt, ratio };
    const changed = edit ? regions.map(r => r.id === edit ? next : r) : [...regions, next];
    const valid = prepareViewportScales({ ...sheet(), viewport_scales: { version: 1, regions: changed } });
    if (!valid.ok) { msg(errors[valid.reason] || 'Could not preview this region.'); return; }
    if (!edit) serial++;
    regions = changed; clearForm(); drawSummary(); msg('Preview updated. Nothing was saved.'); redraw();
  });
  return {
    close, sync,
    tap(rawPt) {
      if (!sync() || !picking) return false;
      const [x0,y0,x1,y1] = sheet().crop_box;
      if (!rawPt || !rawPt.every(finite) || rawPt[0] < 0 || rawPt[1] < 0 || rawPt[0] > x1-x0 || rawPt[1] > y1-y0) {
        msg('Pick a point inside the sheet.'); return true;
      }
      if (!first) { first = rawPt; msg('Tap the opposite corner.'); }
      else {
        rectangle(first,rawPt).forEach((v,i) => { coords[i].value = round(v); });
        picking = false; first = null; get('pick').setAttribute('aria-pressed', 'false');
        msg('Corners set. Add the region to the preview.'); get('apply').focus();
      }
      redraw();
      return true;
    },
    draw(ctx, { toScreen }) {
      if (!open) return;
      ctx.save(); ctx.strokeStyle = '#1d4ed8'; ctx.fillStyle = '#1d4ed81f'; ctx.lineWidth = 2;
      ctx.setLineDash([6,4]);
      for (const { bbox_pt: [l,b,r,t] } of regions) {
        ctx.beginPath();
        for (const [i,p] of [[l,b],[r,b],[r,t],[l,t]].map(toScreen).entries()) {
          if (i) ctx.lineTo(...p); else ctx.moveTo(...p);
        }
        ctx.closePath(); ctx.fill(); ctx.stroke();
      }
      if (first) { ctx.beginPath(); ctx.arc(...toScreen(first),4,0,2*Math.PI); ctx.stroke(); }
      ctx.restore();
    },
  };
}

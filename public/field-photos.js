// Field photos pages (Feed recap toggle, Photos grid select mode and bulk actions). Calls the REST routes in
// src/routes/field-photos.js with the CSRF header, the same token app.js reads from the page meta.
(() => {
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  async function call(method, url, body) {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'accept': 'application/json', 'X-CSRF-Token': csrf() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    if (!res.ok) throw new Error((json && (json.message || json.error)) || `Request failed (${res.status})`);
    return json;
  }

  // Feed: Email recap opt-in.
  const recap = document.getElementById('recap-toggle');
  if (recap) {
    recap.addEventListener('change', async () => {
      const msg = document.getElementById('recap-msg');
      try {
        await call('POST', `/api/v1/field/recap?project=${recap.dataset.project}`, { on: recap.checked });
        if (msg) msg.textContent = recap.checked ? 'Daily recap on.' : 'Daily recap off.';
      } catch (e) { recap.checked = !recap.checked; if (msg) msg.textContent = e.message; }
    });
  }

  // r11 photos (BQ-13): the job's Camera auto-filing radius (jobs.edit).
  document.querySelectorAll('[data-geofence-form]').forEach((form) => {
    const msg = form.querySelector('[data-geofence-msg]');
    const save = async (radius) => {
      const p = new URLSearchParams(location.search).get('project') || document.getElementById('ph-root')?.dataset.project || '';
      try {
        const out = await call('POST', `/api/v1/field/photos/geofence?project=${encodeURIComponent(p)}`, { job_id: form.dataset.job, radius_m: radius });
        form.querySelector('[name="radius_m"]').value = out.radius_m;
        if (msg) msg.textContent = `Saved: ${out.radius_m} m${out.default ? ' (default)' : ''}.`;
      } catch (e) { if (msg) msg.textContent = e.message; }
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); save(form.querySelector('[name="radius_m"]').value); });
    form.querySelector('[data-geofence-reset]')?.addEventListener('click', () => save(''));
  });

  // r11 photos (BQ-31): the photo map. MapLibre (vendored ESM, /static/vendor) is loaded only when the map panel is
  // open; KyFromAbove imagery comes through our own tile proxy (/field/imagery, z15..z21, same as Measure). Dots are
  // the photos' stored GPS; a tap opens the photo. Outside Kentucky the imagery is blank but the dots still show.
  const mapPanel = document.querySelector('[data-ph-map-panel]');
  const mapEl = document.getElementById('ph-map');
  if (mapPanel && mapEl) {
    let started = false;
    const token = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
    const startMap = async () => {
      if (started) return; started = true;
      let data = { points: [] };
      try { data = JSON.parse(document.getElementById('ph-map-data').textContent || '{}'); } catch { /* no data */ }
      const pts = (data.points || []).filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng));
      if (!pts.length) return;
      const note = document.querySelector('[data-ph-map-msg]');
      try {
        if (!document.querySelector('link[href="/static/vendor/maplibre-gl.css"]')) {
          const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '/static/vendor/maplibre-gl.css'; document.head.appendChild(css);
        }
        const mod = await import('/static/vendor/maplibre-gl.mjs');
        const center = data.job ? [data.job.lng, data.job.lat] : [pts[0].lng, pts[0].lat];
        const map = new mod.Map({
          container: mapEl, center, zoom: 18, minZoom: 3, maxZoom: 21, attributionControl: { compact: true },
          style: { version: 8, sources: { kyfromabove: { type: 'raster', tiles: [location.origin + '/field/imagery/{z}/{x}/{y}.jpg'], tileSize: 256, minzoom: 15, maxzoom: 21, attribution: 'Imagery: KyFromAbove' } },
            layers: [{ id: 'bg', type: 'background', paint: { 'background-color': token('--paper', '#f4f5f7') } }, { id: 'kyfromabove', type: 'raster', source: 'kyfromabove' }] },
        });
        map.on('error', () => { if (note && !note.dataset.down) { note.dataset.down = '1'; note.textContent += ' Imagery is not available here; the dots still show where each photo was taken.'; } });
        map.on('load', () => {
          const features = pts.map(p => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: { id: p.id, caption: p.caption || `Photo ${p.id}` } }));
          map.addSource('ph-points', { type: 'geojson', data: { type: 'FeatureCollection', features } });
          if (data.job) {
            map.addSource('ph-job', { type: 'geojson', data: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [data.job.lng, data.job.lat] }, properties: {} }] } });
            map.addLayer({ id: 'ph-job', type: 'circle', source: 'ph-job', paint: { 'circle-radius': 7, 'circle-color': token('--surface', '#ffffff'), 'circle-stroke-color': token('--ink', '#17191e'), 'circle-stroke-width': 3 } });
          }
          map.addLayer({ id: 'ph-points', type: 'circle', source: 'ph-points', paint: { 'circle-radius': 7, 'circle-color': token('--accent', '#0f6b5c'), 'circle-stroke-color': token('--surface', '#ffffff'), 'circle-stroke-width': 2 } });
          map.on('click', 'ph-points', (ev) => {
            const f = ev.features && ev.features[0]; if (!f) return;
            const box = document.createElement('div'); const a = document.createElement('a');
            a.href = `/field/photo?project=${encodeURIComponent(data.project)}&id=${encodeURIComponent(f.properties.id)}`; a.textContent = f.properties.caption;
            box.appendChild(a);
            new mod.Popup({ closeButton: true }).setLngLat(f.geometry.coordinates).setDOMContent(box).addTo(map);
          });
          map.on('mouseenter', 'ph-points', () => { map.getCanvas().style.cursor = 'pointer'; });
          map.on('mouseleave', 'ph-points', () => { map.getCanvas().style.cursor = ''; });
          const all = pts.map(p => [p.lng, p.lat]).concat(data.job ? [[data.job.lng, data.job.lat]] : []);
          const lng = all.map(c => c[0]); const lat = all.map(c => c[1]);
          if (all.length > 1) map.fitBounds([[Math.min(...lng), Math.min(...lat)], [Math.max(...lng), Math.max(...lat)]], { padding: 40, maxZoom: 20, duration: 0 });
        });
      } catch (e) { started = false; if (note) note.textContent = `The map could not load (${e.message}). The table below lists every location.`; }
    };
    if (mapPanel.open) startMap();
    mapPanel.addEventListener('toggle', () => { if (mapPanel.open) startMap(); });
  }

  // Photos grid.
  const root = document.getElementById('ph-root');
  if (!root) return;
  const project = root.dataset.project;
  const P = `project=${encodeURIComponent(project)}`;
  const bar = document.getElementById('ph-bar');
  const msg = document.getElementById('ph-msg');
  const toggle = document.getElementById('ph-select-toggle');
  const boxes = () => [...root.querySelectorAll('.ph-sel')];
  let order = []; // click order, so "make pair" knows which photo was picked first
  const selected = () => {
    const on = new Set(boxes().filter(b => b.checked).map(b => Number(b.value)));
    order = order.filter(id => on.has(id));
    for (const id of on) if (!order.includes(id)) order.push(id);
    return [...order];
  };
  const say = (t) => { if (msg) msg.textContent = t; };
  let selecting = false;
  function refresh() {
    const n = selected().length;
    document.getElementById('ph-count').textContent = String(n);
    root.querySelectorAll('.ph-cell').forEach(c => c.classList.toggle('selected', c.querySelector('.ph-sel').checked));
  }
  toggle?.addEventListener('click', () => {
    selecting = !selecting;
    root.classList.toggle('selecting', selecting);
    bar.hidden = !selecting;
    toggle.textContent = selecting ? 'Done' : 'Select';
    if (!selecting) boxes().forEach(b => { b.checked = false; });
    refresh();
  });
  // In select mode a tap on a cell toggles its checkbox instead of following the Open link.
  root.addEventListener('click', (e) => {
    const cell = e.target.closest('.ph-cell');
    if (!cell || !selecting) return;
    if (e.target.closest('.ph-open')) e.preventDefault();
    const box = cell.querySelector('.ph-sel');
    if (e.target !== box) { e.preventDefault(); box.checked = !box.checked; }
    refresh();
  });

  const actions = {
    async tag() {
      const ids = selected();
      let tagId = document.getElementById('ph-tag').value;
      const fresh = document.getElementById('ph-newtag').value.trim();
      if (fresh) tagId = (await call('POST', `/api/v1/field/tags?${P}`, { name: fresh })).id;
      if (!tagId) throw new Error('Pick a tag or type a new one.');
      await call('POST', `/api/v1/field/photos/tag?${P}`, { ids, tag_ids: [tagId] });
    },
    async move() {
      const job = document.getElementById('ph-move').value;
      if (!job) throw new Error('Pick a job.');
      await call('POST', `/api/v1/field/photos/move?${P}`, { ids: selected(), job_id: job });
    },
    async trash() {
      if (!confirm(`Move ${selected().length} photo(s) to the trash? You can restore them for 30 days.`)) return false;
      for (const id of selected()) await call('DELETE', `/api/v1/field/photos/${id}?${P}`);
    },
    async restore() { for (const id of selected()) await call('POST', `/api/v1/field/photos/${id}/restore?${P}`, {}); },
    async pair() {
      const ids = selected();
      if (ids.length !== 2) throw new Error('Pick exactly two photos: the before first, then the after.');
      await call('POST', `/api/v1/field/photos/pair?${P}`, { ids, job_id: root.dataset.job || undefined });
    },
    async gallery() {
      const out = await call('POST', `/api/v1/field/share-links?${P}`, { kind: 'gallery', photo_ids: selected(), job_id: root.dataset.job || undefined });
      const link = out.token ? `${location.origin}/g/${out.token}` : '';
      say(link ? `Gallery link: ${link}` : 'Gallery created.');
      return false;
    },
    async download() {
      // No zip without a dependency: one download per original, one after another.
      for (const id of selected()) {
        const a = document.createElement('a');
        a.href = `/api/v1/field/photos/${id}/original?${P}`; a.download = ''; a.hidden = true;
        document.body.appendChild(a); a.click(); a.remove();
        await new Promise(r => setTimeout(r, 700));
      }
      say('Downloads started.');
      return false;
    },
  };
  bar?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (!selected().length) { say('Select at least one photo.'); return; }
    btn.disabled = true; say('Working...');
    try { if ((await actions[btn.dataset.act]()) !== false) location.reload(); }
    catch (err) { say(err.message); }
    finally { btn.disabled = false; }
  });
  root.addEventListener('click', async (e) => {
    const rm = e.target.closest('[data-remove-pair]');
    if (!rm) return;
    try { await call('DELETE', `/api/v1/field/pairs/${rm.dataset.removePair}?${P}`); location.reload(); } catch (err) { say(err.message); }
  });
})();

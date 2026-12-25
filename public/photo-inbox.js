// Photo Inbox page (views/tools/field-photo-inbox.ejs). Select photos (tap, Shift-click range, a whole day, all shown),
// pick a job (search, GPS suggestions, recent jobs), File: POST /api/v1/field/photos/move. Upload: many files or a whole
// folder into one inbox folder, three at a time, each re-drawn at High (1920 px, EXIF time and GPS read first by
// photo-exif.js) or sent as the original file. GPS suggestions use RankHubCameraCore.geofenceMatch, the same circles
// the Camera auto-files with. Calls carry the CSRF header the app reads from the page meta.
(() => {
  const root = document.getElementById('pi-root');
  if (!root) return;
  const Core = window.RankHubCameraCore; const Exif = window.RankHubPhotoExif;
  const project = root.dataset.project; const P = `project=${encodeURIComponent(project)}`;
  const canFile = root.dataset.canFile === '1';
  const $ = (sel, el = root) => el.querySelector(sel);
  const $$ = (sel, el = root) => [...el.querySelectorAll(sel)];
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  async function call(method, url, body) {
    const res = await fetch(url, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json', 'X-CSRF-Token': csrf() }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null; try { json = await res.json(); } catch { /* none */ }
    if (!res.ok) throw new Error((json && (json.message || json.error)) || `Request failed (${res.status})`);
    return json;
  }
  let jobs = [];
  try { jobs = JSON.parse(document.getElementById('pi-jobs').textContent || '[]'); } catch { jobs = []; }
  const jobById = new Map(jobs.map(j => [String(j.id), j]));
  const jobLabel = j => `${j.job_code}${j.customer_name ? ` · ${j.customer_name}` : ''}`;

  // ---------- GPS suggestion per tile ----------
  function suggestFor(tile) {
    if (!Core || tile.dataset.lat == null || tile.dataset.lat === '') return null;
    const m = Core.geofenceMatch(jobs, { lat: Number(tile.dataset.lat), lng: Number(tile.dataset.lng) }, { defaultRadius: 150 });
    return m.state === 'one' ? m.job : null;
  }
  function decorate(tile) {
    const j = suggestFor(tile); const el = tile.querySelector('[data-pi-sug]');
    if (j) { tile.dataset.sug = String(j.id); if (el) { el.textContent = `📍 ${j.job_code}`; el.hidden = false; el.title = `Taken at ${jobLabel(j)}`; } }
  }
  $$('.pi-tile').forEach(decorate);

  // ---------- selection ----------
  const selected = new Set(); let anchor = null;
  const tiles = () => $$('.pi-tile:not(.filing)');
  const bar = $('[data-pi-bar]', document); const countEl = $('[data-pi-count]', document); const msg = $('[data-pi-msg]', document);
  const say = t => { if (msg) msg.textContent = t || ''; };
  function setSel(tile, on) {
    const id = tile.dataset.id; if (!id) return;
    if (on) selected.add(id); else selected.delete(id);
    tile.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  function refresh() {
    for (const id of [...selected]) if (!root.querySelector(`.pi-tile[data-id="${id}"]`)) selected.delete(id);
    countEl.textContent = String(selected.size);
    bar.hidden = selected.size === 0;
    $$('.pi-day').forEach(sec => {
      const ts = $$('.pi-tile', sec); const n = ts.filter(t => selected.has(t.dataset.id)).length;
      const box = $('[data-pi-day]', sec); if (!box) return;
      box.checked = ts.length > 0 && n === ts.length; box.indeterminate = n > 0 && n < ts.length;
      const c = $('[data-pi-day-count]', sec); if (c) c.textContent = n ? `${n} of ${ts.length}` : String(ts.length);
    });
    updatePicker();
    const fileBtn = $('[data-pi-file]', document); if (fileBtn) fileBtn.disabled = !(selected.size && chosen);
  }
  function clearSel() { for (const t of tiles()) setSel(t, false); selected.clear(); anchor = null; refresh(); }
  root.addEventListener('click', (e) => {
    if (e.target.closest('.pi-open')) return; // opening a photo is a plain link
    const tile = e.target.closest('.pi-tile'); if (!tile || tile.classList.contains('filing') || tile.classList.contains('uploading')) return;
    e.preventDefault();
    const list = tiles();
    if (e.shiftKey && anchor && list.includes(anchor)) {
      const a = list.indexOf(anchor); const b = list.indexOf(tile);
      const on = !selected.has(tile.dataset.id) || selected.has(anchor.dataset.id);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) setSel(list[i], on);
    } else { setSel(tile, !selected.has(tile.dataset.id)); anchor = tile; }
    refresh();
  });
  root.addEventListener('keydown', (e) => {
    const tile = e.target.closest?.('.pi-tile');
    if (tile && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); tile.click(); }
  });
  root.addEventListener('change', (e) => {
    const box = e.target.closest('[data-pi-day]'); if (!box) return;
    $$('.pi-tile', box.closest('.pi-day')).forEach(t => { if (!t.classList.contains('filing')) setSel(t, box.checked); });
    refresh();
  });
  $('[data-pi-all]')?.addEventListener('click', () => { tiles().forEach(t => setSel(t, true)); refresh(); });
  $('[data-pi-clear]', document)?.addEventListener('click', clearSel);
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (e.key === 'Escape' && !typing && selected.size) clearSel();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && !typing) { e.preventDefault(); tiles().forEach(t => setSel(t, true)); refresh(); }
    if (e.key.toLowerCase() === 'j' && !typing && selected.size) { e.preventDefault(); input?.focus(); }
  });

  // ---------- job picker ----------
  const input = $('[data-pi-job-in]', document); const listEl = $('[data-pi-job-list]', document);
  let chosen = null; let active = -1; let options = [];
  const RECENT_KEY = `rh.pi.recent.${project}`;
  const recent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter(id => jobById.has(String(id))); } catch { return []; } };
  const remember = (id) => { try { localStorage.setItem(RECENT_KEY, JSON.stringify([String(id), ...recent().filter(x => String(x) !== String(id))].slice(0, 6))); } catch { /* private mode */ } };
  function suggestionsForSelection() {
    const counts = new Map();
    for (const id of selected) { const t = root.querySelector(`.pi-tile[data-id="${id}"]`); const s = t?.dataset.sug; if (s) counts.set(s, (counts.get(s) || 0) + 1); }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ job: jobById.get(id), n })).filter(x => x.job);
  }
  function render() {
    if (!listEl) return;
    const qv = (input.value || '').trim().toLowerCase();
    const sections = [];
    if (!qv || chosen && input.value === jobLabel(chosen)) {
      const sug = suggestionsForSelection();
      if (sug.length) sections.push(['Taken at (GPS)', sug.map(x => ({ job: x.job, note: `${x.n} of ${selected.size} selected photo${x.n === 1 ? '' : 's'} taken here` }))]);
      const rec = recent().map(id => jobById.get(String(id))).filter(Boolean);
      if (rec.length) sections.push(['Recent', rec.map(job => ({ job }))]);
      sections.push(['All open jobs', jobs.slice(0, 60).map(job => ({ job }))]);
    } else {
      const words = qv.split(/\s+/);
      const hit = jobs.filter(j => { const hay = `${j.job_code} ${j.customer_name} ${j.address}`.toLowerCase(); return words.every(w => hay.includes(w)); });
      sections.push([hit.length ? `${hit.length} match${hit.length === 1 ? '' : 'es'}` : 'No job matches', hit.slice(0, 80).map(job => ({ job }))]);
    }
    listEl.textContent = ''; options = [];
    const seen = new Set();
    for (const [title, rows] of sections) {
      const head = document.createElement('li'); head.className = 'pi-sec'; head.setAttribute('role', 'presentation'); head.textContent = title; listEl.appendChild(head);
      for (const r of rows) {
        const key = `${title}|${r.job.id}`; if (seen.has(key)) continue; seen.add(key);
        const li = document.createElement('li'); li.setAttribute('role', 'option'); li.id = `pi-opt-${options.length}`; li.dataset.job = String(r.job.id);
        const top = document.createElement('span'); top.textContent = jobLabel(r.job);
        const sub = document.createElement('span'); sub.className = 'sub'; sub.textContent = r.note || r.job.address || r.job.status || '';
        li.append(top, sub); listEl.appendChild(li); options.push(li);
      }
    }
    if (!jobs.length) { const li = document.createElement('li'); li.className = 'pi-sec'; li.textContent = 'No open jobs. Make a job first on the Job Board.'; listEl.appendChild(li); }
    active = -1;
  }
  function open() { if (!listEl) return; render(); listEl.hidden = false; input.setAttribute('aria-expanded', 'true'); }
  function close() { if (!listEl) return; listEl.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
  function choose(id) {
    chosen = jobById.get(String(id)) || null;
    input.value = chosen ? jobLabel(chosen) : '';
    close(); refresh();
    $('[data-pi-file]', document)?.focus();
  }
  function move(d) {
    if (!options.length) return;
    active = (active + d + options.length) % options.length;
    options.forEach((o, i) => o.setAttribute('aria-selected', i === active ? 'true' : 'false'));
    input.setAttribute('aria-activedescendant', options[active].id); options[active].scrollIntoView({ block: 'nearest' });
  }
  function updatePicker() {
    if (!input) return;
    // Exactly one suggested job across the whole selection and nothing typed yet: pre-pick it (the person still presses File).
    if (!chosen && !input.value && selected.size) { const s = suggestionsForSelection(); if (s.length === 1 && s[0].n === selected.size) { chosen = s[0].job; input.value = jobLabel(chosen); } }
    if (!listEl.hidden) render();
  }
  if (input) {
    input.addEventListener('focus', open);
    input.addEventListener('input', () => { chosen = null; open(); refresh(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (listEl.hidden) open(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); if (active >= 0) choose(options[active].dataset.job); else if (options.length === 1) choose(options[0].dataset.job); else if (chosen) fileSelected(); }
      else if (e.key === 'Escape') { close(); }
    });
    listEl.addEventListener('mousedown', (e) => { const li = e.target.closest('[role="option"]'); if (li) { e.preventDefault(); choose(li.dataset.job); } });
    document.addEventListener('click', (e) => { if (!e.target.closest('[data-pi-picker]')) close(); });
  }

  // ---------- filing ----------
  const toast = $('[data-pi-toast]', document); let toastTimer = null;
  function showToast(parts) {
    toast.textContent = ''; parts.forEach(p => toast.append(p)); toast.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.hidden = true; }, 12000);
  }
  async function moveIds(ids, jobId, stage) {
    let moved = 0;
    for (let i = 0; i < ids.length; i += 500) moved += (await call('POST', `/api/v1/field/photos/move?${P}`, { ids: ids.slice(i, i + 500), job_id: jobId, ...(stage ? { stage } : {}) })).moved;
    return moved;
  }
  function bumpUnfiled(d) { const el = $('[data-pi-unfiled]', document); if (el) el.textContent = String(Math.max(0, Number(el.textContent || 0) + d)); }
  function dropEmptyDays() { $$('.pi-day').forEach(sec => { if (!$('.pi-tile', sec)) sec.remove(); }); if (!$('.pi-tile')) { const e = $('[data-pi-empty]'); if (e) e.hidden = false; } }
  async function fileSelected() {
    if (!canFile || !chosen || !selected.size) return;
    const ids = [...selected]; const job = chosen; const stage = $('[data-pi-stage]', document)?.value || '';
    const els = ids.map(id => root.querySelector(`.pi-tile[data-id="${id}"]`)).filter(Boolean);
    els.forEach(t => t.classList.add('filing'));
    const btn = $('[data-pi-file]', document); btn.disabled = true; say(`Filing ${ids.length} photo${ids.length === 1 ? '' : 's'} to ${job.job_code}...`);
    try {
      const moved = await moveIds(ids, job.id, stage);
      remember(job.id);
      els.forEach(t => t.remove()); selected.clear(); anchor = null; dropEmptyDays(); bumpUnfiled(-ids.length);
      chosen = null; input.value = ''; say(''); refresh();
      const undo = document.createElement('button'); undo.type = 'button'; undo.textContent = 'Undo';
      undo.addEventListener('click', async () => {
        undo.disabled = true;
        try { await moveIds(ids, 'none'); location.reload(); } catch (e) { showToast([`Undo failed: ${e.message}`]); }
      });
      const link = document.createElement('a'); link.href = `/field/photos?${P}&job=${job.id}`; link.textContent = 'Open job photos';
      showToast([`${moved} photo${moved === 1 ? '' : 's'} filed to ${jobLabel(job)}.`, undo, link]);
    } catch (e) {
      els.forEach(t => t.classList.remove('filing')); say(e.message);
    } finally { refresh(); }
  }
  $('[data-pi-file]', document)?.addEventListener('click', fileSelected);

  // ---------- tiles built in the browser (uploads, Load older) ----------
  const dayLabel = (day) => (day === 'Undated' ? 'No date' : new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }));
  const dayOf = (iso) => { if (!iso) return 'Undated'; const d = new Date(iso); if (Number.isNaN(d.getTime())) return 'Undated'; return d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); };
  function daySection(day) {
    let sec = root.querySelector(`.pi-day[data-day="${day}"]`);
    if (sec) return sec;
    sec = document.createElement('section'); sec.className = 'pi-day'; sec.dataset.day = day;
    const h = document.createElement('h3'); h.className = 'pi-day-head';
    const lab = document.createElement('label'); const box = document.createElement('input'); box.type = 'checkbox'; box.setAttribute('data-pi-day', ''); box.setAttribute('aria-label', `Select every photo from ${day}`);
    const span = document.createElement('span'); span.textContent = dayLabel(day); lab.append(box, ' ', span);
    const chip = document.createElement('span'); chip.className = 'chip'; chip.setAttribute('data-pi-day-count', ''); chip.textContent = '0';
    h.append(lab, ' ', chip);
    const grid = document.createElement('div'); grid.className = 'pi-grid';
    sec.append(h, grid);
    const days = $('[data-pi-days]');
    // newest day first, "No date" last
    const after = day === 'Undated' ? null : [...days.children].find(s => s.dataset.day === 'Undated' || s.dataset.day < day);
    if (after) days.insertBefore(sec, after); else days.appendChild(sec);
    const e = $('[data-pi-empty]'); if (e) e.hidden = true;
    return sec;
  }
  function tileFor(p) {
    const t = document.createElement('div'); t.className = 'pi-tile'; t.dataset.id = String(p.id);
    t.setAttribute('role', 'checkbox'); t.setAttribute('aria-checked', 'false'); t.tabIndex = 0; t.setAttribute('aria-label', p.original_name || `Photo ${p.id}`);
    if (p.lat != null && p.lng != null) { t.dataset.lat = String(p.lat); t.dataset.lng = String(p.lng); }
    if (p.has_thumb) { const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = p.thumb_url; t.appendChild(img); }
    else { const s = document.createElement('span'); s.className = 'pi-nothumb'; s.textContent = p.kind || 'photo'; t.appendChild(s); }
    const c = document.createElement('span'); c.className = 'pi-check'; c.setAttribute('aria-hidden', 'true'); t.appendChild(c);
    if (p.kind === 'video') { const b = document.createElement('span'); b.className = 'pi-badge'; b.textContent = 'video'; t.appendChild(b); }
    const sg = document.createElement('span'); sg.className = 'pi-sug'; sg.setAttribute('data-pi-sug', ''); sg.hidden = true; t.appendChild(sg);
    const a = document.createElement('a'); a.className = 'pi-open'; a.href = `/field/photo?${P}&id=${p.id}&from=inbox`; a.textContent = '⤢'; a.title = 'Open'; a.setAttribute('aria-label', `Open photo ${p.id}`); t.appendChild(a);
    decorate(t);
    return t;
  }
  function addTile(p, { top = false } = {}) {
    if (root.querySelector(`.pi-tile[data-id="${p.id}"]`)) return;
    const day = p.day || dayOf(p.taken_at);
    const grid = $('.pi-grid', daySection(day));
    const t = tileFor(p);
    if (top) grid.prepend(t); else grid.appendChild(t);
  }

  // Load older (cursor paging).
  const more = $('[data-pi-more]');
  more?.addEventListener('click', async () => {
    more.disabled = true;
    try {
      const qs = new URLSearchParams({ project, cursor: root.dataset.next, ...(root.dataset.folder ? { folder: root.dataset.folder } : {}) });
      const out = await call('GET', `/api/v1/field/photo-inbox?${qs}`);
      out.items.forEach(p => addTile(p));
      root.dataset.next = out.next || '';
      if (!out.next) more.remove();
      refresh();
    } catch (e) { say(e.message); } finally { if (more.isConnected) more.disabled = false; }
  });

  // ---------- upload ----------
  const drop = $('[data-pi-drop]'); const prog = $('[data-pi-progress]'); const meter = $('[data-pi-meter]'); const progText = $('[data-pi-progress-text]');
  const fails = $('[data-pi-fails]'); const retryBtn = $('[data-pi-retry]'); const stopBtn = $('[data-pi-stop]');
  const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic|heif)$/i; const VIDEO_EXT = /\.(mp4|mov|webm|3gp)$/i;
  const MAX_IMAGE = 25 * 1024 * 1024; const MAX_VIDEO = 120 * 1024 * 1024;
  const BY_EXT = { heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp' };
  const typeOf = (f) => { const t = String(f.type || '').toLowerCase(); if (t && t !== 'application/octet-stream') return t; const ext = (/\.([a-z0-9]{2,5})$/i.exec(f.name || '') || [])[1]; return BY_EXT[String(ext || '').toLowerCase()] || ''; };
  const usable = f => /^image\/|^video\//.test(typeOf(f)) || IMAGE_EXT.test(f.name || '') || VIDEO_EXT.test(f.name || '');
  const up = { queue: [], total: 0, done: 0, failed: [], running: 0, folderId: null, stop: false, wake: null };
  const quality = () => (document.querySelector('input[name="pi-quality"]:checked')?.value || 'high');

  function paint() {
    prog.hidden = false;
    const finished = up.done + up.failed.length;
    const pct = up.total ? Math.round(finished * 100 / up.total) : 0;
    meter.style.width = `${pct}%`; meter.parentElement.setAttribute('aria-valuenow', String(pct));
    const busy = up.running > 0 || up.queue.length > 0;
    progText.textContent = busy
      ? `Uploading ${finished} of ${up.total}${up.failed.length ? ` · ${up.failed.length} failed` : ''}. Keep this page open; sort the ones that are in while the rest upload.`
      : `${up.done} of ${up.total} uploaded${up.failed.length ? `, ${up.failed.length} failed` : ''}.`;
    retryBtn.hidden = busy || !up.failed.length; stopBtn.hidden = !busy;
  }
  function listFail(f, why) {
    up.failed.push({ file: f, why });
    const li = document.createElement('li'); li.textContent = `${f.name || 'file'}: ${why}`; fails.appendChild(li);
  }
  const blobOf = (canvas, type, q) => new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('this browser could not encode the photo'))), type, q));
  function fit(w, h, edge) { if (!edge || Math.max(w, h) <= edge) return { w, h }; const s = edge / Math.max(w, h); return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) }; }
  async function drawn(bitmap, edge, q) {
    const s = fit(bitmap.width, bitmap.height, edge);
    const c = document.createElement('canvas'); c.width = s.w; c.height = s.h;
    c.getContext('2d').drawImage(bitmap, 0, 0, s.w, s.h);
    try { return { blob: await blobOf(c, 'image/jpeg', q), w: s.w, h: s.h }; } finally { c.width = 0; c.height = 0; }
  }
  async function thumbOf(bitmap) {
    for (const q of [0.8, 0.6, 0.45]) { const t = await drawn(bitmap, 400, q); if (t.blob.size <= 150 * 1024) return t.blob; }
    return (await drawn(bitmap, 300, 0.4)).blob;
  }
  async function prepare(f) {
    const type = typeOf(f);
    const meta = { taken_at: f.lastModified ? new Date(f.lastModified).toISOString() : null };
    if (type === 'image/jpeg' && Exif) { try { const ex = Exif.read(await f.slice(0, 256 * 1024).arrayBuffer()); if (ex) { if (ex.taken_at) meta.taken_at = ex.taken_at; if (ex.lat != null) { meta.lat = ex.lat; meta.lng = ex.lng; if (ex.gps_accuracy_m) meta.gps_accuracy_m = ex.gps_accuracy_m; } } } catch { /* no EXIF */ } }
    if (type.startsWith('video/')) {
      if (f.size > MAX_VIDEO) throw new Error('a video must be 120 MB or less');
      return { original: f, type, meta };
    }
    let bitmap = null;
    try { bitmap = await createImageBitmap(f, { imageOrientation: 'from-image' }); } catch { bitmap = null; }
    if (!bitmap) { if (f.size > MAX_IMAGE) throw new Error('a photo must be 25 MB or less'); return { original: f, type, meta }; } // HEIC outside Safari: the server keeps it as it is
    try {
      const thumb = await thumbOf(bitmap);
      if (quality() === 'original' && f.size <= MAX_IMAGE && /^image\/(jpeg|png|webp|gif|heic|heif)$/.test(type)) return { original: f, type, thumb, meta: { ...meta, width: bitmap.width, height: bitmap.height } };
      const big = await drawn(bitmap, 1920, 0.88);
      return { original: big.blob, type: 'image/jpeg', name: (f.name || 'photo').replace(/\.[a-z0-9]+$/i, '') + '.jpg', thumb, meta: { ...meta, width: big.w, height: big.h } };
    } finally { bitmap.close?.(); }
  }
  async function sendOne(f) {
    const p = await prepare(f);
    const fd = new FormData();
    const uuid = Core ? Core.uuid() : crypto.randomUUID();
    fd.append('client_uuid', uuid);
    if (up.folderId) fd.append('folder_id', String(up.folderId));
    fd.append('device', (navigator.userAgent || '').slice(0, 120));
    for (const [k, v] of Object.entries(p.meta)) if (v != null && v !== '') fd.append(k, String(v));
    const original = p.original.type === p.type ? p.original : new Blob([p.original], { type: p.type });
    fd.append('original', original, p.name || f.name || `${uuid}.jpg`);
    if (p.thumb) fd.append('thumb', p.thumb, `${uuid}-thumb.jpg`);
    let waits = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      let res;
      try { res = await fetch(`/api/v1/field/photos/upload?${P}`, { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf() } }); }
      catch { await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); continue; } // network blip: same client_uuid, so a retry never doubles
      let json = null; try { json = await res.json(); } catch { /* none */ }
      if (res.ok) return json;
      if (res.status === 429 && waits < 15) { waits++; attempt--; await new Promise(r => setTimeout(r, Core ? Math.max(5000, Core.retryAfterMs(res.headers.get('retry-after'))) : 30000)); continue; } // the server's pace, not a failure
      if (res.status >= 500) { await new Promise(r => setTimeout(r, 2000 * (attempt + 1))); continue; }
      throw new Error((json && (json.message || json.error)) || `upload refused (${res.status})`);
    }
    throw new Error('the server did not answer; try again');
  }
  async function worker() {
    while (up.queue.length && !up.stop) {
      const f = up.queue.shift(); up.running++; paint();
      try {
        const out = await sendOne(f);
        up.done++;
        const ph = out.photo || {};
        const p = { id: out.id, kind: ph.kind, has_thumb: ph.has_thumb, thumb_url: ph.thumb_url || `/api/v1/field/photos/${out.id}/thumb?${P}`, lat: ph.lat, lng: ph.lng, taken_at: ph.taken_at, original_name: ph.original_name, day: dayOf(ph.taken_at) };
        const here = !root.dataset.folder || String(root.dataset.folder) === String(up.folderId);
        if (here && !ph.job_id) { addTile(p, { top: true }); if (!out.duplicate) bumpUnfiled(1); }
      } catch (e) { listFail(f, e.message || String(e)); }
      finally { up.running--; paint(); }
    }
    if (!up.running && (!up.queue.length || up.stop)) finishUpload();
  }
  function finishUpload() {
    up.stop = false; paint(); refresh();
    try { up.wake?.release(); } catch { /* fine */ } up.wake = null;
    window.removeEventListener('beforeunload', guard);
    if (up.folderId && !root.dataset.folder && up.done) {
      const a = document.createElement('a'); a.href = `/field/photo-inbox?${P}&folder=${up.folderId}`; a.textContent = 'Open the folder';
      progText.append(' ', a);
    }
  }
  const guard = (e) => { e.preventDefault(); e.returnValue = ''; };
  async function startUpload(files) {
    const list = files.filter(usable);
    const skipped = files.length - list.length;
    if (!list.length) { prog.hidden = false; progText.textContent = skipped ? `None of those ${skipped} files are photos or videos.` : 'No files picked.'; return; }
    const fresh = !(up.running || up.queue.length);
    if (fresh) {
      up.total = 0; up.done = 0; up.failed = []; fails.textContent = '';
      try {
        const nameIn = $('[data-pi-name]');
        const folder = root.dataset.folder ? { id: Number(root.dataset.folder) } : await call('POST', `/api/v1/field/photo-folders?${P}`, { name: nameIn?.value || undefined });
        up.folderId = folder.id;
      } catch (e) { prog.hidden = false; progText.textContent = `Could not start the upload: ${e.message}`; return; }
      try { up.wake = await navigator.wakeLock?.request('screen'); } catch { up.wake = null; }
      window.addEventListener('beforeunload', guard);
    }
    up.queue.push(...list); up.total += list.length;
    if (skipped) listFail({ name: `${skipped} file${skipped === 1 ? '' : 's'}` }, 'not a photo or video, skipped');
    paint();
    const need = Math.max(0, 3 - up.running);
    for (let i = 0; i < need; i++) worker();
  }
  $('[data-pi-files]')?.addEventListener('change', (e) => { const f = [...(e.target.files || [])]; e.target.value = ''; startUpload(f); });
  $('[data-pi-dir]')?.addEventListener('change', (e) => { const f = [...(e.target.files || [])]; e.target.value = ''; startUpload(f); });
  retryBtn?.addEventListener('click', () => { const again = up.failed.map(x => x.file).filter(f => f instanceof Blob); up.failed = []; fails.textContent = ''; up.total = up.done; up.queue.push(...again); up.total += again.length; for (let i = 0; i < 3; i++) worker(); });
  stopBtn?.addEventListener('click', () => { up.stop = true; up.total -= up.queue.length; up.queue = []; paint(); });

  // Drag and drop, folders included (webkitGetAsEntry walks a dropped directory).
  async function entryFiles(entry, out) {
    if (!entry) return;
    if (entry.isFile) { await new Promise(r => entry.file(f => { out.push(f); r(); }, () => r())); return; }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise(r => reader.readEntries(r, () => r([])));
        if (!batch.length) break;
        for (const e of batch) await entryFiles(e, out);
      }
    }
  }
  let depth = 0;
  document.addEventListener('dragenter', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { depth++; drop.classList.add('dragging'); } });
  document.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) drop.classList.remove('dragging'); });
  document.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault(); depth = 0; drop.classList.remove('dragging');
    const items = [...(e.dataTransfer.items || [])];
    const files = [];
    if (items.length && items[0].webkitGetAsEntry) { for (const it of items.map(i => i.webkitGetAsEntry())) await entryFiles(it, files); }
    else files.push(...e.dataTransfer.files);
    startUpload(files);
  });

  // ---------- folder rename / hide ----------
  $('[data-pi-rename]')?.addEventListener('submit', async (e) => {
    e.preventDefault(); const f = e.currentTarget; const v = f.querySelector('input').value;
    try { await call('PATCH', `/api/v1/field/photo-folders/${f.dataset.id}?${P}`, { name: v }); location.reload(); } catch (err) { say(err.message); bar.hidden = false; }
  });
  $('[data-pi-archive]')?.addEventListener('click', async (e) => {
    if (!confirm('Hide this folder from the inbox? Its photos stay where they are; unfiled ones still show under "All unfiled".')) return;
    try { await call('PATCH', `/api/v1/field/photo-folders/${e.currentTarget.dataset.id}?${P}`, { archived: true }); location.href = `/field/photo-inbox?${P}`; } catch (err) { say(err.message); bar.hidden = false; }
  });

  // ---------- auto-file by GPS ----------
  const dlg = $('[data-pi-autofile-dialog]'); const dlgBody = $('[data-pi-af-body]'); const applyBtn = $('[data-pi-af-apply]');
  const folderArg = () => (root.dataset.folder ? { folder_id: root.dataset.folder } : {});
  $('[data-pi-autofile]')?.addEventListener('click', async () => {
    dlgBody.textContent = 'Checking locations...'; applyBtn.hidden = true;
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
    try {
      const plan = await call('POST', `/api/v1/field/photo-inbox/autofile?${P}`, { ...folderArg(), apply: false });
      dlgBody.textContent = '';
      const p = document.createElement('p');
      p.textContent = plan.matched ? `${plan.matched} of ${plan.considered} unfiled photos were taken inside one job's circle:` : `None of the ${plan.considered} unfiled photos were taken inside a job's circle.`;
      dlgBody.appendChild(p);
      if (plan.groups.length) {
        const ul = document.createElement('ul');
        plan.groups.forEach(g => { const li = document.createElement('li'); li.textContent = `${g.job_code}${g.customer_name ? ` · ${g.customer_name}` : ''}: ${g.ids.length} photo${g.ids.length === 1 ? '' : 's'}`; ul.appendChild(li); });
        dlgBody.appendChild(ul);
      }
      const rest = document.createElement('p'); rest.className = 'muted small';
      rest.textContent = `Left for you: ${plan.ambiguous.length} inside two job circles, ${plan.no_match.length} outside every circle, ${plan.no_gps.length} with no location (Google Photos copies and edited photos carry none).`;
      dlgBody.appendChild(rest);
      applyBtn.hidden = !plan.matched; applyBtn.textContent = `File ${plan.matched} photo${plan.matched === 1 ? '' : 's'}`;
    } catch (e) { dlgBody.textContent = e.message; }
  });
  applyBtn?.addEventListener('click', async () => {
    applyBtn.disabled = true; dlgBody.textContent = 'Filing...';
    try { const out = await call('POST', `/api/v1/field/photo-inbox/autofile?${P}`, { ...folderArg(), apply: true }); dlgBody.textContent = `Filed ${out.filed} photos.`; setTimeout(() => location.reload(), 700); }
    catch (e) { dlgBody.textContent = e.message; } finally { applyBtn.disabled = false; }
  });
  $('[data-pi-af-close]')?.addEventListener('click', () => { if (dlg.close) dlg.close(); else dlg.removeAttribute('open'); });

  document.addEventListener('gphotos:done', (e) => { const s = e.detail || {}; if (!s.job_id && s.done) setTimeout(() => { location.href = `/field/photo-inbox?${P}&folder=${s.folder_id}`; }, 1500); });
  refresh();
})();

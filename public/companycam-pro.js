/* CompanyCam Pro / FieldCam Pro — Strict-CSP Client Controller (Audit Pass 1 Hardened) */
(function () {
  'use strict';

  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  const state = {
    jobs: [],
    photos: [],
    selectedTag: '',
    activeJobId: '',
    annLayers: [],
    annUndo: [],
    annRedo: [],
    drawing: null,
  };

  async function api(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (options.body && typeof options.body === 'object') {
      headers['Content-Type'] = 'application/json';
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['X-CSRF-Token'] = csrfToken;
    }
    const res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) return res.json();
    return res.text();
  }

  function el(id) { return document.getElementById(id); }

  function mountSvgSafely(container, svgString) {
    if (!container || !svgString) return;
    container.textContent = '';
    const doc = new DOMParser().parseFromString(svgString, 'image/svg+xml');
    const svgEl = doc.documentElement;
    if (svgEl && svgEl.nodeName.toLowerCase() === 'svg') {
      container.appendChild(document.importNode(svgEl, true));
    }
  }

  function bindTabs() {
    document.querySelectorAll('.ccam-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-tab');
        document.querySelectorAll('.ccam-tab').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
          b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
        });
        document.querySelectorAll('.ccam-panel').forEach((p) => {
          p.classList.toggle('is-active', p.id === `tab-${target}`);
        });
      });
    });
  }

  async function loadFeed() {
    const q = el('ccam-search-input')?.value || '';
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (state.activeJobId) params.set('job_id', state.activeJobId);
    if (state.selectedTag) params.set('tags', state.selectedTag);

    const data = await api(`/api/cam/feed?${params.toString()}`);
    if (!data?.ok) return;
    state.photos = data.photos || [];
    renderPhotos();
    renderActivity(data.activity || []);
    populatePhotoSelects();
  }

  function renderPhotos() {
    const grid = el('ccam-photo-grid');
    if (!grid) return;
    grid.textContent = '';
    el('ccam-feed-status').textContent = `${state.photos.length} photo(s) in feed${state.selectedTag ? ` · Tag: ${state.selectedTag}` : ''}`;
    for (const p of state.photos) {
      const tile = document.createElement('article');
      tile.className = 'ccam-photo-tile';
      const thumb = document.createElement('div');
      thumb.className = 'ccam-photo-thumb';
      thumb.textContent = p.annotation_count ? `#${p.id} · ${p.annotation_count} markup(s)` : `#${p.id} · ${p.media_mode || 'photo'}`;
      const body = document.createElement('div');
      body.className = 'ccam-photo-body';
      const cap = document.createElement('div');
      cap.className = 'ccam-photo-cap';
      cap.textContent = p.caption || p.filename;
      const tags = document.createElement('div');
      tags.textContent = (p.tags || []).join(' · ');
      body.appendChild(cap);
      body.appendChild(tags);
      tile.appendChild(thumb);
      tile.appendChild(body);
      grid.appendChild(tile);
    }
  }

  function renderActivity(items) {
    const list = el('ccam-activity-list');
    if (!list) return;
    list.textContent = '';
    if (!items || !items.length) {
      const li = document.createElement('li');
      li.className = 'ccam-list-item ccam-muted';
      li.textContent = 'No recent photo activity yet. Tap + Snap Photo to add your first job photo.';
      list.appendChild(li);
      return;
    }
    for (const item of items.slice(0, 15)) {
      const li = document.createElement('li');
      li.className = 'ccam-list-item';
      li.textContent = `${item.actor_name}: ${item.summary}`;
      list.appendChild(li);
    }
  }

  function populatePhotoSelects() {
    ['ccam-ann-photo-select', 'ccam-ba-before', 'ccam-ba-after'].forEach((id) => {
      const sel = el(id);
      if (!sel) return;
      const prev = sel.value;
      sel.textContent = '';
      for (const p of state.photos) {
        const opt = document.createElement('option');
        opt.value = String(p.id);
        opt.textContent = `#${p.id} ${p.caption || p.filename}`;
        sel.appendChild(opt);
      }
      if (prev) sel.value = prev;
    });
  }

  function renderAnnPreview() {
    const svg = el('ccam-ann-svg');
    if (!svg) return;
    svg.textContent = '';
    const ns = 'http://www.w3.org/2000/svg';
    for (const l of state.annLayers) {
      if (l.type === 'arrow' || l.type === 'ruler') {
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', String(l.x1 * 800));
        line.setAttribute('y1', String(l.y1 * 600));
        line.setAttribute('x2', String(l.x2 * 800));
        line.setAttribute('y2', String(l.y2 * 600));
        line.setAttribute('stroke', l.color);
        line.setAttribute('stroke-width', '4');
        if (l.type === 'ruler') line.setAttribute('stroke-dasharray', '8 4');
        svg.appendChild(line);
      } else if (l.type === 'rect' || l.type === 'blur') {
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('x', String(l.x * 800));
        rect.setAttribute('y', String(l.y * 600));
        rect.setAttribute('width', String(l.w * 800));
        rect.setAttribute('height', String(l.h * 600));
        rect.setAttribute('stroke', l.color);
        rect.setAttribute('fill', l.type === 'blur' ? '#1F2937' : 'none');
        rect.setAttribute('stroke-width', '3');
        svg.appendChild(rect);
      } else if (l.type === 'ellipse') {
        const ell = document.createElementNS(ns, 'ellipse');
        ell.setAttribute('cx', String((l.x + l.w / 2) * 800));
        ell.setAttribute('cy', String((l.y + l.h / 2) * 600));
        ell.setAttribute('rx', String((l.w / 2) * 800));
        ell.setAttribute('ry', String((l.h / 2) * 600));
        ell.setAttribute('stroke', l.color);
        ell.setAttribute('fill', 'none');
        ell.setAttribute('stroke-width', '3');
        svg.appendChild(ell);
      } else if (l.type === 'callout') {
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', String((l.anchorX ?? l.x) * 800));
        line.setAttribute('y1', String((l.anchorY ?? l.y) * 600));
        line.setAttribute('x2', String(l.x * 800));
        line.setAttribute('y2', String(l.y * 600));
        line.setAttribute('stroke', l.color);
        line.setAttribute('stroke-width', '2');
        const txt = document.createElementNS(ns, 'text');
        txt.setAttribute('x', String(l.x * 800 + 6));
        txt.setAttribute('y', String(l.y * 600));
        txt.setAttribute('fill', '#FFFFFF');
        txt.setAttribute('font-size', '16');
        txt.textContent = l.text || 'Note';
        svg.appendChild(line);
        svg.appendChild(txt);
      }
    }
  }

  function bindAnnotator() {
    const svg = el('ccam-ann-svg');
    if (!svg) return;

    svg.addEventListener('pointerdown', (ev) => {
      const rect = svg.getBoundingClientRect();
      state.drawing = { x1: (ev.clientX - rect.left) / rect.width, y1: (ev.clientY - rect.top) / rect.height };
    });

    svg.addEventListener('pointerup', (ev) => {
      if (!state.drawing) return;
      const rect = svg.getBoundingClientRect();
      const x2 = (ev.clientX - rect.left) / rect.width;
      const y2 = (ev.clientY - rect.top) / rect.height;
      const tool = el('ccam-ann-tool').value;
      const color = el('ccam-ann-color').value;
      state.annUndo.push([...state.annLayers]);
      state.annRedo = [];
      if (tool === 'arrow' || tool === 'ruler') {
        state.annLayers.push({ type: tool, x1: state.drawing.x1, y1: state.drawing.y1, x2, y2, color, label: tool === 'ruler' ? '12 ft' : null });
      } else if (tool === 'callout') {
        state.annLayers.push({ type: 'callout', x: x2, y: y2, anchorX: state.drawing.x1, anchorY: state.drawing.y1, color, text: 'Field Note' });
      } else {
        state.annLayers.push({
          type: tool,
          x: Math.min(state.drawing.x1, x2),
          y: Math.min(state.drawing.y1, y2),
          w: Math.abs(x2 - state.drawing.x1) || 0.1,
          h: Math.abs(y2 - state.drawing.y1) || 0.1,
          color,
        });
      }
      state.drawing = null;
      renderAnnPreview();
    });

    el('ccam-ann-undo')?.addEventListener('click', () => {
      if (!state.annUndo.length) return;
      state.annRedo.push([...state.annLayers]);
      state.annLayers = state.annUndo.pop();
      renderAnnPreview();
    });

    el('ccam-ann-redo')?.addEventListener('click', () => {
      if (!state.annRedo.length) return;
      state.annUndo.push([...state.annLayers]);
      state.annLayers = state.annRedo.pop();
      renderAnnPreview();
    });

    el('ccam-ann-save')?.addEventListener('click', async () => {
      const photoId = el('ccam-ann-photo-select')?.value;
      if (!photoId) return;
      await api(`/api/cam/photos/${photoId}/annotations`, { method: 'POST', body: { layers: state.annLayers } });
      await loadFeed();
    });

    el('ccam-comment-add')?.addEventListener('click', async () => {
      const photoId = el('ccam-ann-photo-select')?.value;
      const body = el('ccam-comment-input')?.value?.trim();
      if (!photoId || !body) return;
      await api(`/api/cam/photos/${photoId}/comments`, { method: 'POST', body: { body, pin_x: 0.5, pin_y: 0.5 } });
      el('ccam-comment-input').value = '';
      await loadFeed();
    });
  }

  async function init() {
    bindTabs();
    bindAnnotator();

    const taxRes = await api('/api/cam/tags/taxonomy');
    const chipHost = el('ccam-tag-chips');
    if (chipHost && taxRes?.taxonomy) {
      const quickTags = [...(taxRes.taxonomy.phase || []), ...(taxRes.taxonomy.issue || []).slice(0, 4)];
      for (const tag of quickTags) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ccam-chip';
        btn.textContent = tag;
        btn.addEventListener('click', () => {
          state.selectedTag = state.selectedTag === tag ? '' : tag;
          chipHost.querySelectorAll('.ccam-chip').forEach((c) => c.classList.toggle('is-selected', c.textContent === state.selectedTag));
          loadFeed();
        });
        chipHost.appendChild(btn);
      }
    }

    const jobsRes = await api('/api/cam/jobs');
    state.jobs = jobsRes?.jobs || [];
    const jobSel = el('ccam-job-filter');
    for (const j of state.jobs) {
      const opt = document.createElement('option');
      opt.value = String(j.id);
      opt.textContent = j.name;
      jobSel?.appendChild(opt);
    }

    const tplRes = await api('/api/cam/templates');
    const tplSel = el('ccam-tpl-select');
    for (const t of tplRes?.templates || []) {
      const opt = document.createElement('option');
      opt.value = t.template_key;
      opt.textContent = t.name;
      tplSel?.appendChild(opt);
    }

    el('ccam-search-input')?.addEventListener('input', loadFeed);
    jobSel?.addEventListener('change', () => { state.activeJobId = jobSel.value; loadFeed(); });

    el('ccam-geofence-btn')?.addEventListener('click', async () => {
      const first = state.jobs[0];
      const lat = first?.lat ?? 37.5712;
      const lng = first?.lng ?? -83.7088;
      const res = await api('/api/cam/geofence/match', { method: 'POST', body: { lat, lng, accuracy_m: 12 } });
      if (res?.auto_job && jobSel) {
        state.activeJobId = String(res.auto_job.job_id);
        jobSel.value = state.activeJobId;
        el('ccam-feed-status').textContent = `Geofence matched: ${res.auto_job.name} (${res.auto_job.distance_ft} ft)`;
        await loadFeed();
      }
    });

    el('ccam-tpl-check')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      const key = tplSel?.value;
      if (!key) return;
      const res = await api(`/api/cam/jobs/${jobId}/template-progress/${encodeURIComponent(key)}`);
      const host = el('ccam-tpl-progress');
      if (host && res?.progress) {
        const p = res.progress;
        host.textContent = `${p.name}: ${p.completed_required}/${p.required_shots} required shots (${p.required_pct}%) — ${p.can_complete_job ? 'Ready to complete' : 'Missing required photos: ' + p.missing_required.map((m) => m.label).join(', ')}`;
      }
    });

    el('ccam-quick-capture-btn')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      await api('/api/cam/photos', {
        method: 'POST',
        body: { job_id: jobId, filename: `IMG_${Date.now()}.jpg`, caption: 'Field capture', tags: ['Before'] },
      });
      await loadFeed();
    });

    el('ccam-ba-create')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      const res = await api('/api/cam/before-after', {
        method: 'POST',
        body: {
          job_id: jobId,
          title: el('ccam-ba-title')?.value || 'Before & After',
          before_photo_id: Number(el('ccam-ba-before')?.value || 1),
          after_photo_id: Number(el('ccam-ba-after')?.value || 2),
          layout_mode: el('ccam-ba-layout')?.value || 'split_slider',
          split_pct: Number(el('ccam-ba-slider')?.value || 50),
        },
      });
      if (res?.svg) mountSvgSafely(el('ccam-ba-svg-host'), res.svg);
    });

    el('ccam-wt-save')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      const res = await api('/api/cam/walkthroughs', {
        method: 'POST',
        body: {
          job_id: jobId,
          title: el('ccam-wt-title')?.value || 'Site Walkthrough',
          transcript_text: el('ccam-wt-transcript')?.value || '',
        },
      });
      const host = el('ccam-wt-results');
      if (host && res?.walkthrough) {
        host.textContent = '';
        for (const it of res.walkthrough.extracted_items || []) {
          const d = document.createElement('div');
          d.className = 'ccam-list-item';
          d.textContent = `[${it.severity.toUpperCase()}] ${it.title}${it.needs_bid ? ' (Needs Bid)' : ''}`;
          host.appendChild(d);
        }
      }
    });

    el('ccam-rep-build')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      const res = await api('/api/cam/reports', {
        method: 'POST',
        body: { job_id: jobId, title: el('ccam-rep-title')?.value || 'Photo Report' },
      });
      if (res?.ok && el('ccam-rep-list')) {
        const li = document.createElement('li');
        li.className = 'ccam-list-item';
        const a = document.createElement('a');
        a.href = `/api/cam/reports/${res.report_id}/html`;
        a.target = '_blank';
        a.textContent = `${res.title} (${res.photo_count} photos) — Open Report`;
        li.appendChild(a);
        el('ccam-rep-list').prepend(li);
      }
    });

    el('ccam-tl-create')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      const res = await api('/api/cam/timelines', {
        method: 'POST',
        body: { job_id: jobId, title: el('ccam-tl-title')?.value || 'Live Timeline', pin: el('ccam-tl-pin')?.value || null },
      });
      if (res?.share_path) el('ccam-tl-output').textContent = `Share URL: ${res.share_path}`;
    });

    el('ccam-gu-create')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      const res = await api('/api/cam/guest-links', {
        method: 'POST',
        body: { job_id: jobId, label: el('ccam-gu-label')?.value || 'Guest Upload Link' },
      });
      if (res?.guest_path) el('ccam-gu-output').textContent = `Guest URL: ${res.guest_path}`;
    });

    el('ccam-sync-enqueue')?.addEventListener('click', async () => {
      const jobId = Number(state.activeJobId || state.jobs[0]?.id || 22);
      await api('/api/cam/sync/enqueue', { method: 'POST', body: { job_id: jobId, filename: `offline_${Date.now()}.jpg`, size_bytes: 180000 } });
      const q = await api('/api/cam/sync/queue');
      const ul = el('ccam-sync-list');
      if (ul && q?.queue) {
        ul.textContent = '';
        for (const item of q.queue) {
          const li = document.createElement('li');
          li.className = 'ccam-list-item';
          li.textContent = `${item.filename} — ${item.status}`;
          ul.appendChild(li);
        }
      }
    });

    el('ccam-sync-flush')?.addEventListener('click', async () => {
      await api('/api/cam/sync/flush', { method: 'POST', body: { limit: 10 } });
      await loadFeed();
    });

    await loadFeed();
  }

  document.addEventListener('DOMContentLoaded', init);
})();

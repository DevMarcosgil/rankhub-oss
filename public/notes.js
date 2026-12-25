// A second edit can arrive while the first request is still saving. Use the returned
// revision for the next write, and keep the original create payload for uncertain retries.
export function createSaver({ note = null, read, write, onState = () => {}, delay = 850 }) {
  let version = 0;
  let saved = 0;
  let timer, running, firstCreate;
  let conflict = false;

  async function drain() {
    while (saved < version) {
      const snapshot = firstCreate || { version, fields: read(note) };
      if (snapshot.fields) {
        const retryingCreate = !note && !!firstCreate;
        if (!note) firstCreate = snapshot;
        onState('saving');
        note = await write(note, snapshot.fields);
        // Replaying an idempotency key returns today's record. Only advance the
        // editor to that revision when it still contains the original capture.
        if (retryingCreate && (note.created !== note.updated || changedFields(note, snapshot.fields))) {
          throw Object.assign(new Error('The original capture changed elsewhere.'), { status: 409 });
        }
        firstCreate = null;
      }
      saved = snapshot.version;
      clearTimeout(timer);
    }
    onState('saved');
    return true;
  }

  function flush() {
    clearTimeout(timer);
    if (conflict) return Promise.resolve(false);
    if (!running) {
      running = drain().catch(error => {
        clearTimeout(timer);
        if (!note && [400, 413, 415, 422].includes(error.status)) firstCreate = null;
        conflict = error.status === 409;
        onState(conflict ? 'conflict' : 'error', error);
        return false;
      }).finally(() => { running = null; });
    }
    return running;
  }

  return {
    flush, dirty: () => saved < version, note: () => note,
    change() {
      version++;
      if (conflict) return;
      clearTimeout(timer);
      onState('dirty');
      timer = setTimeout(flush, delay);
    },
    dispose() { clearTimeout(timer); },
  };
}

// Draft survival (notes retention, 2026-12-15): the open note's unsaved text is kept
// in local storage, keyed by workspace, user, notebook (the API path tells personal
// and per-job notebooks apart) and note id ('new' until the first save assigns one).
// A phone killing the tab inside the autosave window — or during a failed/conflicted
// save — no longer loses what was typed: reopening the note offers the draft back.
// Storage can be unavailable (private mode, quota); every helper fails soft so the
// editor keeps working without it.
export function draftKey(scope, noteId) {
  return ['rankhub-note-draft', scope?.workspace ?? '', scope?.user ?? '', scope?.api ?? '', noteId || 'new'].join(':');
}

export function saveDraft(storage, key, draft) {
  try {
    storage.setItem(key, JSON.stringify(draft));
    return true;
  } catch { return false; }
}

export function loadDraft(storage, key) {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    return draft && typeof draft === 'object' ? draft : null;
  } catch { return null; }
}

export function clearDraft(storage, key) {
  try { storage.removeItem(key); } catch { /* the editor keeps working without storage */ }
}

export function changedFields(note, draft) {
  if (!note) return draft;
  const changes = {};
  for (const [key, value] of Object.entries(draft)) {
    const previous = note[key];
    if (value === previous) continue;
    if (Array.isArray(value) && Array.isArray(previous) && value.length === previous.length &&
        value.every((item, index) => item === previous[index])) continue;
    changes[key] = value;
  }
  return Object.keys(changes).length ? changes : null;
}

export function attachmentLinks(note, scope) {
  if (scope.api !== '/api/v1/notes' || !/^[0-9]{14}-[0-9a-f]{24}$/.test(note?.id)) return [];
  const actor = new URLSearchParams({ workspace: scope.workspace, user: scope.user });
  return (note.attachments || []).filter(item => /^[0-9a-f]{64}\.[a-z0-9]+$/.test(item?.name)).map(item => ({
    href: scope.api + '/' + note.id + '/attachments/' + item.name + '?' + actor,
    label: item.label || item.name,
  }));
}

// The editor keeps the Markdown source. Cards show the list state and the original
// filenames, with attachment counts kept visible even when a long preview is clipped.
export function cardPreview(note) {
  const attachments = note.attachments || [];
  const names = attachments.map(item => item.label).filter((label, i) => label && label !== attachments[i].name);
  const count = attachments.length;
  const files = count ? [count + (count === 1 ? ' attachment' : ' attachments'), ...names.slice(0, 2)].join(' · ') : '';
  let text = note.body || '';
  if (count) text = text.replace(/^## Attachments[ \t]*$/gm, '');
  text = text
    .replace(/!\[\[Daily\/\d+\/\d+\/attachments\/[a-f0-9]{64}\.[a-z0-9]+\]\]/gi, '')
    .replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^([ \t]*)[-*+] \[([ xX])\][ \t]+/gm, (_, indent, check) => indent + (check === ' ' ? '☐ ' : '☑ '))
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, 600);
  return { text, files };
}

function notebook(root) {
  const get = id => root.querySelector('#' + id);
  const editable = root.dataset.editable === 'yes';
  const editor = get('note-editor');
  const title = get('note-title'), body = get('note-body'), tags = get('note-tags');
  const pinned = get('note-pinned'), archived = get('note-archived');
  const list = get('notes-list'), message = get('notes-message'), search = get('notes-search');
  const more = get('notes-more'), reload = get('notes-reload');
  const notesI18n = window.RH_NOTES_I18N || {}; // i18n-es-residual: empty states localized by the page (English fallback)
  const emptyMessage = notesI18n[root.dataset.api.includes('/field/') ? 'No notes for this job yet.' : 'Your notebook is empty.'] || (root.dataset.api.includes('/field/') ? 'No notes for this job yet.' : 'Your notebook is empty.');
  let saver, requestId, notes = [], total = 0, showArchive = false, searchTimer, listSequence = 0;
  const touched = new Set();
  const transfer = get('note-transfer');
  const history = get('note-history');
  const versions = get('note-versions');
  let uploading = false, editorBusy = false, historySequence = 0;
  let currentRevision;
  let draftStorage = null;
  try { draftStorage = window.localStorage; } catch { draftStorage = null; }
  let openDraftKey = null;

  function endpoint(suffix, params = {}) {
    const url = new URL(root.dataset.api, window.location.origin);
    url.searchParams.set('source',root.dataset.source);
    if (suffix) url.pathname += '/' + encodeURIComponent(suffix);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url;
  }

  async function request(url, method = 'GET', payload) {
    const headers = { Accept: 'application/json', 'X-Notes-Workspace': root.dataset.workspace, 'X-Notes-User': root.dataset.user };
    if (method !== 'GET') headers['X-CSRF-Token'] = document.querySelector('meta[name="csrf-token"]')?.content || '';
    if (payload !== undefined) headers['Content-Type'] = payload instanceof Blob ? 'application/zip' : 'application/json';
    const response = await fetch(url, {
      method, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      body: payload === undefined || payload instanceof Blob ? payload : JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result == null) {
      const problem = result?.message || (response.status === 401 ? 'Your session has expired.' : 'The notebook could not complete this request.');
      throw Object.assign(new Error(problem), { status: response.status });
    }
    return result;
  }

  function element(tag, className, value) {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = value;
    return el;
  }

  function card(note) {
    const button = element('button', 'nb-card', '');
    button.type = 'button';
    button.dataset.pinned = String(note.pinned);
    button.append(element('strong', 'nb-card-title', note.title || 'Untitled note'));
    const preview = cardPreview(note);
    if (preview.text) button.append(element('span', 'nb-preview', preview.text));
    if (preview.files) button.append(element('span', 'nb-date', preview.files));
    if (note.tags?.length) {
      const labels = element('span', 'nb-tags', '');
      for (const tag of note.tags.slice(0, 4)) labels.append(element('span', 'nb-tag', tag));
      if (note.tags.length > 4) labels.append(element('span', 'nb-tag', '+' + (note.tags.length - 4)));
      button.append(labels);
    }
    const date = new Date(note.updated);
    if (Number.isFinite(date.getTime())) {
      const stamp = date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      button.append(element('span', 'nb-date', note.status === 'sorted' ? 'Sorted · ' + stamp : stamp));
    }
    button.addEventListener('click', () => openNote(note));
    return button;
  }

  function draw() {
    list.replaceChildren();
    for (const [label, items] of [['Pinned', notes.filter(n => n.pinned)], ['Notes', notes.filter(n => !n.pinned)]]) {
      if (!items.length) continue;
      const heading = element('h2', 'nb-section-title', label);
      const grid = element('div', 'nb-grid', '');
      for (const note of items) grid.append(card(note));
      list.append(heading, grid);
    }
    message.textContent = notes.length ? '' : search.value.trim() ? 'No matching notes.' : showArchive ? 'No archived notes.' : emptyMessage;
    more.hidden = notes.length >= total;
  }

  async function load(append = false) {
    const sequence = ++listSequence;
    if (!append) { list.replaceChildren(); notes = []; }
    reload.hidden = more.hidden = true;
    message.textContent = 'Loading notes…';
    try {
      const page = await request(endpoint('', { q: search.value.trim(), archived: showArchive, limit: 40, offset: append ? notes.length : 0 }));
      if (sequence !== listSequence) return;
      notes = append ? [...notes, ...page.notes] : page.notes;
      total = page.total;
      draw();
    } catch (error) {
      if (sequence !== listSequence) return;
      message.textContent = error.message;
      reload.hidden = false;
    }
  }

  function state(value, error) {
    get('note-retry').hidden = value !== 'error';
    get('note-copy').hidden = value !== 'conflict';
    get('note-discard').hidden = !['error', 'conflict'].includes(value);
    const labels = { dirty: 'Unsaved changes', saving: 'Saving…', saved: 'Saved',
      conflict: 'This note changed elsewhere. Your draft is still open. Save it as a new note or discard your changes.',
      error: error ? error.message + ' Your draft is still open.' : '' };
    get('note-state').textContent = labels[value] || '';
    if (value === 'saved' && saver?.note()) {
      reference(saver.note());
      applyFieldAccess(saver.note());
      // A confirmed save retires the on-device draft, under both the key the note
      // was opened with and the key of the id it carries now (a create assigns one).
      if (draftStorage) {
        if (openDraftKey) clearDraft(draftStorage, openDraftKey);
        openDraftKey = draftKey(root.dataset, saver.note().id);
        clearDraft(draftStorage, openDraftKey);
      }
    }
  }

  function persistDraft() {
    if (!draftStorage || !editable || !saver || !openDraftKey) return;
    if (!saver.note() && !title.value.trim() && !body.value.trim()) { clearDraft(draftStorage, openDraftKey); return; }
    saveDraft(draftStorage, openDraftKey, {
      title: title.value, body: body.value, tags: tags.value,
      pinned: pinned.checked, archived: archived.checked,
      baseRevision: saver.note()?.revision ?? null,
    });
  }

  function restoreDraft(note) {
    if (!draftStorage || !editable || !openDraftKey) return;
    const draft = loadDraft(draftStorage, openDraftKey);
    if (!draft) return;
    if ((draft.baseRevision ?? null) !== (note?.revision ?? null)) { clearDraft(draftStorage, openDraftKey); return; }
    const differs = draft.title !== (note?.title || '') || draft.body !== (note?.body || '') ||
      draft.tags !== (note?.tags || []).join(', ') ||
      !!draft.pinned !== !!note?.pinned || !!draft.archived !== !!note?.archived;
    if (!differs) { clearDraft(draftStorage, openDraftKey); return; }
    title.value = draft.title || '';
    body.value = draft.body || '';
    tags.value = draft.tags || '';
    pinned.checked = !!draft.pinned;
    archived.checked = !!draft.archived;
    for (const name of ['title', 'body', 'tags', 'pinned', 'archived']) touched.add(name);
    saver?.change();
    get('note-state').textContent = 'Restored an unsaved draft from this device.';
  }

  function reference(note) {
    if (history) {
      history.hidden = !note;
      if (transfer) {
        transfer.hidden = !note;
        if (note?.revision!==currentRevision) {
          transfer.open = false;
          get('note-transfer-result').textContent = '';
        }
      }
      if (currentRevision !== note?.revision) {
        historySequence++;
        currentRevision = note?.revision;
        history.open = false;
        versions.replaceChildren();
      }
    }
    const line = get('note-reference');
    line.textContent = note ? '[[' + note.id + ']]' : '';
    line.hidden = !note;
    const files = get('note-attachments');
    if (files) {
      const items = attachmentLinks(note, root.dataset);
      files.hidden = !items.length;
      const ul = files.querySelector('ul');
      ul.replaceChildren();
      for (const item of items) {
        const row = document.createElement('li');
        const link = element('a', '', item.label);
        link.href = item.href;
        link.download = '';
        row.append(link);
        ul.append(row);
      }
    }
  }

  function applyFieldAccess(note) {
    const locked = note?.locked_fields || [];
    for (const [name, input] of Object.entries({ title, body, tags })) {
      input.readOnly = !editable || locked.includes(name);
      if (locked.includes(name)) {
        input.value = name === 'tags' ? note.tags.join(', ') : note[name];
        touched.delete(name);
      }
    }
    get('note-money-access').hidden = !locked.length;
  }

  function fields(note) {
    if (!title.value.trim() && !body.value.trim()) {
      if (note) throw new Error('Enter a title or note before saving.');
      return null;
    }
    const values = { title: title.value, body: body.value, pinned: pinned.checked, archived: archived.checked };
    if (!note || touched.has('tags')) {
      values.tags = [...new Set(tags.value.split(',').map(tag => tag.trim()).filter(Boolean))];
      if (values.tags.length > 64 || values.tags.some(tag => tag.length > 96)) throw new Error('Use up to 64 labels, each with 96 characters or fewer.');
    }
    if (note) {
      // Imported titles can contain line breaks that a single-line input cannot
      // display. Never normalize an untouched field just because the user pinned it.
      for (const key of Object.keys(values)) if (!touched.has(key)) delete values[key];
    }
    return changedFields(note, values);
  }

  function startSaver(note) {
    openDraftKey = draftKey(root.dataset, note?.id);
    requestId = crypto.randomUUID();
    saver = createSaver({ note, read: fields, onState: state,
      write: (current, values) => current
        ? request(endpoint(current.id), 'PATCH', { ...values, revision: current.revision })
        : request(endpoint(''), 'POST', { ...values, request_id: requestId }),
    });
  }

  function openNote(note) {
    reference(note);
    title.value = note?.title || '';
    body.value = note?.body || '';
    tags.value = (note?.tags || []).join(', ');
    applyFieldAccess(note);
    touched.clear();
    if (editable) {
      pinned.checked = !!note?.pinned;
      archived.checked = !!note?.archived;
      startSaver(note);
    }
    get('note-heading').textContent = note ? 'Note' : 'New note';
    const related = get('note-related');
    related.replaceChildren();
    for (const link of note?.links || []) {
      const button = element('button', '', notes.find(item => item.id === link)?.title || String(link));
      button.type = 'button';
      button.addEventListener('click', async () => {
        const previous = saver;
        if (saver?.dirty() && !await saver.flush()) return;
        try {
          const next = await request(endpoint(link));
          if (!editor.open || saver !== previous) return;
          if (saver?.dirty() && !await saver.flush()) return;
          saver?.dispose();
          openNote(next);
        } catch (error) { get('note-state').textContent = error.message; }
      });
      related.append(button);
    }
    related.hidden = !related.childElementCount;
    if (!related.hidden) related.prepend(element('span', 'nb-date', 'Related notes'));
    state('');
    if (!note && editable) get('note-state').textContent = 'Saves as you type.';
    if (editable) restoreDraft(note);
    if (!editor.open) editor.showModal();
    if (!note && editable) body.focus();
  }

  async function closeEditor() {
    if (editorBusy || (saver?.dirty() && !await saver.flush())) return;
    historySequence++;
    currentRevision = undefined;
    saver?.dispose();
    saver = null;
    editor.close();
    await load();
  }

  get('note-send')?.addEventListener('click',async()=>{
    const note=saver?.note();
    const result=get('note-transfer-result');
    if (!note || saver.dirty()) {
      result.textContent='Wait for your changes to save, then review the new version.';
      return;
    }
    if (!window.confirm('Copy the current title, text and labels to your personal Polymath notebook?')) return;
    const url = endpoint(note.id);
    url.pathname += '/copy-to-polymath';
    result.textContent='Waiting for Polymath…';
    const controls = [...editor.querySelectorAll('input,textarea,button')];
    controls.forEach(control=>{ control.disabled=true; });
    editorBusy=true;
    try {
      const copy=await request(url,'POST',{revision:note.revision,consent:'copy-current-version'});
      result.textContent='Polymath confirmed note ' + copy.id + '.';
    } catch (error) {
      result.textContent=error.message+' Your RankHub note is unchanged.';
    } finally {
      editorBusy=false;
      controls.forEach(control=>{ control.disabled=false; });
    }
  });

  async function restoreVersion(note, prior, button) {
    if (editorBusy || !saver || saver.dirty() || saver.note()?.revision !== note.revision) {
      get('note-state').textContent = 'Reopen history after your changes are saved.';
      return;
    }
    if (!window.confirm('Restore the selected text, labels, pin and archive status? Your current version will remain in history.')) return;
    editorBusy = true;
    const controls = [...editor.querySelectorAll('input,textarea,button')];
    controls.forEach(control => { control.disabled = true; });
    get('note-state').textContent = 'Restoring…';
    try {
      const saved = await request(endpoint(note.id),'PATCH',{revision:note.revision,restore:prior.revision});
      saver.dispose();
      openNote(saved);
      get('note-state').textContent = 'Restored as a new revision.';
    } catch (error) {
      get('note-state').textContent = error.message + ' Reopen the note to check the latest version.';
      button.focus();
    } finally {
      editorBusy = false;
      controls.forEach(control => { control.disabled = false; });
    }
  }

  async function showVersions(note) {
    const sequence = ++historySequence;
    versions.textContent = 'Loading previous saves…';
    try {
      const snapshot = await request(endpoint(note.id,{history:'1'}));
      if (sequence !== historySequence || !editor.open) return;
      if (snapshot.revision !== note.revision) {
        versions.textContent = 'This note changed elsewhere. Close and reopen the note to see the latest version.';
        return;
      }
      versions.replaceChildren();
      if (!snapshot.versions.length) versions.textContent = 'No earlier saves.';
      if (editable && !snapshot.can_restore) versions.append(element('p','nb-date','Your role can review previous versions but cannot restore them.'));
      for (const prior of snapshot.versions) {
        const card = element('article','nb-version','');
        card.append(element('strong','',prior.title || 'Untitled note'),
          element('span','nb-date',new Date(prior.updated).toLocaleString() + (prior.archived ? ' · Archived' : '') + (prior.pinned ? ' · Pinned' : '')),
          element('p','',prior.body + (prior.truncated ? '…' : '')));
        if (prior.tags.length) card.append(element('span','nb-date',prior.tags.join(' · ')));
        if (editable && snapshot.can_restore) {
          const button = element('button','nb-secondary','Restore this version');
          button.type = 'button';
          button.addEventListener('click',()=>restoreVersion(note,prior,button));
          card.append(button);
        }
        versions.append(card);
      }
    } catch (error) {
      if (sequence === historySequence) versions.textContent = error.message + ' Close and reopen history to retry.';
    }
  }

  history?.addEventListener('toggle',()=>{
    if (!history.open) { historySequence++; return; }
    const note = saver?.note() || notes.find(item=>item.revision===currentRevision);
    if (note) showVersions(note);
  });
  get('notes-compose')?.addEventListener('click', () => openNote(null));
  get('note-close').addEventListener('click', closeEditor);
  editor.addEventListener('cancel', event => { event.preventDefault(); closeEditor(); });
  for (const input of [title, body, tags, pinned, archived].filter(Boolean)) input.addEventListener('input', () => {
    touched.add(input.id.slice('note-'.length));
    saver?.change();
    persistDraft();
  });
  get('note-retry').addEventListener('click', () => saver?.flush());
  get('note-copy').addEventListener('click', () => {
    saver?.dispose();
    applyFieldAccess(null);
    startSaver(null);
    saver.change();
    saver.flush();
  });
  get('note-discard').addEventListener('click', () => {
    if (draftStorage && openDraftKey) clearDraft(draftStorage, openDraftKey);
    saver?.dispose();
    saver = null;
    closeEditor();
  });
  window.addEventListener('beforeunload', event => {
    if (saver?.dirty() || uploading || editorBusy) { event.preventDefault(); event.returnValue = ''; }
  });
  // Mobile browsers kill backgrounded tabs without a reliable beforeunload: keep
  // the draft on the device and give the autosave one last chance to land.
  window.addEventListener('pagehide', () => { persistDraft(); if (saver?.dirty()) saver.flush(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { persistDraft(); if (saver?.dirty()) saver.flush(); }
  });
  for (const tab of root.querySelectorAll('[data-archive]')) tab.addEventListener('click', () => {
    showArchive = tab.dataset.archive === 'true';
    for (const button of root.querySelectorAll('[data-archive]')) button.setAttribute('aria-pressed', String(button === tab));
    load();
  });
  search.addEventListener('input', () => {
    listSequence++;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => load(), 220);
  });
  more.addEventListener('click', () => load(true));
  reload.addEventListener('click', () => load());

  const importer = get('notes-import');
  if (importer) {
    const form = get('notes-upload'), file = get('import-file'), feedback = get('import-state');
    get('notes-open-import').addEventListener('click', () => importer.showModal());
    get('import-close').addEventListener('click', () => importer.close());
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const archive = file.files[0];
      if (!archive || uploading) return;
      if (archive.size > Number(file.dataset.maxBytes)) { feedback.textContent = 'This file exceeds the upload limit. Choose a smaller Keep export.'; return; }
      uploading = true;
      for (const input of form.elements) input.disabled = true;
      feedback.textContent = 'Importing notes…';
      try {
        const report = await request(endpoint('import-keep'), 'POST', archive);
        const labels = { attachments_missing: 'missing attachments', attachments_oversize: 'oversized attachments',
          attachments_restricted: 'restricted attachments', unreadable: 'unreadable entries', skipped_trashed: 'trashed notes' };
        const details = Object.entries(report.details || {}).filter(([key, count]) => labels[key] && Number(count) > 0)
          .map(([key, count]) => count + ' ' + labels[key]);
        feedback.textContent = [report.imported + ' imported', report.duplicates + ' already present',
          report.skipped + ' skipped', report.attachments + ' attachments', ...details].join(' · ');
        form.reset();
        await load();
      } catch (error) { feedback.textContent = error.message + ' You can retry this archive.'; }
      finally { uploading = false; for (const input of form.elements) input.disabled = false; }
    });
  }
  load();
}

if (typeof document !== 'undefined') {
  const root = document.querySelector('[data-notebook]');
  if (root) notebook(root);
}

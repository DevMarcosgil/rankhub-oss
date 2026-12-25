// Contacts (GoHighLevel parity W1.1): small helpers for the list, the contact page and the quick-view panel.
//   - auto-save a contact's details when a field changes (only where the project turned it on)
//   - tag Apply / Cancel: the tag box saves only when Apply is pressed
//   - keyboard: left / right arrow = previous / next contact in the list, Ctrl or Cmd + S = save, "/" = focus the search box
//   - a picture picked in a form is shrunk in the browser and sent as a small image the server checks again
//   - the quick-view panel opened from an appointment or an opportunity (text only, built with textContent)
//   - the advanced filter rows: add another row or another OR group
// Nothing here is required: every form still works as a plain form post.
(() => {
  const resultCookie = document.querySelector('[data-recent-cookie]')?.dataset.recentCookie;
  if (resultCookie) {
    const rememberResult = event => {
      const row = event.target.closest('a')?.closest('[data-search-result]');
      if (!row || (event.type === 'auxclick' && event.button !== 1)) return;
      const key = row.dataset.searchResult;
      const stored = document.cookie.split('; ').find(c => c.startsWith(resultCookie + '='));
      const recent = (stored || '').slice(resultCookie.length + 1).split('.')
        .filter(k => /^[a-z]+-[1-9]\d*$/.test(k) && k !== key);
      recent.push(key);
      document.cookie = `${resultCookie}=${recent.slice(-24).join('.')}; Path=/field/search; Max-Age=2592000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
    };
    document.addEventListener('click', rememberResult);
    document.addEventListener('auxclick', rememberResult);
  }
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  const typing = (el) => !!el && /^(input|textarea|select)$/i.test(el.tagName || '') || !!el?.isContentEditable;

  // ---- auto-save ----
  document.querySelectorAll('form[data-autosave]').forEach((form) => {
    const status = form.querySelector('[data-autosave-status]');
    let timer = null; let busy = false; let again = false;
    const say = (t) => { if (status) status.textContent = t; };
    const send = async () => {
      if (busy) { again = true; return; }
      if (!form.checkValidity()) { say('Check the marked fields before saving.'); return; }
      busy = true; say('Saving...');
      try {
        const body = new URLSearchParams(new FormData(form)); body.set('_csrf', csrf());
        body.delete('photo_file');
        const url = (form.getAttribute('action') || location.pathname) + ((form.getAttribute('action') || '').includes('?') ? '&' : '?') + 'format=json';
        const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body });
        const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
        const rev = data?.result?.revision;
        if (res.ok && data?.state === 'ok' && !data.error && rev != null) {
          form.elements.revision.value = String(rev);
          say('Saved automatically');
        } else {
          const error = data?.error || data?.message;
          say(typeof error === 'string' ? error : 'Save could not be confirmed. Your changes are still here.');
        }
      } catch (e) { say('Save could not be confirmed. Your changes are still here.'); }
      busy = false;
      if (again) { again = false; send(); }
    };
    form.addEventListener('change', (e) => { if (e.target && e.target.type === 'file') return; clearTimeout(timer); timer = setTimeout(send, 400); });
    form.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); send(); });
  });

  // ---- tag Apply / Cancel ----
  document.querySelectorAll('form[data-tag-editor]').forEach((form) => {
    const bar = form.querySelector('[data-tag-bar]'); const cancel = form.querySelector('[data-tag-cancel]');
    const snapshot = () => JSON.stringify([...form.querySelectorAll('input[name="tags"]')].map((i) => (i.type === 'checkbox' ? [i.value, i.checked] : [i.name, i.value])));
    let base = snapshot();
    const refresh = () => { if (bar) bar.hidden = snapshot() === base; };
    form.addEventListener('input', refresh); form.addEventListener('change', refresh);
    if (bar) bar.hidden = true;
    if (cancel) cancel.addEventListener('click', (e) => { e.preventDefault(); form.reset(); refresh(); });
  });

  // ---- keyboard ----
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      const form = document.querySelector('form[data-contact-form]');
      if (form) { e.preventDefault(); form.requestSubmit(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '/' && !typing(e.target)) {
      const box = [...document.querySelectorAll('[data-search-focus], .list-search input[type="search"], .topbar input[type="search"]')].find((i) => i.offsetParent !== null);
      if (box) { e.preventDefault(); box.focus(); box.select && box.select(); }
      return;
    }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !typing(e.target)) {
      const a = document.querySelector(e.key === 'ArrowLeft' ? '[data-contact-prev]' : '[data-contact-next]');
      if (a && a.href) location.href = a.href;
    }
  });

  // ---- profile picture: shrink in the browser, send as a data URL ----
  document.querySelectorAll('input[type="file"][data-photo-file]').forEach((input) => {
    const target = document.querySelector(input.dataset.photoFile);
    input.addEventListener('change', () => {
      const file = input.files && input.files[0]; if (!file || !target) return;
      if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { input.value = ''; alert('Pick a PNG, JPEG, WebP or GIF picture.'); return; }
      const img = new Image(); const url = URL.createObjectURL(file);
      img.onload = () => {
        const max = 256; const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        target.value = c.toDataURL('image/jpeg', 0.85); URL.revokeObjectURL(url);
        const prev = document.querySelector('[data-photo-preview]'); if (prev) { prev.src = target.value; prev.hidden = false; }
        target.dispatchEvent(new Event('change', { bubbles: true }));
      };
      img.onerror = () => { URL.revokeObjectURL(url); alert('That picture could not be read.'); };
      img.src = url;
    });
  });

  // ---- advanced filters: another row, another OR group ----
  document.querySelectorAll('[data-adv]').forEach((box) => {
    const nextHidden = () => box.querySelector('[data-adv-group]:not([hidden]) [data-adv-row][hidden]') || box.querySelector('[data-adv-group][hidden]');
    box.querySelectorAll('[data-adv-more]').forEach((btn) => btn.addEventListener('click', () => {
      const n = nextHidden();
      if (n) n.hidden = false;
      if (!nextHidden()) btn.hidden = true;
    }));
    box.querySelectorAll('select[data-adv-field]').forEach((sel) => {
      const sync = () => {
        const row = sel.closest('[data-adv-row]'); const kind = sel.selectedOptions[0]?.dataset.kind || '';
        row.querySelectorAll('select[data-adv-op] option').forEach((o) => { o.hidden = o.dataset.kind !== kind; o.disabled = o.dataset.kind !== kind; });
        const op = row.querySelector('select[data-adv-op]');
        if (op && op.selectedOptions[0] && op.selectedOptions[0].disabled) { const first = [...op.options].find((o) => !o.disabled); if (first) op.value = first.value; }
        // D-A4-139: the community-group field gets a group picker; its pick is copied into the value box.
        const picker = row.querySelector('[data-adv-group-picker]');
        if (picker) {
          picker.hidden = kind !== 'group';
          if (kind === 'group' && picker.value) { const vi = row.querySelector('input[name$="_value"]'); if (vi && !vi.value) vi.value = picker.value; }
        }
      };
      sel.addEventListener('change', sync); sync();
    });
    box.querySelectorAll('[data-adv-group-picker]').forEach((picker) => picker.addEventListener('change', () => {
      const row = picker.closest('[data-adv-row]'); const vi = row && row.querySelector('input[name$="_value"]');
      if (vi) vi.value = picker.value;
    }));
  });

  // ---- quick-view panel ----
  const peekLinks = document.querySelectorAll('a[data-peek-contact]');
  if (peekLinks.length) {
    let panel = null; let opener = null;
    const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
    const close = () => { if (panel) { panel.remove(); panel = null; } if (opener) { opener.focus(); opener = null; } };
    const when = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const render = (c, project) => {
      const box = el('aside', null, 'peek-panel'); box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Contact ' + c.name); box.setAttribute('data-peek-panel', '');
      const head = el('div', null, 'peek-head');
      if (c.has_photo) { const im = el('img', null, 'peek-photo'); im.alt = ''; im.src = '/crm/contact-photo/' + c.id + '?project=' + encodeURIComponent(project); head.append(im); }
      const title = el('div'); title.append(el('strong', c.name)); title.append(el('div', [c.contact_type, c.status_key].filter(Boolean).join(' / '), 'note'));
      const x = el('button', '×', 'peek-close'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.addEventListener('click', close);
      head.append(title, x); box.append(head);
      const rows = [['Phone', c.phone], ['Email', c.email], ['Company', c.company], ['City', c.city], ['Owner', c.owner_name], ['Birthday', c.birthday]].filter((r) => r[1]);
      const dl = el('dl', null, 'peek-dl'); rows.forEach(([k, v]) => { dl.append(el('dt', k), el('dd', v)); }); box.append(dl);
      if (c.tags.length) { const t = el('p', null, 'peek-tags'); c.tags.forEach((g) => t.append(el('span', g, 'chip chip-muted'), document.createTextNode(' '))); box.append(t); }
      const list = (label, items, fn) => { if (!items.length) return; box.append(el('h4', label)); const ul = el('ul', null, 'peek-list'); items.forEach((i) => ul.append(el('li', fn(i)))); box.append(ul); };
      list('Open deals', c.deals, (d) => d.title + (d.stage ? ' (' + d.stage + ')' : '') + (d.amount_cents != null ? ' $' + (d.amount_cents / 100).toLocaleString() : ''));
      list('Next appointments', c.appointments, (a) => when(a.start_ms) + ' (' + a.status + ')');
      list('Open tasks', c.tasks, (t) => t.title);
      list('Recent notes', c.notes, (n) => n.body);
      const open = el('a', 'Open the full record', 'btn'); open.href = '/crm/contacts?project=' + encodeURIComponent(project) + '&contact=' + c.id; box.append(open);
      return box;
    };
    peekLinks.forEach((a) => a.addEventListener('click', async (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
      e.preventDefault(); close(); opener = a;
      const project = new URL(a.href, location.href).searchParams.get('project') || '';
      try {
        const res = await fetch('/crm/contact-peek/' + encodeURIComponent(a.dataset.peekContact) + '?project=' + encodeURIComponent(project), { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!res.ok) { location.href = a.href; return; }
        panel = render((await res.json()).contact, project); document.body.append(panel);
        const x = panel.querySelector('.peek-close'); if (x) x.focus();
      } catch (err) { location.href = a.href; }
    }));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel) close(); });
  }
})();

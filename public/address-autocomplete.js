// public/address-autocomplete.js — one address-suggestion box for every plain-text address field (new-job dialog, contact
// address, public Instant Estimator). Load it as <script type="module" src=".../address-autocomplete.js"> and mark a field:
//   <input name="address" data-address-autocomplete="/address/suggest" data-addr-city="city" data-addr-state="state" data-addr-zip="postal">
// The value is the lookup URL; "page:address" means this page's own path plus /address (the public estimator link). The
// data-addr-* names are the other fields of the same form to fill; with none, the whole "street, city, ST zip" goes in the box.
// Typing never waits on it: 3 characters minimum, 300 ms after the last key, one request at a time (an older answer is dropped),
// and any failure (offline, 429, lookup off) just leaves a plain text box. The server never sends a key; the geocoder is its own.
export const MIN_CHARS = 3;
export const DEBOUNCE_MS = 300;

export const shouldLookup = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().length >= MIN_CHARS;

// Calls fn(...args) once, `ms` after the last call. cancel() drops a call that has not run yet.
export function debounce(fn, ms = DEBOUNCE_MS, timers = globalThis) {
  let t = null;
  const run = (...args) => { if (t !== null) timers.clearTimeout(t); t = timers.setTimeout(() => { t = null; fn(...args); }, ms); };
  run.cancel = () => { if (t !== null) { timers.clearTimeout(t); t = null; } };
  return run;
}

export function lookupUrl(attr, pathname = '/') {
  const base = String(attr || '').startsWith('page:') ? `${String(pathname).replace(/\/+$/, '')}/${String(attr).slice(5)}` : String(attr || '');
  return base;
}

// The text for the main box and the other fields to fill, given what the form has. `has` says which of city/state/zip exist.
export function planFill(s, has = {}) {
  const other = !!(has.city || has.state || has.zip);
  const fields = {};
  if (has.city) fields.city = s.city || '';
  if (has.state) fields.state = s.state || '';
  if (has.zip) fields.zip = s.postal || '';
  return { main: other ? (s.address || s.label || '') : (s.label || s.address || ''), fields };
}

const setValue = (el, value) => {
  if (!el) return;
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true })); // a form that autosaves hears the change
};

export function attach(input, { fetcher = globalThis.fetch, doc = globalThis.document, win = globalThis.window } = {}) {
  if (!input || input.dataset.addrReady) return null;
  input.dataset.addrReady = '1';
  const url = lookupUrl(input.dataset.addressAutocomplete, win.location?.pathname);
  if (!url) return null;
  const form = input.form;
  const named = (k) => { const n = input.dataset[k]; return n && form && form.elements ? form.elements[n] || null : null; };
  const targets = { city: named('addrCity'), state: named('addrState'), zip: named('addrZip') };
  const has = { city: !!targets.city, state: !!targets.state, zip: !!targets.zip };
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');

  const list = doc.createElement('ul');
  list.setAttribute('role', 'listbox');
  list.className = 'addr-suggest';
  list.hidden = true;
  list.style.cssText = 'position:absolute;z-index:10000;margin:0;padding:2px 0;list-style:none;background:#fff;color:#111;border:1px solid #bbb;border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.18);max-height:240px;overflow:auto;font:inherit';
  doc.body.appendChild(list);

  let rows = []; let active = -1; let seq = 0; let ctl = null; let filling = false;
  const close = () => { list.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); };
  const paint = () => {
    [...list.children].forEach((li, i) => { li.setAttribute('aria-selected', i === active ? 'true' : 'false'); li.style.background = i === active ? '#e8f0fe' : 'transparent'; });
  };
  const open = () => {
    if (!rows.length) return close();
    const r = input.getBoundingClientRect();
    list.style.left = `${r.left + (win.scrollX || 0)}px`; list.style.top = `${r.bottom + (win.scrollY || 0)}px`; list.style.minWidth = `${r.width}px`;
    list.hidden = false; input.setAttribute('aria-expanded', 'true'); paint();
  };
  const pick = (i) => {
    const s = rows[i]; if (!s) return;
    const plan = planFill(s, has);
    filling = true; // our own fill must not start another lookup
    try { setValue(input, plan.main); for (const k of Object.keys(plan.fields)) setValue(targets[k], plan.fields[k]); } finally { filling = false; }
    later.cancel(); seq++; close();
  };
  const render = (items) => {
    rows = items; list.textContent = '';
    items.forEach((s, i) => {
      const li = doc.createElement('li');
      li.setAttribute('role', 'option'); li.textContent = s.label || s.address || ''; li.style.cssText = 'padding:6px 10px;cursor:pointer';
      li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); }); // before the box loses focus
      list.appendChild(li);
    });
    active = -1; open();
  };
  const look = async () => {
    const text = input.value;
    if (!shouldLookup(text)) { close(); return; }
    const mine = ++seq;
    if (ctl && ctl.abort) ctl.abort();
    ctl = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      const res = await fetcher(`${url}${url.includes('?') ? '&' : '?'}q=${encodeURIComponent(text.trim())}`, { credentials: 'same-origin', headers: { Accept: 'application/json' }, ...(ctl ? { signal: ctl.signal } : {}) });
      if (!res.ok) { if (mine === seq) close(); return; }
      const body = await res.json();
      if (mine === seq) render(Array.isArray(body && body.suggestions) ? body.suggestions : []);
    } catch { if (mine === seq) close(); } // plain text keeps working
  };
  const later = debounce(look, DEBOUNCE_MS);
  input.addEventListener('input', (e) => { if (filling) return; if (!shouldLookup(input.value)) { later.cancel(); seq++; close(); return; } later(); });
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % rows.length; paint(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + rows.length) % rows.length; paint(); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(active); }
    else if (e.key === 'Escape') close();
  });
  input.addEventListener('blur', () => { later.cancel(); win.setTimeout(close, 150); });
  win.addEventListener('resize', close);
  return { close, input, list };
}

export function init(root = globalThis.document) {
  if (!root || !root.querySelectorAll) return [];
  return [...root.querySelectorAll('input[data-address-autocomplete]')].map((el) => attach(el)).filter(Boolean);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => init()); else init();
}

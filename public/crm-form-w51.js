// W5.1: the public form page's extras, as an ES module. Everything here is display help on top of a form that already works without JavaScript:
// the server re-checks every answer, works out every calculation itself and enforces the open and close dates. Nothing here reads or sends an
// answer except the save-progress button, which sends only what the visitor typed into this form.
import { parse, evaluate, ExprError } from './crm-form-expr.js';

const form = document.getElementById('crm-form');
if (form) {
  const cfg = JSON.parse(form.getAttribute('data-w51') || '{}');
  const field = (name) => form.elements[name];
  const textOf = (name) => {
    const els = form.querySelectorAll('[name="' + name + '"]'); if (!els.length) return '';
    const first = els[0];
    if (first.type === 'checkbox' && els.length === 1) return first.checked ? 'yes' : 'no';
    if (first.type === 'checkbox' || first.type === 'radio') { const on = Array.prototype.filter.call(els, (e) => e.checked).map((e) => e.value); return first.type === 'radio' ? (on[0] || '') : on.join('\n'); }
    return first.value;
  };
  // number a formula or condition sees for a question: its own number, the points of a chosen option, or 1 / 0 for a tick
  const meta = {}; (cfg.fields || []).forEach((f) => { meta[f.key] = f; });
  const numOf = (f) => {
    const t = textOf('q_' + f.key);
    if (f.type === 'checkbox' || f.type === 'consent') return t === 'yes' ? 1 : 0;
    if (f.type === 'multiselect') return t ? t.split('\n').reduce((s, o) => s + (f.points && f.points[o] !== undefined ? Number(f.points[o]) : (f.points ? 0 : 1)), 0) : 0;
    if (f.points && f.points[t] !== undefined) return Number(f.points[t]);
    const n = Number(t); return Number.isFinite(n) ? n : 0;
  };
  const vars = () => { const v = {}; (cfg.fields || []).forEach((f) => { v[f.key] = f.type === 'calculation' ? (calcVals[f.key] || 0) : numOf(f); }); return v; };
  const calcVals = {};
  const asts = {};
  (cfg.fields || []).forEach((f) => { if (f.type === 'calculation') { try { asts[f.key] = parse(f.formula); } catch (e) { if (!(e instanceof ExprError)) throw e; } } });
  function condition(c) {
    if (c.expr) { try { return evaluate(parse(c.expr), vars()) !== 0; } catch (e) { return false; } }
    const t = textOf('q_' + c.key); const want = String(c.value == null ? '' : c.value); const op = c.op || 'is';
    if (op === 'is') return t.split('\n').indexOf(want) >= 0 || t === want;
    if (op === 'is_not') return !(t.split('\n').indexOf(want) >= 0 || t === want);
    if (op === 'contains') return want !== '' && t.toLowerCase().indexOf(want.toLowerCase()) >= 0;
    if (op === 'gt') return t !== '' && Number(t) > Number(want);
    if (op === 'lt') return t !== '' && Number(t) < Number(want);
    if (op === 'filled') return t !== '' && t !== 'no';
    if (op === 'empty') return t === '' || t === 'no';
    return false;
  }
  function refresh() {
    (cfg.fields || []).forEach((f) => { if (asts[f.key]) { try { calcVals[f.key] = evaluate(asts[f.key], vars()); } catch (e) { calcVals[f.key] = 0; } } });
    form.querySelectorAll('[data-calc-out]').forEach((o) => { o.textContent = String(calcVals[o.getAttribute('data-calc-out')] ?? 0); });
    form.querySelectorAll('[data-show-rich]').forEach((q) => {
      let c = null; try { c = JSON.parse(q.getAttribute('data-show-rich')); } catch (e) { return; }
      const on = condition(c); q.hidden = !on;
      q.querySelectorAll('input,select,textarea').forEach((i) => { i.disabled = !on; });
    });
    form.querySelectorAll('[data-messages]').forEach((q) => {
      let m = {}; try { m = JSON.parse(q.getAttribute('data-messages')); } catch (e) { return; }
      const box = q.querySelector('.rh-msg'); if (!box) return;
      const picked = textOf(q.getAttribute('data-q-name')).split('\n').map((x) => m[x]).filter(Boolean);
      box.textContent = picked.join(' '); box.hidden = picked.length === 0;
    });
    form.querySelectorAll('[data-other-for]').forEach((o) => {
      const name = o.getAttribute('data-other-for'); const sel = field(name); if (!sel) return;
      const els = form.querySelectorAll('[name="' + name + '"]');
      let on = false; Array.prototype.forEach.call(els, (e) => { if ((e.checked || e.tagName === 'SELECT') && e.value === '__other__') on = true; });
      o.hidden = !on;
    });
  }
  form.addEventListener('input', refresh); form.addEventListener('change', refresh);

  // time zone: filled from the visitor's browser (the server checks it is a real zone)
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const hid = form.querySelector('input[name="timezone"]'); if (hid && tz) hid.value = tz;
    form.querySelectorAll('select[data-tz]').forEach((s) => { if (tz && !s.value) { for (const o of s.options) if (o.value === tz) { s.value = tz; break; } } });
  } catch (e) { /* no Intl: the server simply stores no zone */ }

  // progress bar: follows the visible step when the form has steps, else the answered share of required and visible questions
  const bar = form.querySelector('.rh-progress > span');
  function progress() {
    if (!bar) return;
    const steps = form.querySelectorAll('.form-step'); let pct = 0;
    if (steps.length > 1) { let cur = 0; steps.forEach((s, i) => { if (!s.hidden) cur = i; }); pct = Math.round(((cur + 1) / steps.length) * 100); }
    else { const qs = form.querySelectorAll('.form-q:not([hidden])'); let done = 0; qs.forEach((q) => { const i = q.querySelector('input,select,textarea'); if (i && ((i.type === 'checkbox' || i.type === 'radio') ? q.querySelector(':checked') : i.value)) done++; }); pct = qs.length ? Math.round((done / qs.length) * 100) : 0; }
    bar.style.width = pct + '%'; bar.parentElement.setAttribute('aria-valuenow', String(pct));
  }
  form.addEventListener('click', () => setTimeout(progress, 0)); form.addEventListener('change', progress);

  // save progress and resume: sends what was typed, gets a private link back. The link is shown here, never emailed from this page.
  const saveBtn = document.getElementById('rh-save-btn'); const saveOut = document.getElementById('rh-save-out');
  if (saveBtn && cfg.save_url) {
    saveBtn.addEventListener('click', async () => {
      const body = { name: field('name') ? field('name').value : '', email: field('email') ? field('email').value : '', phone: field('phone') ? field('phone').value : '', resume_token: cfg.resume_token || '', step: (function () { var c = 0; form.querySelectorAll('.form-step').forEach(function (st, i) { if (!st.hidden) c = i; }); return c; })(), website: field('website') ? field('website').value : '', answers: {} };
      (cfg.fields || []).forEach((f) => {
        if (f.type === 'calculation' || f.type === 'hidden') return;
        const els = form.querySelectorAll('[name="q_' + f.key + '"]');
        if (f.type === 'address') { const a = {}; ['street', 'city', 'state', 'zip'].forEach((k) => { const e = field('q_' + f.key + '__' + k); if (e && e.value) a[k] = e.value; }); if (Object.keys(a).length) body.answers[f.key] = a; return; }
        if (!els.length) return;
        if (f.type === 'checkbox' || f.type === 'consent') { body.answers[f.key] = els[0].checked; return; }
        if (f.type === 'multiselect') { const on = Array.prototype.filter.call(els, (e) => e.checked).map((e) => e.value).filter((v) => v !== '__other__'); if (on.length) body.answers[f.key] = on; return; }
        const t = textOf('q_' + f.key); if (t === '' || t === '__other__') return;
        body.answers[f.key] = (f.type === 'number' || f.type === 'rating') ? Number(t) : t;
      });
      saveBtn.disabled = true;
      try {
        const r = await fetch(cfg.save_url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
        const j = await r.json();
        if (j.resume_url) { cfg.resume_token = j.resume_token; saveOut.hidden = false; saveOut.textContent = ''; const p = document.createElement('span'); p.textContent = (cfg.saved_label || 'Saved. Finish later with this link: '); const a = document.createElement('a'); a.href = j.resume_url; a.textContent = j.resume_url; a.className = 'rh-resume'; saveOut.appendChild(p); saveOut.appendChild(a); const h = form.querySelector('input[name="resume_token"]'); if (h) h.value = j.resume_token; }
        else { saveOut.hidden = false; saveOut.textContent = j.error || 'Could not save right now.'; }
      } catch (e) { saveOut.hidden = false; saveOut.textContent = 'Could not save right now.'; }
      saveBtn.disabled = false;
    });
  }
  refresh(); progress();
  if (cfg.resume_step > 0) { const next = document.getElementById('step-next'); for (let i = 0; i < cfg.resume_step && next && !next.hidden; i++) next.click(); progress(); }
}

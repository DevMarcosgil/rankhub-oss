// Job Board "Peek" (jn104): a scan-friendly summary of one job, built from the Job page JSON
// (?format=json). Empty fields are left out. Money is omitted when the role cannot see it
// (extra.money_hidden, set by team.hideMoney and the JSON money net). No new job fields:
// Repair Description is field_jobs.description, already on the edit form and in sheet sync.
//
// Dates the job already stores, in the words a roofer uses on the truck:
//   Sold        Sales Date (date_sales)
//   Scheduled   Build Start Date, until the job is In Progress (that date is what scheduling writes)
//   Started     the same Build Start Date once work has started
//   Completed   Date Completed
// Contract, permit and material-delivery dates show only when they are filled in.

export const NOTE_LIMIT = 3;
const STARTED = new Set(['In Progress', 'Completed', 'Invoiced', 'Paid']);

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const usd = (c) => '$' + (Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const maskMoney = (s) => String(s ?? '').replace(/\$\s?[\d,]+(?:\.\d+)?/g, '$***');

export function ymd(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

export function prettyDate(v) {
  const iso = ymd(v);
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

function filled(v) {
  return v != null && String(v).trim() !== '';
}

function telHref(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/[^\d+]/g, '');
  digits = digits.startsWith('+') ? `+${digits.slice(1).replace(/\+/g, '')}` : digits.replace(/\+/g, '');
  if (digits.replace(/\D/g, '').length < 7) return '';
  return `tel:${digits}`;
}

function mailHref(email) {
  const e = String(email || '').trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e)) return '';
  return `mailto:${e}`;
}

function mapsHref(job) {
  const addr = String(job.address || '').trim();
  const lat = job.lat != null && job.lat !== '' ? Number(job.lat) : NaN;
  const lng = job.lng != null && job.lng !== '' ? Number(job.lng) : NaN;
  const q = Number.isFinite(lat) && Number.isFinite(lng) ? `${lat},${lng}` : addr;
  if (!q) return '';
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

function safeJobHref(href) {
  const h = String(href || '');
  return h.startsWith('/field/job?') ? h : '/field/job';
}

function squaresLabel(v) {
  if (!filled(v)) return '';
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : String(v).trim();
}

// Rows for the Dates section. A blank date is not a row.
export function peekDates(job) {
  const rows = [];
  const push = (label, key) => { const iso = ymd(job[key]); if (iso) rows.push([label, prettyDate(iso)]); };
  push('Sold', 'date_sales');
  if (ymd(job.date_build_start)) rows.push([STARTED.has(job.status) ? 'Started' : 'Scheduled', prettyDate(job.date_build_start)]);
  push('Completed', 'date_completed');
  push('Contract', 'date_contract');
  push('Permit', 'date_permit_app');
  push('Materials', 'date_material_del');
  return rows;
}

function moneyRows(record, hidden) {
  if (hidden) return [];
  const t = record.totals;
  const m = t && t.money;
  const job = record.job || {};
  const rows = [];
  const price = m && m.price_cents != null ? m.price_cents : (job.price_cents != null ? job.price_cents : null);
  if (price != null) rows.push(['Price', usd(price)]);
  const costs = m && m.total_cost_cents != null ? m.total_cost_cents : (t && t.spent != null ? t.spent : null);
  if (costs != null && !(costs === 0 && price == null)) rows.push(['Costs', usd(costs)]);
  const owed = m && m.outstanding_cents != null ? m.outstanding_cents : null;
  if (owed != null) rows.push(['Balance owed', usd(owed)]);
  else if ((!m || m.outstanding_cents == null) && t && t.balance_due != null && t.billed) rows.push(['Balance owed', usd(t.balance_due)]);
  return rows;
}

function qpOf(href, key) {
  return new URLSearchParams(String(href || '').split('?')[1] || '').get(key) || '';
}

function peekCanEdit(vm, j) {
  return !!(vm && vm.extra && vm.extra.perms && vm.extra.perms.jobs_edit) && !!(j && !j.deleted_at);
}

function latestNotes(log) {
  const notes = (Array.isArray(log) ? log : []).filter((l) => l && l.kind === 'note' && filled(l.said));
  notes.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
  return notes.slice(0, NOTE_LIMIT);
}

function section(title, inner) {
  if (!inner) return '';
  return `<section class="peek-sec"><h4>${esc(title)}</h4>${inner}</section>`;
}

function kv(rows) {
  if (!rows.length) return '';
  return `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
}

function linkBtn(href, label, ghost) {
  return `<a class="${ghost ? 'btn-ghost' : 'btn'}" href="${esc(href)}">${esc(label)}</a>`;
}

// HTML for the slide-over body. `href` is the job page (/field/job?project=&job=).
export function renderPeek(vm, href) {
  const r = vm && vm.extra && vm.extra.record;
  if (!r || !r.job) return `<p class="muted">${esc((vm && vm.message) || 'Not found')}</p>`;
  const j = r.job;
  const hidden = !!(vm.extra.money_hidden);
  const text = (s) => (hidden ? maskMoney(s) : String(s ?? ''));
  const jobHref = safeJobHref(href);
  const chips = [`<span class="chip">${esc(j.status || 'No status')}</span>`];
  if (filled(j.type)) chips.push(`<span class="chip">${esc(j.type)}</span>`);
  if (j.days_in_status != null && j.days_in_status !== '') chips.push(`<span class="chip">${esc(j.days_in_status)} days</span>`);
  const cp = r.checklist_progress;
  if (cp && Number(cp.total) > 0) chips.push(`<span class="chip">${esc(cp.label || `${cp.done}/${cp.total}`)} checklist</span>`);

  let html = `<header class="peek-head"><h3 class="mono" id="field-slideover-title">${esc(j.job_code || 'Job')}</h3><p class="peek-chips">${chips.join('')}</p></header>`;

  // Status move (audit D8): the ROS Peek has one; the Classic Quick look only had links out.
  // Same moveJob the board and job page use, guarded by the status on screen.
  const statuses = Array.isArray(vm.extra.statuses) ? vm.extra.statuses : [];
  if (peekCanEdit(vm, j) && statuses.length) {
    html += `<form class="peek-move" data-peek-move data-project="${esc(qpOf(jobHref, 'project'))}" data-job="${esc(qpOf(jobHref, 'job'))}">
      <label>Move to <select name="status">${statuses.map((s) => `<option value="${esc(s)}"${s === j.status ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select></label>
      <input type="hidden" name="expected_status" value="${esc(j.status || '')}">
      <button class="btn-ghost" type="submit">Move</button>
      <p class="peek-error" data-peek-move-error role="alert" hidden></p>
    </form>`;
  }

  const tabHref = (tab) => (jobHref.includes('?') ? `${jobHref}&tab=${tab}` : jobHref);
  const canEdit = peekCanEdit(vm, j);
  const qp = new URLSearchParams(jobHref.split('?')[1] || '');
  const pid = qp.get('project') || '';
  const jid = qp.get('job') || String(j.id || '');

  const name = filled(j.customer_name) ? j.customer_name : '';
  const phone = filled(j.customer_phone) ? String(j.customer_phone).trim() : '';
  const email = filled(j.customer_email) ? String(j.customer_email).trim() : '';
  if (name || phone || email) {
    const actions = [];
    const tel = telHref(phone);
    if (tel) actions.push(linkBtn(tel, `Call ${phone}`, true));
    const mail = mailHref(email);
    if (mail) actions.push(linkBtn(mail, email, true));
    else if (email) actions.push(`<span>${esc(email)}</span>`);
    html += section('Customer', `${name ? `<p class="peek-name" data-peek-customer-name>${esc(name)}</p>` : ''}${actions.length ? `<p class="peek-actions">${actions.join(' ')}</p>` : ''}`);
  }

  // Change customer (Dec 20, 2026): same reassignment as the job page — pick an existing contact or
  // add a new one; the server refuses the person already on the job and writes the audit note.
  if (canEdit) {
    html += section('Change customer', `<details class="peek-change"><summary>${name ? 'Change who this job is for' : 'Add a customer'}</summary>
    <form data-peek-customer data-project="${esc(pid)}" data-job="${esc(jid)}">
      <label>Find a customer<input type="search" class="peek-cust-q" autocomplete="off" placeholder="Type a name, phone or email"></label>
      <input type="hidden" name="contact_id" value="">
      <ul class="peek-cust-results" data-peek-cust-results hidden></ul>
      <details><summary>Or add a new customer</summary>
        <label>Name<input name="customer_name" maxlength="160" autocomplete="off"></label>
        <label>Phone<input name="customer_phone" maxlength="40" autocomplete="off"></label>
        <label>Email<input name="customer_email" type="email" maxlength="254" autocomplete="off"></label>
        <label>Address<input name="customer_address" maxlength="300" autocomplete="off"></label>
      </details>
      <p class="peek-error" data-peek-cust-error role="alert" hidden></p>
      <p class="peek-saved" data-peek-cust-saved hidden></p>
      <button class="btn" type="submit">Save customer</button>
      <p class="peek-hint">The job number stays the same; a note in the Job Log records the change.</p>
    </form></details>`);
  }

  const maps = mapsHref(j);
  const addr = filled(j.address) ? String(j.address).trim() : '';
  if (maps) {
    const label = addr || 'Open in Maps';
    html += section('Address', `<p class="peek-actions"><a href="${esc(maps)}">${esc(label)}</a></p>`);
  }

  if (filled(j.description)) html += section('Scope of work', `<p class="peek-scope">${esc(text(j.description))}</p>`);

  const details = [];
  if (filled(j.company)) details.push(['Company', j.company]);
  if (filled(j.sales_rep)) details.push(['Sales rep', j.sales_rep]);
  if (filled(j.crew)) details.push(['Crew', j.crew]);
  if (filled(j.lead_source)) details.push(['Lead source', j.lead_source]);
  const sq = squaresLabel(j.squares);
  if (sq) details.push(['Squares', sq]);
  html += section('Details', kv(details));

  html += section('Dates', kv(peekDates(j)));
  html += section('Money', kv(moneyRows(r, hidden)));

  // Notes: the latest 3 under a working composer (Dec 20, 2026). The composer posts to the same
  // /field/job add-note action the job page's Log tab uses — no parallel store. The textarea keeps
  // its text until the save is confirmed; a failure shows its message right here in the panel.
  const notes = latestNotes(r.log);
  if (notes.length || canEdit) {
    let inner = '';
    if (notes.length) {
      inner += `<ul class="peek-notes" data-peek-notes>${notes.map((l) => {
        const when = filled(l.when_et) ? `<p class="muted mono">${esc(l.when_et)} ET</p>` : '';
        const next = filled(l.next_action) ? `<p class="muted">Next: ${esc(text(l.next_action))}</p>` : '';
        return `<li>${when}<p>${esc(text(l.said))}</p>${next}</li>`;
      }).join('')}</ul>`;
    }
    if (canEdit) {
      inner += `<form class="peek-note-form" data-peek-note data-project="${esc(pid)}" data-job="${esc(jid)}">
      <label>Add a note<textarea name="said" rows="3" maxlength="5000"></textarea></label>
      <p class="peek-hint">Start a note with "Muse:" and Muse will act on it.</p>
      <p class="peek-error" data-peek-note-error role="alert" hidden></p>
      <p class="peek-saved" data-peek-note-saved hidden>Note saved.</p>
      <button class="btn" type="submit">Save note</button>
    </form>`;
    }
    inner += `<p class="peek-more"><a href="${esc(tabHref('log'))}">View all notes</a></p>`;
    html += section('Notes', inner);
  }

  const docs = Array.isArray(r.estimates) ? r.estimates.length : 0;
  if (docs) html += `<p class="muted peek-docs"><a href="${esc(tabHref('estimates'))}">${docs} estimate${docs === 1 ? '' : 's'} &amp; invoice${docs === 1 ? '' : 's'}</a></p>`;

  html += `<p class="peek-foot">${linkBtn(jobHref, 'Open job', false)}${canEdit ? ` <button type="button" class="btn-ghost" data-peek-trash data-project="${esc(pid)}" data-job="${esc(jid)}">Move to trash</button>` : ''}</p>${canEdit ? '<p class="peek-error" data-peek-trash-error role="alert" hidden></p>' : ''}`;
  return html;
}

function mount() {
  if (typeof document === 'undefined') return;
  const panel = document.getElementById('field-slideover');
  const body = document.getElementById('field-slideover-body');
  const board = document.querySelector('.field-board');
  const backdrop = document.getElementById('field-slideover-backdrop');
  if (!panel || !body || !board) return;
  let opener = null;
  const close = () => {
    panel.hidden = true;
    if (backdrop) backdrop.hidden = true;
    const back = opener;
    opener = null;
    back?.focus();
  };
  document.getElementById('field-slideover-close')?.addEventListener('click', close);
  backdrop?.addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) close(); });
  board.addEventListener('click', async (e) => {
    const btn = e.target.closest('.field-peek');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const href = `/field/job?project=${encodeURIComponent(board.dataset.project || '')}&job=${encodeURIComponent(btn.dataset.job)}`;
    opener = btn;
    if (backdrop) backdrop.hidden = false;
    panel.hidden = false;
    body.innerHTML = '<p class="muted">Loading…</p>';
    document.getElementById('field-slideover-close')?.focus();
    try {
      const res = await fetch(`${href}&format=json`, { credentials: 'same-origin', headers: { accept: 'application/json' } });
      body.innerHTML = renderPeek(await res.json(), href);
    } catch {
      body.innerHTML = `<p class="muted">Could not load this job. <a href="${esc(href)}">Open it</a>.</p>`;
    }
  });

  // ---- Quick View writes (Dec 20, 2026): note composer, change customer, move to trash ----
  // Every write posts to the job page's own /field/job actions with the page's CSRF token (meta),
  // exactly like the job page's forms; failures surface in the panel, never silently.
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  const showErr = (el, msg) => { if (!el) return; el.hidden = !msg; el.textContent = msg || ''; };
  async function postJob(fields) {
    const form = new URLSearchParams(fields);
    form.set('_csrf', csrf());
    const res = await fetch('/field/job?format=json', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-csrf-token': csrf(), accept: 'application/json' },
      body: form,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) throw new Error((json && (json.error || json.message)) || `Save failed (${res.status}). Reload the page and try again.`);
    return json;
  }

  body.addEventListener('submit', async (e) => {
    const moveForm = e.target.closest('[data-peek-move]');
    if (moveForm) {
      e.preventDefault();
      const errEl = moveForm.querySelector('[data-peek-move-error]');
      showErr(errEl, '');
      const fd = new FormData(moveForm);
      const btn = moveForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await postJob({ project: moveForm.dataset.project, action: 'move', job_id: moveForm.dataset.job, tab: 'overview', status: String(fd.get('status') || ''), expected_status: String(fd.get('expected_status') || '') });
        window.location.reload(); // the board re-reads with the job in its new column
      } catch (err) {
        if (btn) btn.disabled = false;
        showErr(errEl, err.message);
      }
      return;
    }
    const noteForm = e.target.closest('[data-peek-note]');
    if (noteForm) {
      e.preventDefault();
      const errEl = noteForm.querySelector('[data-peek-note-error]');
      const savedEl = noteForm.querySelector('[data-peek-note-saved]');
      const area = noteForm.querySelector('textarea[name="said"]');
      const said = String(area?.value || '').trim();
      showErr(errEl, ''); if (savedEl) savedEl.hidden = true;
      if (!said) { showErr(errEl, 'Write the note first.'); return; }
      const btn = noteForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await postJob({ project: noteForm.dataset.project, action: 'add-note', job_id: noteForm.dataset.job, tab: 'log', said });
        // Confirmed: only now does the textarea clear, and the note joins the latest-3 list.
        if (area) area.value = '';
        if (savedEl) savedEl.hidden = false;
        let list = body.querySelector('[data-peek-notes]');
        if (!list) {
          list = document.createElement('ul');
          list.className = 'peek-notes';
          list.setAttribute('data-peek-notes', '');
          noteForm.before(list);
        }
        const li = document.createElement('li');
        const p = document.createElement('p');
        p.textContent = said;
        li.appendChild(p);
        list.prepend(li);
        while (list.children.length > NOTE_LIMIT) list.lastElementChild.remove();
      } catch (err) {
        showErr(errEl, err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
      return;
    }
    const custForm = e.target.closest('[data-peek-customer]');
    if (custForm) {
      e.preventDefault();
      const errEl = custForm.querySelector('[data-peek-cust-error]');
      const savedEl = custForm.querySelector('[data-peek-cust-saved]');
      showErr(errEl, ''); if (savedEl) savedEl.hidden = true;
      const fd = new FormData(custForm);
      const fields = { project: custForm.dataset.project, action: 'change-customer', job_id: custForm.dataset.job, tab: 'overview' };
      for (const k of ['contact_id', 'customer_name', 'customer_phone', 'customer_email', 'customer_address']) {
        const v = String(fd.get(k) || '').trim();
        if (v) fields[k] = v;
      }
      if (!fields.contact_id && !fields.customer_name) { showErr(errEl, 'Pick an existing customer or enter a new one.'); return; }
      const btn = custForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await postJob(fields);
        const nameEl = body.querySelector('[data-peek-customer-name]');
        const picked = custForm.querySelector('.peek-cust-q')?.value || fields.customer_name;
        if (nameEl && picked) nameEl.textContent = picked;
        if (savedEl) { savedEl.textContent = 'Customer changed. A note in the Job Log records it.'; savedEl.hidden = false; }
      } catch (err) {
        showErr(errEl, err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    }
  });

  // Customer search for the change-customer picker: the job page's own pick endpoint.
  let custTimer = null;
  body.addEventListener('input', (e) => {
    const q = e.target.closest('.peek-cust-q');
    if (!q) return;
    const form = q.closest('[data-peek-customer]');
    const list = form?.querySelector('[data-peek-cust-results]');
    const idInput = form?.querySelector('input[name="contact_id"]');
    if (!form || !list) return;
    if (idInput) idInput.value = '';
    clearTimeout(custTimer);
    custTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/field/job?format=json&project=${encodeURIComponent(form.dataset.project)}&pick=customers&q=${encodeURIComponent(q.value.slice(0, 80))}`, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        const json = await res.json().catch(() => null);
        const items = (json && json.extra && json.extra.customers) || [];
        list.replaceChildren();
        if (!items.length) {
          const li = document.createElement('li');
          li.className = 'muted';
          li.textContent = 'No matching customer. Add a new one below.';
          list.appendChild(li);
        }
        for (const c of items) {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'link';
          b.textContent = [c.name, c.company, c.phone, c.email].filter(Boolean).join(' · ');
          b.addEventListener('click', () => {
            if (idInput) idInput.value = String(c.id);
            q.value = c.name || '';
            list.hidden = true;
          });
          li.appendChild(b);
          list.appendChild(li);
        }
        list.hidden = false;
      } catch { /* the list just stays as it was; saving still validates on the server */ }
    }, 200);
  });

  body.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-peek-trash]');
    if (!btn) return;
    const errEl = body.querySelector('[data-peek-trash-error]');
    showErr(errEl, '');
    const msg = 'Move this job to the trash? It leaves the board and every total; it can be restored from Trash.';
    const ok = typeof window.rhConfirm === 'function' ? await window.rhConfirm(msg, { title: 'Move to trash', confirmLabel: 'Move to trash', danger: true }) : window.confirm(msg);
    if (!ok) return;
    btn.disabled = true;
    try {
      await postJob({ project: btn.dataset.project, action: 'trash', job_id: btn.dataset.job, tab: 'overview' });
      window.location.reload(); // the board re-reads without the trashed job
    } catch (err) {
      btn.disabled = false;
      showErr(errEl, err.message);
    }
  });
}

mount();

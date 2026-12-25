/**
 * RankHub ROS — Full-Suite Client Controller (Apps 1-10)
 * Strict CSP: zero inline handlers, X-CSRF-Token + credentials:'same-origin' on every POST,
 * visible plain-English status/error banners (including HTTP 409 refusals).
 */
(function initRosFullSuiteClient() {
  if (typeof document === 'undefined') return;

  // Copy buttons (Settings > API & MCP): data-copy-text carries the text, or data-copy-target
  // names the element whose text is copied. Same contract as the Classic shell's public/app.js.
  document.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-copy-text], [data-copy-target]');
    if (!btn || !navigator.clipboard) return;
    let text = btn.getAttribute('data-copy-text');
    if (text == null) { const el = document.querySelector(btn.getAttribute('data-copy-target') || ''); text = el ? el.textContent.trim() : ''; }
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      const done = btn.getAttribute('data-copied-label');
      if (!done) return;
      const old = btn.textContent; btn.textContent = done;
      setTimeout(() => { btn.textContent = old; }, 1500);
    }).catch(() => {});
  });

  const spanish = document.documentElement?.lang === 'es';
  function failure(err, fallback) {
    if (!spanish) return err.message;
    if ([401, 403].includes(err.status)) return 'Comprueba tu sesión y tus permisos.';
    if (err.status === 404) return 'Este registro ya no está disponible en esta empresa.';
    if (err.status === 409) return 'Hay un conflicto. Actualiza la página y comprueba los cambios antes de repetir la acción.';
    return fallback;
  }

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  }

  async function postRosJson(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': getCsrfToken(),
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.error || data.message || `Request failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function showStatus(el, message, isError) {
    if (!el) return;
    el.hidden = false;
    el.textContent = message;
    el.classList.toggle('is-error', Boolean(isError));
    el.classList.toggle('is-success', !isError);
  }

  // 1. Star / Unstar job toggle (fixes silent unstar bug)
  document.addEventListener('click', async (ev) => {
    const starBtn = ev.target.closest('[data-ros-star-toggle]');
    if (starBtn) {
      const jobId = Number(starBtn.getAttribute('data-job-id'));
      const project = Number(starBtn.getAttribute('data-project-id'));
      const nextStarred = starBtn.getAttribute('data-starred') !== '1';
      starBtn.disabled = true;
      try {
        const saved = await postRosJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/star`, {
          project,
          starred: nextStarred,
        });
        if (saved.ok !== true || saved.starred !== nextStarred) throw new Error('Could not confirm the change.');
        starBtn.closest('[data-ros-job-card]')?.setAttribute('data-starred', String(nextStarred));
        starBtn.setAttribute('data-starred', nextStarred ? '1' : '0');
        starBtn.setAttribute('aria-pressed', nextStarred ? 'true' : 'false');
        starBtn.textContent = document.documentElement.lang === 'es'
          ? (nextStarred ? '★ Destacado' : '☆ Destacar')
          : (nextStarred ? '★ Starred' : '☆ Star');
      } catch (err) {
        starBtn.title = failure(err, 'No se pudo confirmar el cambio.');
        starBtn.textContent = spanish ? 'Reintentar' : 'Retry';
      } finally {
        starBtn.disabled = false;
      }
      return;
    }

    // 1b. Peek: expand a job card in place (what the job is about + status move)
    const peekBtn = ev.target.closest('[data-ros-peek-toggle]');
    if (peekBtn) {
      const card = peekBtn.closest('[data-ros-job-card]');
      const panel = card ? card.querySelector('[data-ros-peek]') : null;
      if (panel) {
        const open = panel.hidden;
        panel.hidden = !open;
        peekBtn.setAttribute('aria-expanded', String(open));
        peekBtn.textContent = open ? 'Hide' : 'Peek';
      }
      return;
    }

    // 2. Convert Call to Job (1-tap)
    const callToJobBtn = ev.target.closest('[data-ros-call-to-job]');
    if (callToJobBtn) {
      const callId = Number(callToJobBtn.getAttribute('data-call-id'));
      const project = Number(callToJobBtn.getAttribute('data-project-id'));
      const callerName = callToJobBtn.getAttribute('data-caller-name') || 'New Caller';
      const phone = callToJobBtn.getAttribute('data-caller-phone') || '';
      callToJobBtn.disabled = true;
      try {
        const result = await postRosJson(`/api/ros/v2/calls/${encodeURIComponent(String(callId))}/to-job`, {
          project,
          title: `Estimate for ${callerName}`,
          customer_name: callerName,
          phone,
        });
        if (!result.ok || !result.job?.id) throw new Error('Job could not be confirmed.');
        window.location.assign('/ros/jobs/' + Number(result.job.id) + '?project=' + project);
      } catch (err) {
        callToJobBtn.disabled = false;
        callToJobBtn.textContent = spanish ? 'Reintentar' : 'Retry';
        callToJobBtn.title = failure(err, 'Revisa los trabajos antes de volver a intentarlo.');
      }
    }
  });

  // Move to trash / Archive (Dec 20, 2026): in-page confirm (never the native dialog that can be
  // suppressed silently), POST, then leave the surface the job just left — the list loses the
  // card, the detail page returns to the jobs list. Refusals show in the banner.
  document.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-ros-danger-btn]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const jobId = Number(btn.getAttribute('data-job-id'));
    const project = Number(btn.getAttribute('data-project-id'));
    const wrap = btn.closest('.ros-danger-actions') || btn.parentElement;
    const banner = wrap?.querySelector('[data-ros-danger-banner]');
    const isTrash = action === 'trash';
    const msg = isTrash
      ? 'Move this job to the trash? It leaves the board and every total; it can be restored from Trash.'
      : 'Archive this job? It becomes read-only.';
    const ok = typeof window.rhConfirm === 'function'
      ? await window.rhConfirm(msg, { title: isTrash ? 'Move to trash' : 'Archive job', confirmLabel: isTrash ? 'Move to trash' : 'Archive', danger: isTrash })
      : window.confirm(msg);
    if (!ok) return;
    btn.disabled = true;
    try {
      const saved = await postRosJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/${isTrash ? 'trash' : 'archive'}`, { project, confirmed: true });
      if (!saved.ok) throw new Error('Could not confirm the change.');
      const card = btn.closest('[data-ros-job-card]');
      if (card) {
        card.remove();
      } else {
        window.location.assign(`/ros/jobs?project=${project}`);
      }
    } catch (err) {
      btn.disabled = false;
      showStatus(banner, err.message, true);
    }
  });

  // Change-customer picker: search this project's contacts through the job page's own search.
  let custTimer = null;
  document.addEventListener('input', (ev) => {
    const q = ev.target.closest('[data-ros-cust-q]');
    if (!q) return;
    const form = q.closest('[data-ros-customer-form]');
    const list = form?.querySelector('[data-ros-cust-results]');
    const idInput = form?.querySelector('[data-ros-cust-id]');
    if (!form || !list) return;
    if (idInput) idInput.value = '';
    clearTimeout(custTimer);
    custTimer = setTimeout(async () => {
      try {
        const jobId = encodeURIComponent(form.getAttribute('data-job-id') || '');
        const project = encodeURIComponent(form.getAttribute('data-project-id') || '');
        const res = await fetch(`/api/ros/v2/jobs/${jobId}/customers?project=${project}&q=${encodeURIComponent(q.value.slice(0, 80))}`, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        const json = await res.json().catch(() => ({}));
        const items = Array.isArray(json.customers) ? json.customers : [];
        list.replaceChildren();
        if (!items.length) {
          const li = document.createElement('li');
          li.className = 'ros-muted';
          li.textContent = spanish ? 'Sin coincidencias. Agrega un cliente nuevo abajo.' : 'No matching customer. Add a new one below.';
          list.appendChild(li);
        }
        for (const c of items) {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'ros-secondary-btn';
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
      } catch { /* the list stays as it was; the server still validates the save */ }
    }, 200);
  });

  // A lost response must not create a second receipt on retry.
  const receipts = new WeakMap();

  function lockForm(form, locked) {
    form.dataset.saving = locked ? '1' : '0';
    const button = form.querySelector('[type="submit"]');
    if (button) button.disabled = locked;
  }

  // 3. Job Note form
  document.addEventListener('submit', async (ev) => {
    // Job status switcher (peek panel + job page): free move to any board
    // status, guarded by the status the user saw; 409s surface in the banner.
    const statusForm = ev.target.closest('[data-ros-status-form]');
    if (statusForm) {
      ev.preventDefault();
      const jobId = Number(statusForm.getAttribute('data-job-id'));
      const project = Number(statusForm.getAttribute('data-project-id'));
      const select = statusForm.querySelector('[data-ros-status-select]');
      const expectedEl = statusForm.querySelector('[data-ros-status-expected]');
      const banner = statusForm.querySelector('[data-ros-status-banner]');
      const submitBtn = statusForm.querySelector('button[type="submit"]');
      const status = select ? select.value : '';
      const expected = expectedEl ? expectedEl.value : '';
      if (submitBtn) submitBtn.disabled = true;
      try {
        const saved = await postRosJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/status`, {
          project,
          status,
          expected_status: expected,
        });
        if (!saved.ok || saved.status !== status) throw new Error('Could not confirm the change.');
        if (expectedEl) expectedEl.value = saved.status;
        const root = statusForm.closest('[data-ros-job-card], [data-ros-job-detail]') || statusForm;
        root.querySelectorAll('[data-ros-job-status]').forEach((el) => { el.textContent = saved.status; });
        // D5: the next-step button was computed for the OLD stage — hide it rather than leave a
        // stale action whose label/target no longer fits (it re-renders correctly on reload).
        root.querySelectorAll('[data-ros-next-step]').forEach((el) => { el.hidden = true; });
        // D5: the jobs list's stage pills carry counts; move one count from the old stage's pill
        // to the new stage's pill so the chips agree with the board without a reload.
        if (expected && expected !== saved.status) {
          document.querySelectorAll('.ros-tab-pill').forEach((pill) => {
            const label = pill.querySelector('span')?.textContent?.trim();
            const badge = pill.querySelector('.ros-badge');
            if (!badge || !label) return;
            const n = Number(badge.textContent) || 0;
            if (label === expected) badge.textContent = String(Math.max(0, n - 1));
            if (label === saved.status) badge.textContent = String(n + 1);
          });
        }
        showStatus(banner, `Moved to ${saved.status}.`, false);
      } catch (err) {
        showStatus(banner, err.message, true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
      return;
    }

    const noteForm = ev.target.closest('[data-ros-note-form]');
    if (noteForm) {
      ev.preventDefault();
      const jobId = Number(noteForm.getAttribute('data-job-id'));
      const project = Number(noteForm.getAttribute('data-project-id'));
      const statusEl = noteForm.querySelector('[data-ros-note-status]');
      const bodyInput = noteForm.querySelector('[name="body"]');
      const body = bodyInput ? bodyInput.value : '';
      try {
        await postRosJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/notes`, {
          project,
          body,
        });
        if (bodyInput) bodyInput.value = '';
        // D6: the saved note joins the on-page list at once (it used to appear only after reload).
        const detail = noteForm.closest('[data-ros-job-detail]');
        const list = detail?.querySelector('[data-ros-notes-list]');
        if (list && body.trim()) {
          const li = document.createElement('li');
          li.className = 'ros-list-item';
          li.textContent = body;
          list.prepend(li);
          detail.querySelector('[data-ros-notes-empty]')?.remove();
        }
        showStatus(statusEl, spanish ? 'Nota guardada.' : 'Note saved.', false);
      } catch (err) {
        showStatus(statusEl, failure(err, 'No se pudo confirmar la nota. Revisa el trabajo antes de volver a intentarlo.'), true);
      }
      return;
    }

    // Change customer (Dec 20, 2026): pick an existing contact or create a new one; the server
    // refuses the person already on the job, and its message lands in the banner.
    const jobCustForm = ev.target.closest('[data-ros-customer-form]');
    if (jobCustForm) {
      ev.preventDefault();
      const jobId = Number(jobCustForm.getAttribute('data-job-id'));
      const project = Number(jobCustForm.getAttribute('data-project-id'));
      const banner = jobCustForm.querySelector('[data-ros-cust-banner]');
      const fd = new FormData(jobCustForm);
      const payload = { project, revision: Number(jobCustForm.getAttribute('data-job-revision')) || undefined };
      const contactId = Number(fd.get('contact_id') || 0) || null;
      if (contactId) payload.contact_id = contactId;
      else {
        payload.customer_name = String(fd.get('customer_name') || '');
        payload.customer_phone = String(fd.get('customer_phone') || '');
        payload.customer_email = String(fd.get('customer_email') || '');
        payload.customer_address = String(fd.get('customer_address') || '');
      }
      const submitBtn = jobCustForm.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const saved = await postRosJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/customer`, payload);
        if (!saved.ok) throw new Error('Could not confirm the change.');
        const root = jobCustForm.closest('[data-ros-job-card], [data-ros-job-detail]') || document;
        const nameEl = root.querySelector('[data-ros-customer-name]');
        if (nameEl && saved.customer_name) nameEl.textContent = saved.customer_name;
        showStatus(banner, spanish ? 'Cliente actualizado.' : 'Customer changed. A note in the Job Log records it.', false);
      } catch (err) {
        showStatus(banner, err.message, true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
      return;
    }

    // 4. Schedule Quick-Assign form
    const schedForm = ev.target.closest('[data-ros-schedule-form]');
    if (schedForm) {
      ev.preventDefault();
      if (schedForm.dataset.saving === '1') return;
      lockForm(schedForm, true);
      const project = Number(schedForm.getAttribute('data-project-id'));
      const statusEl = schedForm.querySelector('[data-ros-schedule-status]');
      const fd = new FormData(schedForm);
      try {
        const result = await postRosJson('/api/ros/v2/schedule/assign', {
          project,
          job_id: Number(fd.get('job_id')),
          date: String(fd.get('date') || ''),
          start_time: String(fd.get('start_time') || '08:00'),
          end_time: String(fd.get('end_time') || '12:00'),
          crew_note: String(fd.get('crew_note') || ''),
        });
        if (!result.ok || !result.schedule?.id) throw new Error('Could not confirm the visit. Check the schedule.');
        const query = new URLSearchParams({ project: String(project), view: 'day', date: String(fd.get('date')) });
        window.location.assign('/ros/schedule?' + query);
      } catch (err) {
        lockForm(schedForm, false);
        showStatus(statusEl, failure(err, 'No se pudo confirmar la visita. Revisa el horario.'), true);
      }
      return;
    }

    // 5. + Add Customer form
    const custForm = ev.target.closest('[data-ros-add-customer-form]');
    if (custForm) {
      ev.preventDefault();
      if (custForm.dataset.saving === '1') return;
      lockForm(custForm, true);
      const project = Number(custForm.getAttribute('data-project-id'));
      const statusEl = custForm.querySelector('[data-ros-add-customer-status]');
      const fd = new FormData(custForm);
      try {
        const saved = await postRosJson('/api/ros/v2/customers', {
          project,
          name: String(fd.get('name') || ''),
          phone: String(fd.get('phone') || ''),
          email: String(fd.get('email') || ''),
          address: String(fd.get('address') || ''),
        });
        if (!saved.ok || !Number.isSafeInteger(Number(saved.customer?.id)) || Number(saved.customer.id) < 1) {
          throw new Error('Check the customer list before retrying.');
        }
        window.location.assign('/ros/customers/' + Number(saved.customer.id) + '?project=' + project);
      } catch (err) {
        lockForm(custForm, false);
        showStatus(statusEl, failure(err, 'Revisa los datos y la lista de clientes antes de volver a intentarlo.'), true);
      }
      return;
    }

    // 6. Attach Unattached Photo/Scan Draft to Job
    const attachForm = ev.target.closest('[data-ros-attach-draft-form]');
    if (attachForm) {
      ev.preventDefault();
      if (attachForm.dataset.saving === '1') return;
      lockForm(attachForm, true);
      const draftId = Number(attachForm.getAttribute('data-draft-id'));
      const project = Number(attachForm.getAttribute('data-project-id'));
      const statusEl = attachForm.closest('.ros-drafts-tray')?.querySelector('[data-ros-attach-status]');
      const fd = new FormData(attachForm);
      try {
        const saved = await postRosJson('/api/ros/v2/capture/attach', {
          project,
          draft_id: draftId,
          job_id: Number(fd.get('job_id')),
        });
        if (!saved.ok || saved.attached?.draft_id !== draftId || saved.attached.job_id !== Number(fd.get('job_id'))) {
          throw new Error('Check the job before retrying.');
        }
        // Read back both the remaining drafts and the recent photo list.
        window.location.reload();
      } catch (err) {
        lockForm(attachForm, false);
        showStatus(statusEl, failure(err, 'Revisa las fotos del trabajo antes de volver a intentarlo.'), true);
      }
      return;
    }

    // 7. Record Payment form
    const payForm = ev.target.closest('[data-ros-record-payment-form]');
    if (payForm) {
      ev.preventDefault();
      if (payForm.dataset.saving === '1') return;
      const project = Number(payForm.getAttribute('data-project-id'));
      const statusEl = payForm.querySelector('[data-ros-payment-status]');
      const fd = new FormData(payForm);
      const amount = String(fd.get('amount_dollars') || '').trim();
      const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount);
      const amountCents = parts && Number(parts[1] + (parts[2] || '').padEnd(2, '0'));
      if (!Number.isSafeInteger(amountCents) || amountCents < 1) {
        showStatus(statusEl, spanish ? 'Ingresa un importe positivo en dólares y centavos.' : 'Enter a positive amount in dollars and cents.', true);
        return;
      }
      const payload = {
        project,
        invoice_id: Number(fd.get('invoice_id')),
        amount_cents: amountCents,
        method: String(fd.get('method') || 'check'),
        note: String(fd.get('note') || '').trim(),
      };
      lockForm(payForm, true);
      try {
        const fingerprint = JSON.stringify(payload);
        let receipt = receipts.get(payForm);
        if (!receipt || receipt.fingerprint !== fingerprint) {
          receipt = { fingerprint, key: crypto.randomUUID() };
          receipts.set(payForm, receipt);
        }
        const result = await postRosJson('/api/ros/v2/payments/record', { ...payload, request_id: receipt.key });
        if (!result.ok || Number(result.payment?.id) !== payload.invoice_id) {
          throw new Error('Could not confirm payment. Check the invoice before trying again.');
        }
        payForm.reset();
        showStatus(statusEl, spanish ? 'Pago registrado.' : 'Payment recorded.', false);
        window.location.reload();
      } catch (err) {
        lockForm(payForm, false);
        showStatus(statusEl, failure(err, 'No se pudo confirmar el pago. Revisa la factura antes de volver a intentarlo.'), true);
      }
    }
  });

  // Job photo tile (ported from the Beattyville facility page .slider):
  // one photo in a frame; prev/next buttons + touch swipe cycle with
  // wrap-around and keep the "n / N" count and caption in step. Tiles with
  // a single photo render no controls and stay inert.
  document.querySelectorAll('[data-ros-photo-tile]').forEach((tile) => {
    let urls = [];
    let caps = [];
    try { urls = JSON.parse(tile.dataset.photos || '[]'); } catch { urls = []; }
    try { caps = JSON.parse(tile.dataset.captions || '[]'); } catch { caps = []; }
    if (urls.length < 2) return;
    const img = tile.querySelector('img');
    const count = tile.querySelector('.ros-photo-count');
    const caption = tile.querySelector('.ros-photo-caption');
    if (!img) return;
    let i = 0;
    const show = (n) => {
      i = ((n % urls.length) + urls.length) % urls.length;
      img.src = urls[i];
      if (caps[i]) img.alt = caps[i];
      if (count) count.textContent = `${i + 1} / ${urls.length}`;
      if (caption && caps[i]) caption.textContent = caps[i];
    };
    const prev = tile.querySelector('.ros-photo-prev');
    const next = tile.querySelector('.ros-photo-next');
    if (prev) prev.addEventListener('click', () => show(i - 1));
    if (next) next.addEventListener('click', () => show(i + 1));
    let touchX = null;
    tile.addEventListener('touchstart', (e) => {
      touchX = e.changedTouches && e.changedTouches.length ? e.changedTouches[0].clientX : null;
    }, { passive: true });
    tile.addEventListener('touchend', (e) => {
      if (touchX === null || !e.changedTouches || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - touchX;
      touchX = null;
      if (Math.abs(dx) < 40) return;
      show(dx < 0 ? i + 1 : i - 1);
    }, { passive: true });
  });
})();

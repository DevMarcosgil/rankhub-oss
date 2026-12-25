/* CSP-safe client controller for the owner/admin Facility Maintenance Card Editor. */
(function initFacilityCardEditor() {
  const root = document.getElementById('facility-card-editor');
  if (!root) return;

  const projectId = root.dataset.projectId || '';
  const form = root.querySelector('[data-fce-form]');
  const heading = root.querySelector('[data-fce-form-heading]');
  const statusEl = root.querySelector('[data-fce-status]');

  function setStatus(msg, isErr) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.dataset.state = isErr ? 'error' : 'ok';
  }

  // The app's CSRF hook (src/security.js) requires the page token on every POST:
  // same pattern as public/app.js — read the injected meta tag, send the header.
  function csrf() {
    return document.querySelector('meta[name="csrf-token"]')?.content || '';
  }

  function resetForm() {
    if (!form) return;
    form.reset();
    form.elements.rule_id.value = '';
    form.elements.job_template_id.value = '';
    form.elements.frequency.value = 'yearly';
    form.elements.active.checked = true;
    form.querySelectorAll('input[name="due_months"]').forEach((cb) => {
      cb.checked = false;
    });
    if (heading) heading.textContent = 'Create Maintenance Card';
  }

  function fillFormFromRow(row) {
    if (!form || !row) return;
    resetForm();
    form.elements.rule_id.value = row.dataset.ruleId || '';
    form.elements.job_template_id.value = row.dataset.templateId || '';
    form.elements.title.value = row.dataset.title || '';
    form.elements.instructions.value = row.dataset.instructions || '';
    form.elements.frequency.value = row.dataset.frequency || 'yearly';
    form.elements.contact_id.value = row.dataset.contactId || '';
    form.elements.active.checked = row.dataset.active !== '0';
    const months = (row.dataset.dueMonths || '').split(',').filter(Boolean);
    form.querySelectorAll('input[name="due_months"]').forEach((cb) => {
      cb.checked = months.includes(cb.value);
    });
    if (heading) heading.textContent = 'Edit Maintenance Card';
    form.hidden = false;
  }

  root.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-fce-action]');
    if (!btn) return;
    const action = btn.dataset.fceAction;

    if (action === 'new') {
      resetForm();
      form.hidden = false;
      setStatus('');
      return;
    }
    if (action === 'cancel') {
      form.hidden = true;
      setStatus('');
      return;
    }
    if (action === 'edit') {
      const row = btn.closest('[data-fce-row]');
      fillFormFromRow(row);
      setStatus('');
      return;
    }
    if (action === 'delete') {
      const ruleId = btn.dataset.ruleId;
      if (!ruleId) return;
      try {
        const res = await fetch(`/api/field/facility/cards/${encodeURIComponent(ruleId)}/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
          body: JSON.stringify({ project_id: Number(projectId) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not delete card');
        window.location.reload();
      } catch (err) {
        setStatus(err.message || 'Delete failed', true);
      }
    }
  });

  if (form) {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const dueMonths = Array.from(form.querySelectorAll('input[name="due_months"]:checked')).map((cb) => Number(cb.value));
      const payload = {
        rule_id: form.elements.rule_id.value ? Number(form.elements.rule_id.value) : undefined,
        project_id: Number(projectId),
        job_template_id: form.elements.job_template_id.value ? Number(form.elements.job_template_id.value) : undefined,
        title: form.elements.title.value,
        instructions: form.elements.instructions.value,
        frequency: form.elements.frequency.value,
        due_months: dueMonths,
        contact_id: form.elements.contact_id.value ? Number(form.elements.contact_id.value) : null,
        active: form.elements.active.checked ? 1 : 0,
      };
      try {
        const res = await fetch('/api/field/facility/cards', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not save card');
        window.location.reload();
      } catch (err) {
        setStatus(err.message || 'Save failed', true);
      }
    });
  }
})();

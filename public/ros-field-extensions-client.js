/**
 * RankHub ROS — Field Extensions Client Controller (Strict CSP)
 * Wires Change Order form and Job-Site Checklist checkboxes with X-CSRF-Token.
 */
(function initRosFieldExtensionsClient() {
  if (typeof document === 'undefined') return;

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  }

  async function postJson(url, payload) {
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
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // Checklist checkbox toggle
  document.addEventListener('change', async (ev) => {
    const cb = ev.target.closest('[data-ros-checklist-toggle]');
    if (!cb) return;
    const jobId = Number(cb.getAttribute('data-job-id'));
    const project = Number(cb.getAttribute('data-project-id'));
    const itemId = cb.getAttribute('data-item-id') || '';
    try {
      await postJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/checklist`, {
        project,
        item_id: itemId,
        done: cb.checked,
      });
    } catch (_) {
      cb.checked = !cb.checked;
    }
  });

  // Change Order modal submit
  document.addEventListener('submit', async (ev) => {
    const form = ev.target.closest('[data-ros-change-order-form]');
    if (!form) return;
    ev.preventDefault();
    const project = Number(form.getAttribute('data-project-id'));
    const statusEl = form.querySelector('[data-ros-co-status]');
    const fd = new FormData(form);
    const jobId = Number(fd.get('job_id'));
    const amountCents = Math.round(Number(fd.get('amount_dollars') || 0) * 100);
    try {
      await postJson(`/api/ros/v2/jobs/${encodeURIComponent(String(jobId))}/change-orders`, {
        project,
        description: String(fd.get('description') || ''),
        amount_cents: amountCents,
      });
      form.reset();
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.textContent = 'Change order saved and ready for customer approval.';
      }
    } catch (err) {
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.textContent = err.message;
      }
    }
  });
})();

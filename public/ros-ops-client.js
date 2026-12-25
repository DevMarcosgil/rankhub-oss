/**
 * RankHub ROS — Operations & Modal Client Controller (Strict CSP)
 * Handles native <dialog> open/close, Timecard Clock In/Out,
 * Weather Delay batch shift, and Quick Lead capture.
 */
(function initRosOpsClient() {
  if (typeof document === 'undefined') return;
  const crewEs = document.documentElement?.dataset?.crewLang === 'es';

  function failure(error, fallback) {
    if (!crewEs) return error.message;
    if (error.status === 401 || error.status === 403) return 'Revisa tu sesión y tus permisos.';
    if (error.status === 409) return 'Hay un conflicto. Actualiza la página y revisa los cambios antes de volver a intentarlo.';
    return fallback;
  }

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
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
    return data;
  }

  function setStatus(el, msg, isError) {
    if (!el) return;
    el.hidden = false;
    el.textContent = msg;
    el.classList.toggle('is-error', Boolean(isError));
    el.classList.toggle('is-success', !isError);
  }

  // Modal open/close & 1-tap Clock In/Out
  document.addEventListener('click', async (ev) => {
    const openBtn = ev.target.closest('[data-ros-modal-open]');
    if (openBtn) {
      const dlg = document.getElementById(openBtn.getAttribute('data-ros-modal-open') || '');
      if (dlg && typeof dlg.showModal === 'function') dlg.showModal();
      return;
    }

    const closeBtn = ev.target.closest('[data-ros-modal-close]');
    if (closeBtn) {
      const dlg = document.getElementById(closeBtn.getAttribute('data-ros-modal-close') || '');
      if (dlg && typeof dlg.close === 'function') dlg.close();
      return;
    }

    const clockBtn = ev.target.closest('[data-ros-clock-btn]');
    if (clockBtn) {
      const action = clockBtn.getAttribute('data-action') || 'clock_in';
      const jobId = Number(clockBtn.getAttribute('data-job-id'));
      const project = Number(clockBtn.getAttribute('data-project-id'));
      clockBtn.disabled = true;
      try {
        await postJson('/api/ros/v2/timecards/clock', { project, job_id: jobId, action });
        const nextAction = action === 'clock_in' ? 'clock_out' : 'clock_in';
        clockBtn.setAttribute('data-action', nextAction);
        clockBtn.textContent = crewEs
          ? (nextAction === 'clock_out' ? 'Registrar salida' : 'Registrar entrada')
          : (nextAction === 'clock_out' ? 'Clock Out' : 'Clock In');
      } catch (err) {
        clockBtn.title = failure(err, 'No se pudo confirmar el turno. Revisa el registro de horas.');
      } finally {
        clockBtn.disabled = false;
      }
    }
  });

  // Form submissions
  document.addEventListener('submit', async (ev) => {
    const wdForm = ev.target.closest('[data-ros-weather-delay-form]');
    if (wdForm) {
      ev.preventDefault();
      const project = Number(wdForm.getAttribute('data-project-id'));
      const statusEl = wdForm.querySelector('[data-ros-wd-status]');
      const fd = new FormData(wdForm);
      try {
        const res = await postJson('/api/ros/v2/schedule/weather-delay', {
          project,
          from_date: String(fd.get('from_date') || ''),
          to_date: String(fd.get('to_date') || ''),
          reason: String(fd.get('reason') || 'weather'),
        });
        const n = res?.batch?.affected_count ?? 0;
        const moved = n === 1 ? 'Se cambió 1 visita programada' : `Se cambiaron ${n} visitas programadas`;
        setStatus(statusEl, crewEs
          ? `${moved} y se prepararon los mensajes para los clientes.`
          : `Moved ${n} scheduled ${n === 1 ? 'stop' : 'stops'} and prepared customer texts.`, false);
      } catch (err) {
        setStatus(statusEl, failure(err, 'No se pudo confirmar el cambio. Revisa el horario.'), true);
      }
      return;
    }

    const qlForm = ev.target.closest('[data-ros-quick-lead-form]');
    if (qlForm) {
      ev.preventDefault();
      const project = Number(qlForm.getAttribute('data-project-id'));
      const statusEl = qlForm.querySelector('[data-ros-ql-status]');
      const fd = new FormData(qlForm);
      try {
        await postJson('/api/ros/v2/leads/quick', {
          project,
          customer_name: String(fd.get('customer_name') || ''),
          phone: String(fd.get('phone') || ''),
          address: String(fd.get('address') || ''),
          need: String(fd.get('need') || ''),
        });
        qlForm.reset();
        setStatus(statusEl, crewEs ? 'Cliente potencial guardado en «Necesita cotización».' : 'Lead saved to Needs Bid.', false);
      } catch (err) {
        setStatus(statusEl, failure(err, 'Revisa la lista de clientes potenciales antes de volver a intentarlo.'), true);
      }
      return;
    }
  });
})();

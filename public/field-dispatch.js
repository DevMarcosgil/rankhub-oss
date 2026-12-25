// Jobs > Dispatch Calendar (src/tools/field-dispatch.js). FullCalendar 6.1.21 standard bundle (MIT, vendored:
// public/vendor/fullcalendar.global.min.js). Events come from the page (the first range) and then from
// /field/dispatch?format=json&start=&end=. Dragging an appointment POSTs move-appointment with expected_start_at
// (the revision guard); any refusal (403 no jobs.edit, 409 taken / outside hours / moved elsewhere) puts it back.
(() => {
  const el = document.getElementById('dispatch-calendar');
  if (!el || !window.FullCalendar) return;
  const project = el.dataset.project; const canEdit = el.dataset.canEdit === '1';
  const errBox = document.getElementById('dispatch-error');
  const showError = (msg) => { if (!errBox) return; errBox.textContent = msg || ''; errBox.hidden = !msg; };
  let embedded = null;
  try { embedded = JSON.parse(document.getElementById('dispatch-events').textContent || '[]'); } catch { embedded = null; }
  const day = (d) => { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 10); };
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  const calendar = new window.FullCalendar.Calendar(el, {
    initialView: window.matchMedia('(max-width: 700px)').matches ? 'listWeek' : 'timeGridWeek',
    headerToolbar: { left: 'prev,next today', center: 'title', right: 'dayGridMonth,timeGridWeek,timeGridDay,listWeek' },
    nowIndicator: true, slotMinTime: '06:00:00', slotMaxTime: '21:00:00', height: 'auto', firstDay: 0,
    editable: canEdit, eventDurationEditable: false, eventStartEditable: canEdit,
    events: (info, ok, bad) => {
      const from = day(info.start); const to = day(info.end);
      if (embedded && from >= el.dataset.from && to <= el.dataset.to) { ok(embedded); return; }
      fetch(`/field/dispatch?${new URLSearchParams({ project, format: 'json', start: from, end: to })}`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then((r) => r.json().then((j) => [r.status, j]))
        .then(([status, vm]) => { if (status >= 400) { showError(vm.message || 'Could not load events.'); bad(new Error(vm.message)); } else { showError(''); ok((vm.extra && vm.extra.events) || []); } })
        .catch((e) => { showError('Could not load events. Check the connection and press Today.'); bad(e); });
    },
    eventDidMount: (info) => { const p = info.event.extendedProps; info.el.title = `${p.kind_label}: ${info.event.title}${p.sub ? ` – ${p.sub}` : ''}${p.crew ? ` · ${p.crew}` : ''}`; },
    eventDrop: (info) => {
      const p = info.event.extendedProps;
      if (p.kind !== 'appointment' || !info.oldEvent.start || !info.event.start) { info.revert(); return; }
      embedded = null; // the page copy is stale after a move
      fetch('/field/dispatch', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', accept: 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ project, format: 'json', action: 'move-appointment', appointment_id: p.record_id, start_at: info.event.start.toISOString(), expected_start_at: info.oldEvent.start.toISOString() }) })
        .then((r) => r.json().then((j) => [r.status, j]))
        .then(([status, vm]) => { if (status >= 400) { info.revert(); showError(vm.message || vm.error || 'Could not move it.'); } else { showError(''); calendar.refetchEvents(); } })
        .catch(() => { info.revert(); showError('Network error: the appointment was not moved.'); });
    },
  });
  calendar.render();
})();

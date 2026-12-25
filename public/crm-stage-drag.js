// Pipelines rebuild (2026-12-20): drag reorder for pipeline stages. No new endpoint — dropping a stage posts
// the existing update-stage action with the stage's name/kind and its new numeric position, exactly what the
// Position field in each row's form already saves (STAGE_ACTIONS stay session-only server-side). On any
// failure the list reloads so what is shown is what the server holds.
(() => {
  const list = document.querySelector('[data-stage-list]');
  if (!list) return;
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  let dragging = null;
  list.querySelectorAll('[data-stage-item]').forEach((item) => {
    const handle = item.querySelector('[data-stage-drag]');
    if (!handle) return;
    handle.addEventListener('dragstart', (e) => { dragging = item; item.classList.add('dragging'); try { e.dataTransfer.setData('text/plain', item.dataset.stageId); } catch { /* ok */ } });
    handle.addEventListener('dragend', () => { item.classList.remove('dragging'); dragging = null; });
    item.addEventListener('dragover', (e) => { if (!dragging || dragging === item) return; e.preventDefault(); const r = item.getBoundingClientRect(); const after = (e.clientY - r.top) > r.height / 2; list.insertBefore(dragging, after ? item.nextSibling : item); });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      const items = [...list.querySelectorAll('[data-stage-item]')];
      const changed = items.map((it, i) => ({ it, i })).filter(({ it, i }) => Number(it.querySelector('input[name="position"]')?.value) !== i);
      for (const { it, i } of changed) {
        const body = new URLSearchParams({ action: 'update-stage', stage_id: it.dataset.stageId, name: it.dataset.stageName, kind: it.dataset.stageKind, position: String(i), _csrf: csrf() });
        try {
          const res = await fetch(list.dataset.postUrl, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body });
          if (!res.ok) throw new Error(String(res.status));
        } catch { location.reload(); return; }
      }
      if (changed.length) location.reload();
    });
  });
})();

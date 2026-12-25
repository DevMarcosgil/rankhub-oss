// Job page, Tasks tab (Roofr RX-w1-33). Enhancements only: every control works as a plain form without this file.
// 1. Drag the handle to reorder the open tasks (SortableJS, vendored: public/vendor/Sortable.min.js). A drop fills the hidden
//    #jt-reorder form with the new order of the open top-level tasks and submits it; the server refuses (409) a list that changed.
// 2. "Hide completed" toggles here with no reload and is remembered per user in localStorage (the link also works without a script:
//    ?hide_done=1). A server-rendered ?hide_done=1 wins over the stored choice.
// 3. A delete form carrying data-confirm asks first.
(() => {
  const root = document.getElementById('jt');
  if (!root) return;
  const list = document.getElementById('jt-list');
  const key = `rh.jobtasks.hidedone.${root.dataset.user || 'me'}`;
  const read = () => { try { return window.localStorage.getItem(key) === '1'; } catch { return false; } };
  const write = (on) => { try { window.localStorage.setItem(key, on ? '1' : '0'); } catch { /* private mode: the choice just is not kept */ } };
  const link = document.getElementById('jt-hide-link');
  const apply = (on) => {
    list.classList.toggle('jt-hide-done', on);
    if (link) link.textContent = on ? 'Show completed' : 'Hide completed';
  };
  const hasParam = new URLSearchParams(window.location.search).has('hide_done');
  if (!hasParam && read()) apply(true);
  if (link) {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const on = !list.classList.contains('jt-hide-done');
      apply(on); write(on);
    });
  }
  root.querySelectorAll('form[data-confirm]').forEach((f) => {
    f.addEventListener('submit', (e) => { if (!window.confirm(f.dataset.confirm)) e.preventDefault(); });
  });
  const form = document.getElementById('jt-reorder');
  if (form && list && typeof window.Sortable === 'function') {
    const ids = () => [...list.querySelectorAll('li[data-top="1"]')].map((li) => li.dataset.id);
    const before = ids();
    window.Sortable.create(list, {
      handle: '.jt-handle', draggable: 'li[data-top="1"]', animation: 120, ghostClass: 'dragging',
      onEnd: () => {
        const after = ids();
        if (after.join() === before.join()) return;
        form.elements.order.value = after.join(',');
        form.submit();
      },
    });
  }
})();

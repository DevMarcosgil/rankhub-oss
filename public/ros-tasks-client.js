/* RankHub ROS Tasks bulk-selection & delete-confirm client (CSP-safe external script) */
(() => {
  const form = document.getElementById('ros-bulk-form');
  if (!form) return;
  const count = document.querySelector('[data-ros-bulk-count]');
  const boxes = () => document.querySelectorAll('input[name="ids"][form="ros-bulk-form"]');

  function sync() {
    let n = 0;
    boxes().forEach((b) => { if (b.checked) n += 1; });
    if (count) count.textContent = n + ' selected';
    form.classList.toggle('ros-bulk-has-selection', n > 0);
    return n;
  }

  boxes().forEach((b) => b.addEventListener('change', sync));

  const all = document.querySelector('[data-ros-bulk-all]');
  if (all) {
    all.addEventListener('click', () => {
      let on = false;
      boxes().forEach((b) => { if (!b.checked) on = true; });
      boxes().forEach((b) => { b.checked = on; });
      sync();
    });
  }

  form.addEventListener('submit', (e) => {
    if (form.elements.op.value !== 'delete' || form.dataset.rhBulkConfirmed === '1') return;
    const n = sync();
    if (!n) {
      e.preventDefault();
      if (typeof window.rhToast === 'function') window.rhToast('Tick at least one task first.');
      return;
    }
    e.preventDefault();
    const msg = 'Delete ' + n + ' task' + (n === 1 ? '' : 's') + '? An owner or admin can restore them from Deleted.';
    const confirmFn = typeof window.rhConfirm === 'function'
      ? window.rhConfirm(msg, { title: 'Delete selected tasks', confirmLabel: 'Delete', danger: true })
      : Promise.resolve(window.confirm(msg));
    confirmFn.then((ok) => {
      if (!ok) return;
      form.elements.confirm.value = '1';
      form.dataset.rhBulkConfirmed = '1';
      form.submit();
    });
  });

  sync();
})();

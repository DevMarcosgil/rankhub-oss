(() => {
  const panel = document.querySelector('[data-rs-filter]');
  if (!panel) return;
  const search = panel.querySelector('[data-rs-query]');
  const ready = panel.querySelector('[data-rs-ready]');
  const status = panel.querySelector('[data-rs-total]');
  const rows = [...document.querySelectorAll('[data-rs-item]')];
  function filter() {
    const terms = search.value.trim().toLowerCase().split(/\s+/);
    let shown = 0;
    for (const row of rows) {
      const text = row.querySelector('[data-rs-search]').textContent.toLowerCase();
      row.hidden = (ready.checked && row.dataset.ready !== 'true') || !terms.every(term=>text.includes(term));
      if (!row.hidden) shown++;
    }
    status.textContent = shown+' of '+rows.length+' shown';
  }
  panel.hidden = false;
  panel.addEventListener('input',filter);
  window.addEventListener('hashchange',()=>{
    const target = document.getElementById(location.hash.slice(1));
    if (target?.matches('[data-rs-item]') && target.hidden) {
      search.value = '';
      ready.checked = false;
      filter();
      target.scrollIntoView();
    }
    if (target?.id==='history') target.open = true;
  });
  filter();
})();

// Pipelines rebuild (2026-12-20): the board's Add-opportunity person picker searches ALL contacts through the
// board's own JSON contact_q endpoint instead of the old first-100 list. Typing (debounced) replaces the
// <select> options with the matches; picking one sets the select value the create-deal form already posts.
(() => {
  const input = document.querySelector('[data-contact-search]');
  const select = document.querySelector('[data-contact-results]');
  if (!input || !select) return;
  let timer = null; let seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) return;
    timer = setTimeout(async () => {
      const mine = ++seq;
      try {
        const res = await fetch(`${input.dataset.searchUrl}&contact_q=${encodeURIComponent(q)}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!res.ok || mine !== seq) return;
        const vm = await res.json();
        const rows = vm.contactsSearch || [];
        if (!rows.length) return;
        select.innerHTML = '';
        for (const c of rows) { const o = document.createElement('option'); o.value = c.id; o.textContent = c.name; select.appendChild(o); }
      } catch { /* keep the current options on any network failure */ }
    }, 250);
  });
})();

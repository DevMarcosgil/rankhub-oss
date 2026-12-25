// Dashboard: drag a widget to a new place (D-A1-096) and filter the widget gallery as you type (D-A1-095). Native drag
// events. A drop posts the whole new order to /crm/dashboards (action=reorder); the server checks it holds the same widgets.
// Phones use the Up and Down buttons. If the save fails the widget goes back and the error shows.
(() => {
  const grid = document.querySelector('[data-dash-grid]');
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  const say = (m) => { const b = document.querySelector('[data-dash-error]'); if (b) { b.textContent = m || ''; b.hidden = !m; } };
  if (grid && grid.dataset.canDrag === '1') {
    let dragging = null;
    const cards = () => [...grid.querySelectorAll('.dash-w[data-widget]')];
    grid.addEventListener('dragstart', (e) => {
      const w = e.target.closest ? e.target.closest('.dash-w[data-widget]') : null;
      if (!w) return;
      dragging = w; w.classList.add('dragging');
      if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', w.dataset.widget); } catch (err) { /* some browsers refuse */ } }
    });
    grid.addEventListener('dragend', () => { if (dragging) dragging.classList.remove('dragging'); dragging = null; grid.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('drop-target')); });
    grid.addEventListener('dragover', (e) => {
      const t = dragging && e.target.closest ? e.target.closest('.dash-w[data-widget]') : null;
      if (!t || t === dragging) return;
      e.preventDefault(); grid.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('drop-target')); t.classList.add('drop-target');
    });
    grid.addEventListener('drop', async (e) => {
      const t = dragging && e.target.closest ? e.target.closest('.dash-w[data-widget]') : null;
      if (!t || t === dragging) return;
      e.preventDefault();
      const moving = dragging; const parent = moving.parentNode; const next = moving.nextSibling;
      const list = cards();
      if (list.indexOf(moving) < list.indexOf(t)) t.after(moving); else t.before(moving);
      const back = () => { if (next && next.parentNode === parent) parent.insertBefore(moving, next); else parent.appendChild(moving); };
      const order = cards().map((x) => x.dataset.widget).join(',');
      const body = new URLSearchParams({ action: 'reorder', d: grid.dataset.dash || '0', order, project: grid.dataset.project || '', _csrf: csrf() });
      try {
        const res = await fetch(grid.dataset.url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body });
        if (!res.ok) { let m = ''; try { m = (await res.json()).error || ''; } catch (err) { /* not JSON */ } back(); say(m || 'The order was not saved.'); } else say('');
      } catch (err) { back(); say('The order was not saved: no connection.'); }
    });
  }
  // GHL parity lane D (D-A1-096): drag the corner of a widget to change its width (1 to 3 columns) and height (1 to 3 rows). The
  // size snaps to the grid while dragging and is saved like the Width and Height boxes (action=save-widget-settings); a refused
  // save puts the old size back and shows why. Phones keep the boxes.
  if (grid && grid.dataset.canResize === '1') {
    const sizeOf = (w) => ({ w: Number((w.className.match(/\bw-(\d)\b/) || [])[1] || 3), h: Number((w.className.match(/\bh-(\d)\b/) || [])[1] || 1) });
    const setSize = (w, s) => { w.className = w.className.replace(/\bw-\d\b/, `w-${s.w}`).replace(/\bh-\d\b/, `h-${s.h}`); };
    grid.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest ? e.target.closest('[data-resize]') : null;
      if (!handle) return;
      const card = handle.closest('.dash-w[data-widget]');
      if (!card) return;
      e.preventDefault();
      const start = sizeOf(card); const rect = card.getBoundingClientRect(); const col = grid.getBoundingClientRect().width / 3;
      let now = start;
      card.classList.add('resizing'); card.draggable = false;
      try { handle.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
      const move = (ev) => {
        const w = Math.min(3, Math.max(1, Math.round((ev.clientX - rect.left) / col)));
        const h = Math.min(3, Math.max(1, Math.round((ev.clientY - rect.top) / 140)));
        if (w !== now.w || h !== now.h) { now = { w, h }; setSize(card, now); }
      };
      const up = async () => {
        handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
        card.classList.remove('resizing'); card.draggable = grid.dataset.canDrag === '1';
        if (now.w === start.w && now.h === start.h) return;
        const body = new URLSearchParams({ action: 'save-widget-settings', d: grid.dataset.dash || '0', widget: card.dataset.widget, w: String(now.w), h: String(now.h), project: grid.dataset.project || '', _csrf: csrf() });
        try {
          const res = await fetch(grid.dataset.url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body });
          if (!res.ok) { let m = ''; try { m = (await res.json()).error || ''; } catch (err) { /* not JSON */ } setSize(card, start); say(m || 'The size was not saved.'); } else { // the Width and Height boxes follow, so the next "Save look" does not undo the resize
            const sw = card.querySelector('select[name="w"]'); const sh = card.querySelector('select[name="h"]');
            if (sw) sw.value = String(now.w);
            if (sh) sh.value = String(now.h);
            say('');
          }
        } catch (err) { setSize(card, start); say('The size was not saved: no connection.'); }
      };
      handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
    });
  }
  // GHL parity lane D (GHL-013): a filter row offers only the conditions its field takes.
  document.querySelectorAll('[data-filter-row]').forEach((row) => {
    const colSel = row.querySelector('[data-filter-col]'); const opSel = row.querySelector('[data-filter-op]');
    if (!colSel || !opSel) return;
    // A person column takes a person from the list and a status column one of the four statuses, not typed text.
    const fieldset = row.closest('[data-users]');
    let people = []; try { people = JSON.parse((fieldset && fieldset.dataset.users) || '[]'); } catch (err) { people = []; }
    const STATUSES = ['open', 'won', 'lost', 'abandoned'];
    const swapValue = (type) => {
      const cur = row.querySelector('[data-filter-val]'); if (!cur) return;
      const choices = type === 'user' ? [['{{user.id}}', 'Me (the person viewing)'], ...people.map((u) => [String(u.id), u.name])] : type === 'enum' ? STATUSES.map((v) => [v, v]) : null;
      if (!choices) { if (cur.tagName === 'SELECT') { const inp = document.createElement('input'); inp.name = cur.name; inp.maxLength = 200; inp.setAttribute('data-filter-val', ''); cur.replaceWith(inp); } return; }
      const sel = cur.tagName === 'SELECT' ? cur : document.createElement('select');
      const keep = cur.value;
      sel.name = cur.name; sel.setAttribute('data-filter-val', ''); sel.textContent = '';
      const list = choices.some(([v]) => v === keep) || !keep ? choices : [[keep, keep], ...choices]; // a saved value outside the list stays selectable
      list.forEach(([v, l]) => { const o = document.createElement('option'); o.value = v; o.textContent = l; sel.appendChild(o); });
      sel.value = keep && list.some(([v]) => v === keep) ? keep : list[0][0];
      if (cur !== sel) cur.replaceWith(sel);
    };
    const apply = () => {
      const opt = colSel.options[colSel.selectedIndex];
      swapValue(opt && opt.dataset.type);
      const ok = opt && opt.dataset.ops ? opt.dataset.ops.split(',') : null;
      [...opSel.options].forEach((o) => { o.hidden = !!ok && !ok.includes(o.value); o.disabled = o.hidden; });
      if (ok && opSel.selectedOptions[0] && opSel.selectedOptions[0].disabled) opSel.value = ok[0];
    };
    colSel.addEventListener('change', apply); apply();
  });
  const search = document.querySelector('[data-gallery-search]');
  if (search) {
    const items = [...document.querySelectorAll('[data-gallery] li')];
    const cat = document.querySelector('[data-gallery-cat]');
    const apply = () => { const t = search.value.trim().toLowerCase(); const c = cat ? cat.value : ''; items.forEach((li) => { li.hidden = !((!t || li.dataset.search.includes(t)) && (!c || li.dataset.cat === c)); }); };
    search.addEventListener('input', apply);
    if (cat) cat.addEventListener('change', apply);
  }
})();

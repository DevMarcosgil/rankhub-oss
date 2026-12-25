// Progressive behaviour: charts from inline JSON, table sort + filter. No framework.
(function () {
  function csrf() { return document.querySelector('meta[name="csrf-token"]')?.content || ''; }
  // Copy buttons (Settings > API & MCP): data-copy-text carries the text, or data-copy-target
  // names the element whose text is copied. The label swap is cosmetic; the copy is the action.
  document.addEventListener('click', function (event) {
    var btn = event.target.closest('[data-copy-text], [data-copy-target]');
    if (!btn || !navigator.clipboard) return;
    var text = btn.getAttribute('data-copy-text');
    if (text == null) { var el = document.querySelector(btn.getAttribute('data-copy-target') || ''); text = el ? el.textContent.trim() : ''; }
    if (!text) return;
    navigator.clipboard.writeText(text).then(function () {
      var done = btn.getAttribute('data-copied-label');
      if (!done) return;
      var old = btn.textContent; btn.textContent = done;
      setTimeout(function () { btn.textContent = old; }, 1500);
    }).catch(function () {});
  });
  document.addEventListener('htmx:configRequest', function (event) {
    if (event.detail.verb !== 'get') event.detail.headers['X-CSRF-Token'] = csrf();
  });
  // Older tool actions were links. Submit explicit Run/action clicks as protected POSTs.
  document.addEventListener('click', function (event) {
    var anchor = event.target.closest('a[href]');
    if (!anchor || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    var url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin || url.searchParams.has('format')) return;
    var action = url.searchParams.get('action') || '';
    if (url.searchParams.get('run') !== '1' && !/^(whitelist|disavow|undo)$/.test(action)) return;
    event.preventDefault();
    var form = document.createElement('form'); form.method = 'post'; form.action = url.pathname;
    url.searchParams.forEach(function (value, key) { var input = document.createElement('input'); input.type = 'hidden'; input.name = key; input.value = value; form.appendChild(input); });
    var token = document.createElement('input'); token.type = 'hidden'; token.name = '_csrf'; token.value = csrf(); form.appendChild(token);
    document.body.appendChild(form); form.submit();
  });
  // Chart colors come from the skin's --chart-N tokens so a skin can recolor charts without touching JS.
  window.RankHubTheme = {
    chartPalette: function () {
      var cs = getComputedStyle(document.documentElement);
      var out = [];
      for (var i = 1; i <= 6; i++) {
        var v = cs.getPropertyValue('--chart-' + i).trim();
        if (v) out.push(v);
      }
      return out.length ? out : ['#0f6b5c', '#a35a00', '#3b5bdb', '#b4231f', '#6b7280', '#1f9a84'];
    }
  };
  function renderCharts() {
    if (!window.Chart) return;
    document.querySelectorAll('script[data-chart]').forEach(function (s) {
      var id = s.getAttribute('data-chart');
      var el = document.getElementById(id);
      if (!el || el.dataset.done) return;
      var cfg;
      try { cfg = JSON.parse(s.textContent); } catch (e) { return; }
      var palette = window.RankHubTheme.chartPalette();
      cfg.datasets.forEach(function (d, i) {
        d.borderColor = d.borderColor || palette[i % palette.length];
        d.backgroundColor = d.backgroundColor || (cfg.type === 'line' ? 'transparent' : palette[i % palette.length]);
        d.tension = 0.25; d.pointRadius = 2; d.borderWidth = 2;
      });
      var chart = new Chart(el, {
        type: cfg.type,
        data: { labels: cfg.labels, datasets: cfg.datasets },
        options: Object.assign({
          responsive: true,
          animation: false,
          plugins: { legend: { display: cfg.datasets.length > 1, labels: { boxWidth: 10, font: { size: 11 } } } },
          scales: { x: { ticks: { font: { size: 11 }, maxTicksLimit: 12 }, grid: { display: false } }, y: { ticks: { font: { size: 11 } }, grid: { color: '#eeeee8' } } },
        }, cfg.options || {}),
      });
      el.dataset.done = '1';
      if (window.RH && window.RH.trendRange) window.RH.trendRange(el, chart, cfg);
    });
  }

  // Table furniture: text filter, range and intent chips, sort (by data-v when present), expandable rows.
  // Everything works on the rows the server sent; nothing is fetched.
  function tables() {
    document.querySelectorAll('[data-table]').forEach(function (block) {
      var table = block.querySelector('table');
      if (!table) return;
      var tbody = table.querySelector('tbody');
      function dataRows() { return Array.prototype.slice.call(tbody.children).filter(function (r) { return !r.classList.contains('row-detail') && r.children.length > 1; }); }
      function cellOf(tr, col) { return tr.querySelector('td[data-col="' + col + '"]'); }
      function valueOf(td) {
        if (!td) return null;
        if (td.hasAttribute('data-v')) return parseFloat(td.getAttribute('data-v'));
        var n = parseFloat(td.textContent.trim().replace(/[,$%]/g, ''));
        return isNaN(n) ? null : n;
      }
      var filter = block.querySelector('[data-filter]');
      var ranges = Array.prototype.slice.call(block.querySelectorAll('[data-range-filter]'));
      var intent = block.querySelector('[data-intent-filter]');
      var reset = block.querySelector('[data-filter-reset]');
      var shown = block.querySelector('[data-shown]');
      function apply() {
        var q = filter ? filter.value.toLowerCase() : '';
        var conds = [];
        ranges.forEach(function (r) {
          var min = r.querySelector('[data-min]').value, max = r.querySelector('[data-max]').value;
          var chip = r.closest('details.fchip');
          if (min !== '' || max !== '') conds.push({ col: r.getAttribute('data-range-filter'), min: min === '' ? -Infinity : parseFloat(min), max: max === '' ? Infinity : parseFloat(max) });
          if (chip && chip.hasAttribute('data-range-filter')) chip.classList.toggle('on', min !== '' || max !== '');
        });
        var adv = block.querySelector('[data-adv-filter]');
        if (adv) {
          var nAdv = Array.prototype.filter.call(adv.querySelectorAll('[data-range-filter]'), function (r) { return r.querySelector('[data-min]').value !== '' || r.querySelector('[data-max]').value !== ''; }).length;
          adv.classList.toggle('on', nAdv > 0);
          var sum = adv.querySelector('summary'); if (sum) sum.firstChild.nodeValue = nAdv ? 'Advanced filters (' + nAdv + ') ' : 'Advanced filters ';
        }
        var wanted = intent ? Array.prototype.filter.call(intent.querySelectorAll('input:checked'), function () { return true; }).map(function (i) { return i.value; }) : [];
        if (intent) intent.classList.toggle('on', wanted.length > 0);
        var visible = 0, rows = dataRows();
        rows.forEach(function (tr) {
          var ok = !q || tr.textContent.toLowerCase().indexOf(q) !== -1;
          for (var i = 0; ok && i < conds.length; i++) {
            var v = valueOf(cellOf(tr, conds[i].col));
            ok = v != null && v >= conds[i].min && v <= conds[i].max;
          }
          if (ok && wanted.length) {
            var have = (cellOf(tr, intent.getAttribute('data-intent-filter')) || { getAttribute: function () { return ''; } }).getAttribute('data-intent') || '';
            ok = wanted.some(function (w) { return have.indexOf(w) !== -1; });
          }
          tr.style.display = ok ? '' : 'none';
          var next = tr.nextElementSibling;
          if (next && next.classList.contains('row-detail')) next.style.display = ok && tr.querySelector('[data-expand]')?.getAttribute('aria-expanded') === 'true' ? '' : 'none';
          if (ok) visible++;
        });
        var active = !!q || conds.length > 0 || wanted.length > 0;
        if (reset) reset.hidden = !active;
        if (shown) { shown.hidden = !active; shown.textContent = active ? ' (' + visible + ' shown)' : ''; }
        block.dispatchEvent(new Event('rh:filtered'));
      }
      if (filter) filter.addEventListener('input', apply);
      block.querySelectorAll('[data-min], [data-max], [data-intent-filter] input').forEach(function (el) { el.addEventListener('input', apply); el.addEventListener('change', apply); });
      block.querySelectorAll('[data-clear]').forEach(function (b) {
        b.addEventListener('click', function () { b.closest('.menu').querySelectorAll('input').forEach(function (i) { if (i.type === 'checkbox') i.checked = false; else i.value = ''; }); apply(); });
      });
      if (reset) reset.addEventListener('click', function () {
        if (filter) filter.value = '';
        block.querySelectorAll('[data-table-filters] input').forEach(function (i) { if (i.type === 'checkbox') i.checked = false; else i.value = ''; });
        apply();
      });

      // Expand chevron: a detail row listing every column, hidden ones included.
      var labels = {};
      table.querySelectorAll('thead th[data-col]').forEach(function (th) { labels[th.getAttribute('data-col')] = th.getAttribute('data-label') || th.textContent.trim(); });
      block.querySelectorAll('[data-expand]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var tr = btn.closest('tr');
          var next = tr.nextElementSibling;
          var open = btn.getAttribute('aria-expanded') === 'true';
          if (open) { if (next && next.classList.contains('row-detail')) next.remove(); btn.setAttribute('aria-expanded', 'false'); return; }
          var d = document.createElement('tr'); d.className = 'row-detail';
          var td = document.createElement('td'); td.colSpan = table.querySelectorAll('thead th').length;
          var dl = document.createElement('dl'); dl.className = 'kv detail-kv';
          tr.querySelectorAll('td[data-col]').forEach(function (cell) {
            var dt = document.createElement('dt'); dt.textContent = labels[cell.getAttribute('data-col')] || '';
            var dd = document.createElement('dd'); dd.innerHTML = cell.innerHTML;
            dl.appendChild(dt); dl.appendChild(dd);
          });
          td.appendChild(dl); d.appendChild(td); tr.parentNode.insertBefore(d, tr.nextSibling);
          btn.setAttribute('aria-expanded', 'true');
        });
      });

      table.querySelectorAll('th[data-sort]').forEach(function (th) {
        // Sort by the cell carrying the same data-col, so the leading chevron/checkbox column does not shift the index.
        var col = th.getAttribute('data-col');
        th.addEventListener('click', function () {
          var rows = dataRows();
          var dir = th.dataset.dir === 'asc' ? 'desc' : 'asc';
          table.querySelectorAll('th').forEach(function (t) { delete t.dataset.dir; t.removeAttribute('aria-sort'); });
          th.dataset.dir = dir; th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
          rows.sort(function (a, b) {
            var ca = cellOf(a, col) || a.children[0], cb = cellOf(b, col) || b.children[0];
            var nx = valueOf(ca), ny = valueOf(cb);
            var cmp = nx != null && ny != null ? nx - ny : ca.textContent.trim().localeCompare(cb.textContent.trim());
            return dir === 'asc' ? cmp : -cmp;
          });
          rows.forEach(function (r) {
            var next = r.nextElementSibling;
            tbody.appendChild(r);
            if (next && next.classList.contains('row-detail')) tbody.appendChild(next);
          });
        });
      });
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    tables();
    if (window.Chart) renderCharts(); else window.addEventListener('load', renderCharts);
  });
})();

// ---- Phase G furniture: column toggles, row selection + bulk actions ----
(function () {
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('[data-table]').forEach(function (block) {
      if (window.RH && window.RH.manageColumns) window.RH.manageColumns(block);
      var all = block.querySelector('[data-select-all]');
      var bar = block.querySelector('.bulk-bar');
      var boxes = block.querySelectorAll('[data-select]');
      function sync() {
        var picked = Array.prototype.filter.call(boxes, function (b) { return b.checked && b.closest('tr').style.display !== 'none'; }).map(function (b) { return b.value; });
        if (bar) {
          bar.hidden = picked.length === 0;
          var c = bar.querySelector('[data-selected-count]'); if (c) c.textContent = picked.length;
          bar.querySelectorAll('[data-bulk-form] textarea[name=keywords]').forEach(function (ta) { ta.value = picked.join('\n'); });
        }
      }
      if (all) all.addEventListener('change', function () { boxes.forEach(function (b) { if (b.closest('tr').style.display !== 'none') b.checked = all.checked; }); sync(); });
      boxes.forEach(function (b) { b.addEventListener('change', sync); });
      block.addEventListener('rh:filtered', sync);
      // Black table action ("+ Add to keyword list"): submits the list form with the ticked rows.
      var primary = block.querySelector('[data-bulk-primary]');
      var hint = block.querySelector('[data-bulk-hint]');
      if (primary) primary.addEventListener('click', function () {
        sync();
        var form = block.querySelector('[data-bulk-list]');
        var ta = form && form.querySelector('textarea[name=keywords]');
        if (!form || !ta || !ta.value.trim()) { if (hint) hint.hidden = false; return; }
        if (hint) hint.hidden = true;
        if (form.requestSubmit) form.requestSubmit(); else form.submit();
      });
      // Manage columns (n/m): keep the visible count in the button current.
      var count = block.querySelector('[data-col-count]');
      var toggles = block.querySelectorAll('[data-col-toggle]');
      function countCols() { if (count) count.textContent = '(' + Array.prototype.filter.call(toggles, function (t) { return t.checked; }).length + '/' + toggles.length + ')'; }
      toggles.forEach(function (t) { t.addEventListener('change', countCols); });
      var menu = block.querySelector('.columns-menu .menu');
      if (menu) menu.addEventListener('click', function (ev) { if (ev.target.classList.contains('reset')) setTimeout(countCols, 0); });
      countCols();
    });
  });
})();


// ---- Lane 1 furniture: per-page trend range on time-series charts, remembered column choices ----
// Both are display-only: they filter or hide what the server already sent. No request, no paid call,
// and CSV export / print view are untouched (CSV is built server-side from the full view model).
(function () {
  var RH = window.RH = window.RH || {};

  // localStorage can throw (private mode, blocked storage); every access goes through these.
  function load(key) { try { var v = window.localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function save(key, val) { try { window.localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage off: choice lasts for this view only */ } }
  RH.load = load; RH.save = save;

  var MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  // Date-like chart label -> epoch ms, or null. Accepts 2026-09-29, 2026-09, ISO datetimes, "Sep 2026", "2026".
  function labelTime(l) {
    var s = String(l == null ? '' : l).trim(), m;
    if ((m = /^(\d{4})-(\d{2})(?:-(\d{2}))?(?:[T ].*)?$/.exec(s))) return Date.UTC(+m[1], +m[2] - 1, m[3] ? +m[3] : 1);
    if ((m = /^([A-Za-z]{3})[a-z]*\.? (\d{4})$/.exec(s)) && MONTHS[m[1].toLowerCase()] != null) return Date.UTC(+m[2], MONTHS[m[1].toLowerCase()], 1);
    if ((m = /^(\d{4})$/.exec(s)) && +m[1] > 1990 && +m[1] < 2100) return Date.UTC(+m[1], 0, 1);
    return null;
  }
  RH.labelTime = labelTime;

  var RANGES = [['1m', '1M', 1], ['6m', '6M', 6], ['1y', '1Y', 12], ['2y', '2Y', 24], ['all', 'All', 0]];
  var rangeKey = 'rh.range:' + location.pathname;

  // Indices of the points inside the range, counted back from the latest label (the data's own
  // end, not today's date, so a cached series still shows its last N months).
  function keepIndices(times, months) {
    var all = times.map(function (_, i) { return i; });
    if (!months) return all;
    var last = Math.max.apply(null, times);
    var d = new Date(last); d.setUTCMonth(d.getUTCMonth() - months);
    var kept = all.filter(function (i) { return times[i] >= d.getTime(); });
    return kept.length ? kept : [all[all.length - 1]];
  }
  RH.keepIndices = keepIndices;

  function initialRange() {
    var stored = load(rangeKey);
    if (stored && RANGES.some(function (r) { return r[0] === stored; })) return stored;
    var server = document.querySelector('form.inputs input[name=range]:checked');
    return server ? server.value : 'all';
  }

  var controls = [];
  function applyAll(value) {
    controls.forEach(function (c) { c(value); });
  }

  RH.trendRange = function (canvas, chart, cfg) {
    var labels = cfg.labels || [];
    if (labels.length < 3) return;
    var times = labels.map(labelTime);
    if (times.some(function (t) { return t == null; })) return; // not a time series: leave it alone
    var original = { labels: labels.slice(), data: chart.data.datasets.map(function (d) { return (d.data || []).slice(); }) };
    var bar = document.createElement('div');
    bar.className = 'chart-range';
    var span = document.createElement('span');
    span.className = 'muted';
    span.textContent = labels[0] + ' – ' + labels[labels.length - 1];
    var seg = document.createElement('span');
    seg.className = 'seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Trend range');
    var buttons = RANGES.map(function (r) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = r[1]; b.setAttribute('data-range', r[0]);
      b.addEventListener('click', function () { save(rangeKey, r[0]); applyAll(r[0]); });
      seg.appendChild(b);
      return b;
    });
    bar.appendChild(span); bar.appendChild(seg);
    canvas.parentNode.insertBefore(bar, canvas);
    function apply(value) {
      var r = RANGES.filter(function (x) { return x[0] === value; })[0] || RANGES[4];
      var keep = keepIndices(times, r[2]);
      chart.data.labels = keep.map(function (i) { return original.labels[i]; });
      chart.data.datasets.forEach(function (d, di) { d.data = keep.map(function (i) { return original.data[di][i]; }); });
      chart.update();
      span.textContent = chart.data.labels[0] + ' – ' + chart.data.labels[chart.data.labels.length - 1];
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-range') === r[0] ? 'true' : 'false'); });
    }
    controls.push(apply);
    apply(initialRange());
  };

  // Columns menu: remember which columns are shown, per page + table, and offer a reset.
  RH.manageColumns = function (block) {
    var toggles = block.querySelectorAll('[data-col-toggle]');
    if (!toggles.length) return;
    var blocks = Array.prototype.slice.call(document.querySelectorAll('[data-table]'));
    var key = 'rh.cols:' + location.pathname + ':' + (block.getAttribute('data-table-key') || blocks.indexOf(block));
    var defaults = {};
    function setCol(idx, on) {
      block.querySelectorAll('[data-col="' + idx + '"]').forEach(function (cell) { cell.classList.toggle('col-hidden', !on); });
    }
    var stored = load(key) || {};
    toggles.forEach(function (cb) {
      var idx = cb.getAttribute('data-col-toggle');
      defaults[idx] = cb.checked;
      if (Object.prototype.hasOwnProperty.call(stored, idx)) { cb.checked = !!stored[idx]; setCol(idx, cb.checked); }
      cb.addEventListener('change', function () {
        setCol(idx, cb.checked);
        var now = {};
        toggles.forEach(function (t) { var i = t.getAttribute('data-col-toggle'); if (t.checked !== defaults[i]) now[i] = t.checked; });
        save(key, now);
      });
    });
    var menu = block.querySelector('.columns-menu .menu');
    if (menu && !menu.querySelector('.reset')) {
      var reset = document.createElement('button');
      reset.type = 'button'; reset.className = 'link reset'; reset.textContent = 'Reset columns';
      reset.addEventListener('click', function () {
        toggles.forEach(function (t) { var i = t.getAttribute('data-col-toggle'); t.checked = defaults[i]; setCol(i, defaults[i]); });
        save(key, {});
      });
      menu.appendChild(reset);
    }
  };
})();


// ---- App shell: Ctrl+K command palette, notifications menu, rail collapse ----
// Read-only navigation helpers. The palette filters the page list the server embedded; contacts come from
// GET /x/palette/contacts (this workspace only). Choosing a project posts the same form as the switcher.
(function () {
  var RH = window.RH = window.RH || {};
  function csrf() { return document.querySelector('meta[name="csrf-token"]')?.content || ''; }

  // Rank palette items for a query: title prefix > word prefix > substring (title, then subtitle and aliases).
  function score(item, q) {
    var t = (item.t || '').toLowerCase(), s = ((item.s || '') + ' ' + (item.k || '')).toLowerCase();
    if (!q) return 1;
    if (t.indexOf(q) === 0) return 4;
    if ((' ' + t).indexOf(' ' + q) !== -1) return 3;
    if (t.indexOf(q) !== -1) return 2;
    if (s.indexOf(q) !== -1) return 1;
    return 0;
  }
  RH.paletteFilter = function (items, query, limit) {
    var q = String(query || '').trim().toLowerCase();
    return items.map(function (it, i) { return { it: it, sc: score(it, q), i: i }; })
      .filter(function (x) { return x.sc > 0; })
      .sort(function (a, b) { return b.sc - a.sc || a.i - b.i; })
      .slice(0, limit || 12).map(function (x) { return x.it; });
  };

  document.addEventListener('DOMContentLoaded', function () {
    var box = document.querySelector('[data-palette]');
    var dataEl = document.getElementById('rh-palette');
    if (box && dataEl) {
      var items = [];
      try { items = JSON.parse(dataEl.textContent) || []; } catch (e) { items = []; }
      var input = box.querySelector('[data-palette-input]');
      var list = box.querySelector('[data-palette-list]');
      var shown = [], sel = 0, contacts = [], jobs = [], timer = null, opener = null, lookup = null;
      var closeButton = box.querySelector('[data-palette-close]');
      function go(item) {
        if (!item) return;
        if (item.project) {
          var f = document.createElement('form'); f.method = 'post'; f.action = '/projects/select';
          [['project', item.project], ['back', location.pathname + location.search], ['_csrf', csrf()]].forEach(function (kv) {
            var i = document.createElement('input'); i.type = 'hidden'; i.name = kv[0]; i.value = kv[1]; f.appendChild(i);
          });
          document.body.appendChild(f); f.submit(); return;
        }
        if (item.h) location.href = item.h;
      }
      function render() {
        var query = input.value.trim();
        shown = RH.paletteFilter(items, query, 12).concat(jobs, contacts);
        if (box.hasAttribute('data-search-seo') && query.length > 1) {
          var domain = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/.*)?$/i.test(query);
          shown.push({ t: query, s: domain ? 'Analyze domain' : 'Analyze keyword', h: '/go?q=' + encodeURIComponent(query) });
        }
        if (sel >= shown.length) sel = Math.max(0, shown.length - 1);
        list.innerHTML = '';
        input.removeAttribute('aria-activedescendant');
        if (!shown.length) { var e = document.createElement('li'); e.className = 'empty'; e.textContent = 'Nothing matches. Try a tool name, a contact or a project.'; list.appendChild(e); return; }
        // Results are grouped by the first part of the subtitle.
        var lastGroup = null;
        shown.forEach(function (it, i) {
          var sub = String(it.s || ''), cut = sub.indexOf(' › '), group = it.project ? 'Projects' : (it.h && it.h.indexOf('/crm/contacts?') === 0 ? 'Contacts' : (it.h && it.h.indexOf('/field/job?') === 0 ? 'Jobs' : (cut > 0 ? sub.slice(0, cut) : 'Workspace')));
          if (group !== lastGroup) {
            var g = document.createElement('li'); g.className = 'group'; g.setAttribute('role', 'presentation'); g.textContent = group; list.appendChild(g); lastGroup = group;
          }
          var li = document.createElement('li'); li.setAttribute('role', 'option'); li.setAttribute('aria-selected', i === sel ? 'true' : 'false');
          li.id = 'rh-palette-option-' + i;
          var t = document.createElement('span'); t.className = 't'; t.textContent = it.t; li.appendChild(t);
          var s = document.createElement('span'); s.className = 's'; s.textContent = it.s || ''; li.appendChild(s);
          li.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
          li.addEventListener('click', function () { go(it); });
          list.appendChild(li);
        });
        var cur = list.querySelector('[aria-selected="true"]');
        if (cur) {
          input.setAttribute('aria-activedescendant', cur.id);
          if (cur.offsetTop < list.scrollTop) list.scrollTop = cur.offsetTop;
          var bottom = cur.offsetTop + cur.offsetHeight - list.clientHeight;
          if (bottom > list.scrollTop) list.scrollTop = bottom;
        }
      }
      function cancelLookup() {
        clearTimeout(timer);
        if (lookup) lookup.abort();
        lookup = null;
      }
      function lookupRecords() {
        var q = input.value.trim();
        if (q.length < 2) return;
        var request = new AbortController();
        lookup = request;
        function records(kind) {
          return fetch('/x/palette/' + kind + '?q=' + encodeURIComponent(q), { headers: { accept: 'application/json' }, credentials: 'same-origin', signal: request.signal })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) { return d?.items || []; })
            .catch(function () { return []; });
        }
        Promise.all([records('jobs'), records('contacts')]).then(function (results) {
          if (lookup !== request) return;
          jobs = results[0]; contacts = results[1]; render();
        });
      }
      function open() { opener = document.activeElement; box.hidden = false; input.value = ''; sel = 0; contacts = []; jobs = []; render(); input.focus(); }
      function close() { cancelLookup(); box.hidden = true; if (opener?.focus) opener.focus(); }
      RH.openPalette = open;
      document.querySelectorAll('[data-palette-open]').forEach(function (b) { b.addEventListener('click', function () { var d = b.closest('details'); if (d) { d.open = false; d.querySelector('summary')?.focus(); } open(); }); });
      closeButton?.addEventListener('click', close);
      document.addEventListener('keydown', function (ev) {
        if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'k' || ev.key === 'K')) { ev.preventDefault(); if (box.hidden) open(); else close(); return; }
        if (box.hidden) return;
        if (ev.key === 'Escape') { close(); }
        else if (ev.key === 'Tab' && closeButton) { ev.preventDefault(); (document.activeElement === input ? closeButton : input).focus(); }
        else if (ev.target !== input) return;
        else if (ev.key === 'ArrowDown') { ev.preventDefault(); sel = Math.max(0, Math.min(sel + 1, shown.length - 1)); render(); }
        else if (ev.key === 'ArrowUp') { ev.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
        else if (ev.key === 'Enter') { ev.preventDefault(); go(shown[sel]); }
      });
      input.addEventListener('input', function () { cancelLookup(); sel = 0; contacts = []; jobs = []; render(); timer = setTimeout(lookupRecords, 200); });
      box.addEventListener('mousedown', function (ev) { if (ev.target === box) close(); });
    }

    // Notifications: loaded the first time the bell menu opens.
    var notif = document.querySelector('[data-notifications]');
    if (notif) {
      var loaded = false;
      // jn107: show the unread dot without opening the menu.
      fetch('/x/notifications/count', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : { unread: 0 }; })
        .then(function (d) { var c = notif.querySelector('[data-notif-count]'); if (c && d.unread) { c.hidden = false; c.textContent = d.unread > 9 ? '9+' : String(d.unread); } })
        .catch(function () {});
      notif.addEventListener('toggle', function () {
        if (!notif.open || loaded) return; loaded = true;
        var listEl = notif.querySelector('[data-notif-list]');
        fetch('/x/notifications', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : { items: [] }; })
          .then(function (d) {
            listEl.innerHTML = '';
            var count = notif.querySelector('[data-notif-count]');
            if (count) { count.hidden = !d.count; count.textContent = d.count > 9 ? '9+' : String(d.count || ''); }
            if (!d.items || !d.items.length) { var p = document.createElement('p'); p.className = 'muted small'; p.style.padding = '0 8px'; p.textContent = 'All caught up. Nothing needs you right now.'; listEl.appendChild(p); return; }
            d.items.forEach(function (n) {
              var a = document.createElement('a'); a.className = 'notif-item'; a.href = n.href;
              var k = document.createElement('span'); k.className = 'kind'; k.textContent = n.kind; a.appendChild(k);
              var t = document.createElement('span'); t.textContent = n.text; a.appendChild(t);
              listEl.appendChild(a);
            });
          })
          .catch(function () { listEl.textContent = 'Notifications could not be loaded.'; });
      });
    }

    // Close an open top menu when clicking elsewhere. The API disclosure (details.api-call) and the
    // other columns-menus join the list: their open menus are absolutely positioned over the page
    // below the head, and an outside click used to land on the menu instead of the control under it
    // (field audit D7: the open API menu covered "Switch back to ROS" and swallowed its click).
    document.addEventListener('click', function (ev) {
      document.querySelectorAll('details.topmenu[open], details.acct-switch[open], details.app-menu[open], details.api-call[open], details.columns-menu[open]').forEach(function (d) { if (!d.contains(ev.target)) d.open = false; });
    });

    // Rail collapse («): hides the tool column; remembered per browser.
    var toggles = Array.from(document.querySelectorAll('[data-rail-collapse]'));
    if (toggles.length) {
      function setCollapsed(on) {
        document.body.classList.toggle('rail-collapsed', on);
        toggles.forEach(function (button) {
          var label = on ? 'Expand menu' : 'Collapse menu';
          button.setAttribute('aria-expanded', String(!on));
          button.setAttribute('aria-label', label); button.title = label;
        });
      }
      setCollapsed(RH.load ? RH.load('rh.rail.collapsed') === true : false);
      toggles.forEach(function (button) { button.addEventListener('click', function () {
        var on = !document.body.classList.contains('rail-collapsed'); setCollapsed(on);
        if (RH.save) RH.save('rh.rail.collapsed', on);
        toggles.find(function (toggle) { return toggle.getClientRects().length; })?.focus();
      }); });
    }
  });
})();

// CRM: a collapsed Add / New / Create / Import section opens as a side drawer instead of pushing the data down.
(function () {
  document.addEventListener('DOMContentLoaded', function () {
    if (document.body.getAttribute('data-app') !== 'crm') return;
    var asked = /[?&](add|compose|new|error)=/.test(location.search);
    var heads = Array.prototype.map.call(document.querySelectorAll('.crm-actions a'), function (a) { return a.textContent.toLowerCase(); }).join(' | ');
    document.querySelectorAll('.content details.panel').forEach(function (d) {
      var sum = d.querySelector(':scope > summary');
      if (!sum) return;
      var label = sum.textContent.trim();
      if (!/^\+?\s*(add|new|create|import)\b/i.test(label)) return;
      d.classList.add('drawer-auto');
      // Views open these on an empty list. Here the list stays in view until the user asks, or the section holds a result.
      if (d.open && !asked && !d.hasAttribute('data-keep-open') && !d.querySelector('table, .flash, .error, .alert')) d.open = false; // data-keep-open: a refused save keeps its form on screen
      // The noun is what the label adds: "Add a field to Equipment" adds a field, so cut at the first preposition before
      // taking the last word (the record type's own name used to match its header button and hide the panel: OB06).
      // data-drawer="here" marks a panel that only its own page section opens, never a header button.
      var noun = label.toLowerCase().split(/\s+(?:to|for|in|on|of|from)\s+/)[0].split(/\s+/).pop();
      if (d.getAttribute('data-drawer') !== 'here' && heads.indexOf(noun) >= 0 && !d.open) d.classList.add('drawer-from-head');
      var x = document.createElement('button');
      x.type = 'button'; x.className = 'drawer-x'; x.setAttribute('aria-label', 'Close'); x.textContent = '\u00d7';
      x.addEventListener('click', function () { d.open = false; });
      d.appendChild(x);
    });
    document.addEventListener('click', function (e) {
      document.querySelectorAll('details.drawer-auto[open]').forEach(function (d) {
        if (!d.contains(e.target)) d.open = false;
      });
    });
  });
})();

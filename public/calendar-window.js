// Display only. Work with the Eastern wall times displayed by both calendars,
// never the device's time zone. Unknown labels are safer left on the schedule.
(() => {
  const calendar = document.querySelector('.calendar-window');
  if (!calendar) return;
  const head = calendar.querySelector('.calendar-window-head');
  const start = head.querySelector('[data-cal-start]');
  const until = head.querySelector('[data-cal-until]');
  head.querySelector('[data-cal-print]').addEventListener('click', () => window.print());
  head.querySelector('.calendar-window-actions').hidden = false;
  if (!start) return; // Needs a Date has no hours to filter.

  const es = head.dataset.calLang === 'es';
  const status = head.querySelector('[data-cal-count]');
  const all = head.querySelector('[data-cal-all]');
  const reset = head.querySelector('[data-cal-reset]');
  const key = 'rankhub:calendar:hours:' + head.dataset.calProject;
  const defaults = [Number(start.value), Number(until.value)];
  const minutes = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  function interval(label) {
    const match = /^((?:[01]\d|2[0-3]):[0-5]\d)(?:\s*[-–—]\s*((?:[01]\d|2[0-3]):[0-5]\d|24:00))?$/.exec(label);
    if (!match) return null;
    const from = minutes(match[1]);
    const to = match[2] ? minutes(match[2]) : from + 1;
    // Overnight stops remain on their start date, as in both view models.
    return [from, to < from ? 1440 : Math.max(from + 1, to)];
  }
  const items = Array.from(calendar.querySelectorAll('[data-cal-item]'), node => ({
    node, range: interval(node.dataset.calItem), count: !node.closest('[data-cal-repeat], [data-cal-fallback]'),
  }));
  const slots = calendar.querySelectorAll('[data-cal-hour]');
  const cells = calendar.querySelectorAll('.cal-cell[role="gridcell"]');
  const total = items.filter(item => item.count).length;
  const clock = h => String(h).padStart(2, '0') + ':00';

  function show(from, to) {
    start.value = from;
    until.value = to;
    let shown = 0;
    for (const { node, range, count } of items) {
      node.hidden = !!range && (range[0] >= to * 60 || range[1] <= from * 60);
      if (count && !node.hidden) shown++;
    }
    for (const row of slots) {
      const hour = Number(row.dataset.calHour);
      const outside = hour < from || hour >= to;
      // Keep a stop spanning the first visible hour at its real start time.
      row.hidden = outside && !row.querySelector('[data-cal-item]:not([hidden]), .cal-draft');
      const add = row.querySelector('.cal-slot-add');
      if (add) add.hidden = outside;
    }
    for (const cell of cells) {
      const visible = cell.querySelectorAll('[data-cal-item]:not([hidden])');
      visible.forEach((node, i) => node.toggleAttribute('data-cal-overflow', i >= 4));
      const more = cell.querySelector('[data-cal-more]');
      if (!more) continue;
      more.hidden = visible.length <= 4;
      if (!more.hidden) more.textContent = '+' + (visible.length - 4) + (es ? ' más' : ' more');
    }
    for (const empty of calendar.querySelectorAll('[data-cal-empty]')) {
      empty.hidden = !!empty.parentElement.querySelector('[data-cal-item]:not([hidden])');
    }
    const outside = total - shown;
    const counts = es ? shown + ' de ' + total + ' en horario' : shown + ' of ' + total + ' shown';
    status.textContent = clock(from) + '–' + clock(to) + ' ET · ' + counts +
      (outside ? ' · ' + outside + (es ? ' fuera del horario' : ' outside hours') : '');
    all.disabled = from === 0 && to === 24;
    calendar.classList.add('calendar-ready');
  }

  function update(from, to, clear = false) {
    show(from, to);
    try {
      if (clear) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify([from, to]));
    } catch { /* Private browsing still supports in-page adjustments. */ }
  }

  start.addEventListener('change', () => update(Number(start.value), Math.max(Number(until.value), Number(start.value) + 1)));
  until.addEventListener('change', () => update(Math.min(Number(start.value), Number(until.value) - 1), Number(until.value)));
  all.addEventListener('click', () => update(0, 24));
  reset.addEventListener('click', () => update(...defaults, true));
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(key)); } catch { /* Use the page default. */ }
  const valid = Array.isArray(saved) && saved.length === 2 && saved.every(Number.isInteger)
    && saved[0] >= 0 && saved[0] < saved[1] && saved[1] <= 24;
  show(...(valid ? saved : defaults));
})();

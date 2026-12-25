import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import ejs from 'ejs';
import { dayGrid, miniMonth } from '../src/field/calendar-views.js';
import { buildScheduleViewModel } from '../src/ros/ros-schedule-engine.js';
import { launchPhone } from '../scripts/lib/cdp-phone.mjs';

const date = '2026-07-06';
const events = [
  ['Dawn', '06:00', '08:00'],
  ['Handoff', '07:30', '08:30'],
  ['Briefing', '08:00', '09:00'],
  ['Closing', '10:00', '11:00'],
  ['Delivery', '09:15', '10:30'],
  ['Follow up', '09:30', '09:45'],
  ['Permits', '', ''],
].map(([title, time, until], i) => ({
  id: i + 1, date, title, time, all_day: !time, kind: 'appointment',
  // July is EDT. The browser's local zone must never change the filter.
  end: until ? date + 'T' + until + ':00-04:00' : null,
  time_label: time ? time + ' – ' + until : 'All day',
}));

function render(shell, view, projectId = 8, editor = false) {
  const classic = shell === 'classic';
  const filename = new URL('../views/' + (classic ? 'tools/field-calendar' : 'ros/page-schedule') + '.ejs', import.meta.url).pathname;
  const hours = { start: 7, end: 19 };
  const grid = miniMonth('2026-07');
  const vm = classic ? { state: 'ok', extra: {
    hours, view, focus: date, today: date, month: '2026-07', week: grid.weeks[1].map(d => d.date),
    next_day: '2026-07-07', prev_day: '2026-07-05', next_week: '2026-07-13', prev_week: '2026-06-29',
    mini_month: grid, grid, day_grid: dayGrid(events, date, hours), events, by_day: { [date]: events },
    users: [], crews: [], dispatch: {present: true}, color_keys: [], event_groups: [], kinds: [],
    kind_labels: { appointment: 'Appointment' }, filters: { kinds: [], done: true },
    cal_state: {people: []}, title_modes: {}, color_modes: {}, feeds: [{ token: 'private-feed' }],
    can_edit: editor, can_admin: editor,
  }} : buildScheduleViewModel({ selectedDate: date, viewMode: view, events, projectId,
    jobs: [{ id: 21, title: 'Site survey', stage: 'approved' }] });
  const html = ejs.render(fs.readFileSync(filename, 'utf8'), {
    vm, projectId, project: { id: projectId, name: 'Crew <West>' }, query: {}, asset: p => p,
    canSchedule: editor, appointments: view === 'week' ? vm.week_events : vm.day_events, tr: s => s,
  }, { filename, includer: name => /\/(calendar-window|ros-schedule-day-list)\.ejs$/.test(name)
    ? undefined : { template: '<!-- app chrome -->' } });
  const sheets = classic ? ['app', 'skin-field'] :
    ['library', 'ros-universal-schema', 'ros-full-suite-components', 'ros-wave5-polish'];
  const links = sheets.map(sheet => '<link rel="stylesheet" href="/static/' + sheet + '.css">').join('');
  return '<!doctype html><html data-app="' + (classic ? 'field' : 'ros') + '"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    links + '<body data-shell="' + shell + '"><main class="' + (classic ? 'content' : 'rh-mobile-shell') +
    '"><nav>App navigation</nav>' + html + '</main></body></html>';
}

test('calendar controls are available to readers without granting edit or admin actions', () => {
  for (const shell of ['classic', 'ros']) {
    const html = render(shell, 'day');
    assert.match(html, /data-cal-print/);
    assert.match(html, /data-cal-start/);
    assert.doesNotMatch(html, /cal-slot-add|value="save-hours"|Pick a Day/);
  }
  assert.match(render('classic', 'day', 8, true), /value="save-hours"/);
  assert.match(render('ros', 'day', 8, true), /Pick a Day/);
  const unscheduled = render('ros', 'unscheduled');
  assert.match(unscheduled, /data-cal-print/);
  assert.doesNotMatch(unscheduled, /data-cal-start/);
});

test('hour windows preserve overlap, print the complete selection and reset safely across both shells', async () => {
  const app = http.createServer((req, res) => {
    const asset = req.url.match(/^\/static\/((?:calendar-window|app|skin-field|library|ros-[a-z0-9-]+)\.(js|css))$/);
    if (asset) {
      res.setHeader('Content-Type', asset[2] === 'js' ? 'text/javascript' : 'text/css');
      return res.end(fs.readFileSync(new URL('../public/' + asset[1], import.meta.url)));
    }
    const [, shell, mode, id] = req.url.split('/');
    if (!mode || !['classic', 'ros'].includes(shell)) { res.writeHead(404); return res.end(); }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'");
    res.end(render(shell, mode, Number(id), true));
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  let page;
  try {
    page = await launchPhone({ width: 390, height: 780, scale: 1 });
    const open = path => page.open('http://127.0.0.1:' + app.address().port + path, 50);
    const visible = selector => page.evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.checkVisibility() ?? false');
    const count = () => page.evaluate("document.querySelector('[data-cal-count]').textContent");
    const click = action => page.evaluate("document.querySelector('[data-cal-" + action + "]').click()");
    await page.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
    assert.equal((await open('/ros/day/8')).overflow, false);
    await page.evaluate(`for (const [name, hour] of [['start',8],['until',10]]) {
      const select = document.querySelector('[data-cal-' + name + ']');
      select.value = hour;
      select.dispatchEvent(new Event('change', {bubbles:true}));
    }`);
    for (const path of ['/ros/day/8', '/ros/week/8', '/classic/day/8', '/classic/week/8', '/classic/agenda/8', '/classic/month/8']) {
      await open(path);
      assert.match(await count(), /5 of 7/, path);
      if (path === '/classic/month/8') assert.equal(await visible('[data-cal-more]'), true);
      if (path.startsWith('/classic/')) {
        await page.evaluate("document.querySelector('.cal-settings').open = true");
        assert.match(await page.evaluate('document.body.innerText'), /private-feed/);
      }
      await page.send('Emulation.setEmulatedMedia', { media: 'print' });
      const text = await page.evaluate('document.body.innerText');
      assert.match(text, /Handoff/);
      assert.match(text, /08:00–10:00 ET/);
      assert.match(text, /Permits/);
      assert.doesNotMatch(text, /Dawn|Closing|private-feed|Add at|Pick a Day|App navigation|\+1 more/);
      assert.equal(text.split('Briefing').length, 2);
      if (path.startsWith('/ros/')) assert.match(text, /Site survey/);
      await page.send('Emulation.setEmulatedMedia', { media: 'screen' });
    }
    await open('/classic/day/8');
    assert.equal(await visible('[data-cal-hour="6"] .cal-slot-add'), false);
    await click('all');
    assert.match(await count(), /7 of 7/);
    assert.equal(await visible('[data-cal-hour="6"] .cal-slot-add'), true);
    await click('reset');
    assert.match(await count(), /07:00–19:00 ET · 7 of 7/);
    await open('/ros/day/8');
    assert.match(await count(), /7 of 7/);
    await page.evaluate(`const end = document.querySelector('[data-cal-until]');
      end.value = 5; end.dispatchEvent(new Event('change', {bubbles:true}));`);
    assert.match(await count(), /1 of 7/);
    assert.equal(await visible('#schedule-job-21'), true);
    await open('/ros/unscheduled/8');
    assert.equal(await visible('#schedule-job-21'), true);
    assert.equal(await visible('[data-cal-print]'), true);
    assert.equal(await visible('[data-cal-start]'), false);
    await page.evaluate("window.print = () => { window.didPrint = true; }");
    await click('print');
    assert.equal(await page.evaluate('window.didPrint'), true);
    await open('/ros/day/9');
    assert.match(await count(), /7 of 7/);
  } finally {
    if (page) await page.close();
    app.close();
  }
});

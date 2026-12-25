// test/crm.calendar-w31.browser.test.js: W3.1 in a real Chrome. A visitor books through the public page (details first, consent, a place to meet, a length),
// the details survive a change of day, the receipt shows the place; a page that nobody listed cannot be framed by another origin; the booking page in every
// mode and the Calendar tools pages fit a 390 px phone with no sideways scroll. Needs MariaDB and Chrome; skips without Chrome. Fixture data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(phone, expr, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'w31@example.com', password: 'longenough123', workspaceName: 'W31 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w31.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, userId, scope, done, port: app.server.address().port };
}
async function makeCalendar(t, name, fields = {}) {
  const c = await cal.createCalendar(t.scope, { name, duration_minutes: 30 });
  await cal.updateCalendar(t.scope, { calendar_id: c.id, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 30, ...fields });
  return { ...c, ...(await cal.readCalendar(t.scope, c.id)) };
}
const nextWeekday = (n = 3) => { let d = new Date(Date.now() + n * 86400000); while ([0, 6].includes(d.getUTCDay())) d = new Date(d.getTime() + 86400000); return d.toISOString().slice(0, 10); };

test('a visitor books in a real browser: details first, a length, a place, consent; the typed details survive a change of day; the receipt shows the place', { skip }, async () => {
  const t = await boot();
  try {
    const c = await makeCalendar(t, 'Free roof check', { widget_order: 'form_first', durations: '30, 60', meeting_locations: 'phone: We call you\nin_person: 12 Main St, Richmond', consent_text: 'I agree to be contacted about this visit.', description: '**Free** visit, no pressure.', slug: 'free-roof-check', button_text: 'Reserve my visit' });
    const day = nextWeekday();
    await t.phone.open(`${t.base}${c.custom_path}?date=${day}`);
    assert.equal(await t.phone.evaluate(`document.querySelector('.bk h1').textContent`), 'Free roof check');
    assert.equal(await t.phone.evaluate(`document.querySelector('.bk-desc strong').textContent`), 'Free');
    assert.equal(await t.phone.evaluate(`document.querySelector('.bk > .bk-step h2, .bk .bk-step h2').textContent`), 'Your details', 'form first');
    assert.equal(await t.phone.evaluate(`document.querySelector('#bk-post button[type=submit]').textContent.trim()`), 'Reserve my visit');
    // type details, then move to the next day: the page reloads and the details come back
    await t.phone.evaluate(`(() => { const set = (n, v) => { const el = document.querySelector('[name="' + n + '"]'); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }; set('name', 'Dana Fixture'); set('email', 'dana@example.com'); set('phone', '555-0100'); })()`);
    // The outgoing document already contains Dana's name. Wait for the new
    // date and its deferred form script before reading the restored fields.
    const targetDay = await t.phone.evaluate(`new URL(document.querySelector('.bk-nav a:last-child').href).searchParams.get('date')`);
    assert.ok(targetDay && targetDay !== day);
    const nextPage = t.phone.waitForEvent('Page.domContentEventFired');
    await t.phone.evaluate(`document.querySelector('.bk-nav a:last-child').click()`);
    assert.ok(await nextPage, 'the next day loaded');
    assert.equal(await t.phone.evaluate(`document.querySelector('.bk-nav strong').textContent`), targetDay);
    assert.equal(await waitFor(t.phone, `document.querySelector('[name="name"]') && document.querySelector('[name="name"]').value`, (v) => v === 'Dana Fixture'), 'Dana Fixture', 'the name was restored after the day changed');
    assert.equal(await t.phone.evaluate(`document.querySelector('[name="email"]').value`), 'dana@example.com');
    // pick a length: the times recompute
    const before = await t.phone.evaluate(`document.querySelectorAll('input[name=start_at]').length`);
    const durationPage = t.phone.waitForEvent('Page.domContentEventFired');
    await t.phone.evaluate(`(() => { const s = document.querySelector('select[name=duration]'); s.value = '60'; s.form.submit(); })()`);
    assert.ok(await durationPage, 'the requested length loaded');
    const afterLength = await t.phone.evaluate(`document.querySelectorAll('input[name=start_at]').length`);
    assert.ok(afterLength > 0 && afterLength < before, 'longer visits leave fewer starts');
    assert.equal(await t.phone.evaluate(`document.querySelector('[name="email"]').value`), 'dana@example.com');
    await t.phone.evaluate(`document.querySelector('input[name=start_at]').click(); document.querySelector('input[name=location][value=l2]').click(); document.querySelector('input[name=consent]').click();`);
    const receiptPage = t.phone.waitForEvent('Page.domContentEventFired');
    await t.phone.evaluate(`document.querySelector('#bk-post button[type=submit]').click()`);
    assert.ok(await receiptPage, 'the receipt loaded and cleared the stored visitor details');
    assert.match(await waitFor(t.phone, `document.body.innerText`, (v) => /You're booked/.test(v || '')), /You're booked/);
    const body = await t.phone.evaluate(`document.body.innerText`);
    assert.match(body, /Where: In person: 12 Main St, Richmond/);
    const row = await one('SELECT start_ms, end_ms, consent_at, meeting_choice FROM crm_appointments');
    assert.equal(Number(row.end_ms) - Number(row.start_ms), 3600000); assert.ok(row.consent_at); assert.equal(JSON.parse(row.meeting_choice).type, 'in_person');
    // the browser forgot the typed details once the booking was made
    assert.equal(await t.phone.evaluate(`window.sessionStorage.length`), 0);
  } finally { await t.done(); }
});

test('a page nobody listed cannot be framed by another origin; the same origin can; an embedded page carries no site header', { skip }, async () => {
  const t = await boot();
  try {
    const c = await makeCalendar(t, 'Frame test', { embed_origins: 'https://www.example.com' });
    const day = nextWeekday();
    const frame = (host, src) => `(async () => { const f = document.createElement('iframe'); f.id = 'probe'; f.src = ${JSON.stringify(src)}; document.body.appendChild(f); await new Promise((r) => { f.onload = r; setTimeout(r, 4000); }); try { return f.contentDocument ? f.contentDocument.title : 'blocked'; } catch (e) { return 'blocked'; } })()`;
    const same = `${t.base}/b/${c.token}?embed=1&date=${day}`;
    await t.phone.open(`${t.base}/healthz`);
    assert.match(await t.phone.evaluate(frame('same', same)), /Frame test/, 'the same origin may frame its own page');
    // another origin (localhost is a different origin from 127.0.0.1) is refused: the listed site is example.com, not this one
    await t.phone.open(`http://localhost:${t.port}/healthz`);
    assert.equal(await t.phone.evaluate(frame('other', same)), 'blocked', 'another origin cannot frame it');
    assert.equal(await t.phone.evaluate(frame('other', `${t.base}/b/${c.token}?date=${day}`)), 'blocked', 'nor without ?embed=1');
    // the embedded page itself has no sign-in header
    await t.phone.open(same);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('.pub-top')`), false);
    // the loader builds the sandboxed frame
    await t.phone.open(`${t.base}/healthz`);
    await t.phone.evaluate(`(() => { const s = document.createElement('script'); s.src = ${JSON.stringify(`${t.base}/b/${c.token}/embed.js`)}; document.body.appendChild(s); })()`);
    assert.equal(await waitFor(t.phone, `(document.querySelector('iframe') || {}).getAttribute ? document.querySelector('iframe').getAttribute('sandbox') : ''`, (v) => !!v), 'allow-forms allow-scripts allow-same-origin allow-popups');
  } finally { await t.done(); }
});

test('the booking page in every mode, the several-calendars page and the Calendar tools pages fit a 390 px phone with no sideways scroll', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const day = nextWeekday();
    const a = await makeCalendar(t, 'Standard', { slug: 'standard-visit', description: '- one\n- two\n\n**Bold** text with a very long unbroken word ' + 'x'.repeat(60) });
    const b = await makeCalendar(t, 'Form first compact', { slug: 'compact-visit', layout: 'compact', widget_order: 'form_first', durations: '30,60,90', meeting_locations: 'phone\nzoom\nin_person: 12 Main Street, Richmond, Kentucky 40475', consent_text: 'I agree to be contacted about my visit by email and text message.', questions: 'What needs checking?*\nRoof type: shingle, metal, flat' });
    const key = a.custom_path.split('/')[2];
    const pages = [`${a.path}?date=${day}`, `${b.path}?date=${day}`, `${b.path}?date=${day}&embed=1`, `${a.custom_path}?date=${day}&tz=America/Los_Angeles`, `/book/${key}?c=standard-visit,compact-visit`,
      `/crm/calendars?project=${t.projectId}&tab=settings&calendar=${b.id}`, `/crm/calendar-tools?project=${t.projectId}&tab=settings`, `/crm/calendar-tools?project=${t.projectId}&tab=messages&calendar=${b.id}`,
      `/crm/calendar-tools?project=${t.projectId}&tab=embed&calendar=${a.id}`, `/crm/calendar-tools?project=${t.projectId}&tab=troubleshoot&calendar=${a.id}&date=${day}`, `/crm/calendar-tools?project=${t.projectId}&tab=activity&calendar=${a.id}`, `/crm/calendar-tools?project=${t.projectId}&tab=deleted`];
    await q('UPDATE crm_calendars SET owner_user_id=? WHERE workspace_id=?', [t.userId, t.workspaceId]);
    const w31 = await import('../src/crm/calendar-w31.js');
    await w31.seedNotices(t.scope, { calendar_id: b.id });
    for (const path of pages) {
      const m = await t.phone.open(`${t.base}${path}`);
      assert.equal(m.overflow, false, `${path}: sideways scroll ${JSON.stringify(m.offenders)}`);
      assert.ok(await t.phone.evaluate(`document.body.innerText.length`) > 40, `${path} has content`);
    }
    // the details block and the time grid are laid out inside the 390 px column
    await t.phone.open(`${t.base}${b.path}?date=${day}`);
    const widths = await t.phone.evaluate(`[...document.querySelectorAll('.bk input:not([type=hidden]):not([type=radio]):not([type=checkbox]), .bk select, .bk textarea')].map((e) => Math.round(e.getBoundingClientRect().right)).filter((r) => r > 390).length`);
    assert.equal(widths, 0, 'no field runs past the right edge');
  } finally { await t.done(); }
});

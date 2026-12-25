import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, test } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { DEFAULT_CHROME, launchPhone } from '../scripts/lib/cdp-phone.mjs';

const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createCalendar } = await import('../src/crm/calendar.js');
const { closePool, q } = await import('../src/db.js');
const { createPortalLink } = await import('../src/field/portal.js');
const { createJobTx } = await import('../src/field/store.js');

after(closePool);

// Check visible, usable targets even when a containing panel clips an oversized form.
async function checkControls(phone, url, selectors) {
  const metrics = await phone.open(url);
  assert.equal(metrics.overflow, false, `sideways scroll on ${metrics.path}: ${JSON.stringify(metrics.offenders)}`);
  const result = await phone.evaluate(`(() => {
    const css = [...document.styleSheets].find(sheet =>
      sheet.href && new URL(sheet.href).pathname === '/static/jobber-hub.css');
    const targets = ${JSON.stringify(selectors)}.map(selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const { left, right, height, width } = el.getBoundingClientRect();
      return { left, right, height, width, visible: el.checkVisibility() };
    });
    return { styled: Boolean(css?.cssRules.length), targets };
  })()`);
  assert.ok(result.styled, `Jobber styles loaded on ${metrics.path}`);
  selectors.forEach((selector, index) => {
    const box = result.targets[index];
    assert.ok(box?.visible, `${selector} visible on ${metrics.path}`);
    assert.ok(box.left >= -1 && box.right <= 391, `${selector} is within the 390px screen: ${JSON.stringify(box)}`);
    assert.ok(box.width >= 44 && box.height >= 44, `${selector} is a 44px tap target: ${JSON.stringify(box)}`);
  });
}

test('Client Hub quote changes and staff booking and follow-up settings fit a 390px phone', {
  skip: existsSync(DEFAULT_CHROME) ? false : 'Chrome is unavailable',
}, async () => {
  assert.ok(await dbAvailable(), 'test database must be available');
  await resetTables();
  const { userId, workspaceId } = await createWorkspaceWithOwner({
    plan: 'pro', email: 'jobber-phone@example.com', password: 'sample-password', workspaceName: 'Fixture Roofing',
  });
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'Roofing', 'phone.example']);
  const scope = { userId, workspaceId, projectId: project.insertId, role: 'owner' };
  const job = await createJobTx(scope, { customer_name: 'Sample Customer' });
  const calendar = await createCalendar(scope, { name: 'Assessments', timezone: 'UTC' });
  const doc = await q(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, field_job_id)
    VALUES (?,?,'proposal','PR-MOBILE','sent',?,?)`, [workspaceId, scope.projectId, job.contact_id, job.id]);
  await q(`INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status, sent_at)
    VALUES (?,?,?,?,'[]','sent',NOW())`, [workspaceId, scope.projectId, doc.insertId, job.id]);
  const portal = await createPortalLink(scope, { job_id: job.id });
  const app = await buildApp({ logger: false });
  let phone;
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    phone = await launchPhone({ width: 390, height: 844, mobile: true });
    await checkControls(phone, base + portal.path, [
      '.jh-tab[href="#hub-appointments"]', '.jh-tab[href="#hub-requests"]', '.jh-tab[href="#hub-change-request"]',
      '#hub-change-request select[name="proposal_id"]', '#hub-change-request textarea[name="message"]',
      '#hub-change-request button[type="submit"]',
    ]);
    assert.equal(await phone.evaluate(`(() => {
      document.querySelector('a[href="#hub-change-request"]').click();
      const field = document.querySelector('#hub-change-request textarea');
      field.focus();
      return location.hash === '#hub-change-request' && document.activeElement === field;
    })()`), true, 'customer can jump to the quote and focus the message');

    const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
    await phone.setCookies(base, { rh_session: session, rh_project: scope.projectId });
    await checkControls(phone, `${base}/crm/calendar-setup?project=${scope.projectId}&tab=field-link&calendar=${calendar.id}`, [
      '[data-booking-field-link] select[name="mode"]', '[data-booking-field-link] input[name="default_arrival_window_min"]',
      '[data-booking-field-link] .jh-check', '[data-booking-field-link] button[type="submit"]',
    ]);
    await checkControls(phone, `${base}/field/proposals?project=${scope.projectId}`, [
      '[data-quote-followup-policy] .jh-check', '[data-quote-followup-policy] input[name="cadence_days"]',
      '[data-quote-followup-policy] input[name="max_reminders"]', '[data-quote-followup-policy] button[type="submit"]',
    ]);
  } finally {
    try { await phone?.close(); } finally { await app.close(); }
  }
});

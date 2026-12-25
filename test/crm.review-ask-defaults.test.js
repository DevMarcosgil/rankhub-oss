// test/crm.review-ask-defaults.test.js — Closeout 3c #75: the shipped review-ask defaults must follow the
// house style — say "a repair" (never "roof repair"), carry {{review_link}}, and personalize with the job
// actually done through the {{job.description}} merge field (the contact's latest field job). A contact with
// no job still gets a whole sentence from the token's default fallback.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const rep = await import('../src/crm/reputation.js');
const depth = await import('../src/crm/depth.js');

before(() => { assert.ok(ok, 'test database must be available'); });
beforeEach(resetTables);
after(closePool);

async function setup(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  return { workspaceId, projectId, userId };
}

test('the shipped defaults say "a repair", carry the link token and personalize with the job', async () => {
  const s = await setup('review-defaults@example.com');
  const cfg = await rep.settings(s);
  for (const text of [cfg.sms_text, cfg.email_text]) {
    assert.match(text, /a repair/, 'says "a repair"');
    assert.doesNotMatch(text, /roof repair/i, 'never "roof repair"');
    assert.match(text, /\{\{review_link\}\}/, 'carries the review link token');
    assert.match(text, /\{\{job\.description/, 'personalizes with the job done');
  }
});

test('{{job.description}} renders the actual job; a jobless contact gets the fallback sentence', async () => {
  const s = await setup('review-job@example.com');
  const dana = await crm.createContactTx(s, { name: 'Dana Sample', email: 'dana@example.com', phone: '8595550100' });
  await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, description, date_completed) VALUES (?,?, '26-99-Test', ?, 'Paid', 'roof leak repair', '2026-12-01')", [s.workspaceId, s.projectId, dana.id]);
  const cfg = await rep.settings(s);
  // draftDue substitutes {{review_link}} itself before the merge pass; mirror that here.
  const tpl = cfg.sms_text.replace(/\{\{\s*review_link\s*\}\}/g, 'https://example.com/review');
  const sms = await depth.renderMergeFields(s, tpl, dana.id);
  assert.match(sms, /roof leak repair/, 'the ask names the job that was done');
  assert.match(sms, /a repair at your place/);
  assert.doesNotMatch(sms, /\{\{/, 'no token is left unrendered');

  const noJob = await crm.createContactTx(s, { name: 'Pat Nojob', email: 'pat@example.com', phone: '8595550101' });
  const fallback = await depth.renderMergeFields(s, tpl, noJob.id);
  assert.match(fallback, /a while back — a repair\./, 'the default fallback keeps the sentence whole');
  assert.doesNotMatch(fallback, /\{\{/);
});

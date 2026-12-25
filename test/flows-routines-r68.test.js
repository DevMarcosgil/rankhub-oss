// R-68 Inbox Triage — classifier pure tests + DB boarding test (own DB).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { classifyInboundMessage } from '../src/flows/routines.js';

test('classifier: noise beats money beats lead beats admin', () => {
  assert.equal(classifyInboundMessage('Out of office until Monday'), 'noise');
  assert.equal(classifyInboundMessage('Please unsubscribe me'), 'noise');
  assert.equal(classifyInboundMessage('Did my invoice payment go through?'), 'money');
  assert.equal(classifyInboundMessage('My card was declined for the balance due'), 'money');
  assert.equal(classifyInboundMessage('I need someone to look at a leak over my kitchen, how much to repair?'), 'lead');
  assert.equal(classifyInboundMessage('Can you schedule a gutter install next week?'), 'lead');
  assert.equal(classifyInboundMessage('Thanks, see you then'), 'admin');
  assert.equal(classifyInboundMessage(''), 'admin');
});

let pool = null;
let dbReady = false;
let W;
let P;

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool, q } = await import('../src/db.js');
    pool = getPool();
    const { createWorkspaceWithOwner } = await import('../src/auth.js');
    const { workspaceId } = await createWorkspaceWithOwner({
      email: 'r68-owner@example.com', password: 'longenough123', workspaceName: 'R68 WS',
    });
    W = workspaceId;
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [W, 'R68 Business', 'r68.example', 'crr']);
    P = proj.insertId;
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('triage boards a lead conversation and digests the rest', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { q } = await import('../src/db.js');
  const mkConv = async (name, body) => {
    const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?, ?, ?, ?)',
      [W, P, name, '859-555-0100']);
    const v = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel, status) VALUES (?, ?, ?, 'sms', 'open')",
      [W, P, c.insertId]);
    const m = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status)
                         VALUES (?, ?, ?, 'sms', 'inbound', ?, 'received')`, [W, P, v.insertId, body]);
    await q('UPDATE crm_conversations SET last_message_id = ?, last_message_at = NOW() WHERE id = ?', [m.insertId, v.insertId]);
    return v.insertId;
  };
  await mkConv('Lena Leak', 'Water is coming in over my porch, can I get a quote to repair the roof?');
  await mkConv('Marty Money', 'Following up on invoice 1042 — did the payment post?');
  await mkConv('Nora Noise', 'Out of office reply: back Thursday');

  const { scanInboxTriage } = await import('../src/flows/routines.js');
  const findings = await scanInboxTriage(pool, { workspaceId: W, projectId: P });
  const keys = findings.map((f) => f.check_key);
  assert.ok(keys.includes('inbox_lead_boarded'), keys.join(','));
  assert.ok(keys.includes('inbox_money_item'), keys.join(','));
  const digest = findings.find((f) => f.check_key === 'inbox_digest');
  assert.deepEqual(digest.detail.counts, { lead: 1, money: 1, admin: 0, noise: 1, boarded: 1 });
  const boarded = findings.find((f) => f.check_key === 'inbox_lead_boarded');
  const [job] = await q('SELECT status, lead_source FROM field_jobs WHERE id = ?', [boarded.detail.job_id]);
  assert.equal(job.status, 'Needs Bid');
  assert.equal(job.lead_source, 'Inbox Triage');
  // Second run: the contact now has a recent job, so nothing new is boarded.
  const again = await scanInboxTriage(pool, { workspaceId: W, projectId: P });
  assert.equal(again.filter((f) => f.check_key === 'inbox_lead_boarded').length, 0);
});

// CEO-operability B2 (2026-12-20, Claude) — DB half. Run one file at a time with
// its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_ceo2 node --test test/harness.ceo-brief-provenance.test.js
// Audit F1/F3/F11/F14: the Brief's money figures carried no provenance and were
// wrong on the flagship project ($0 vs Books $2,007), two surfaces disagreed on
// the open-job count, and three surfaces stated three different tool counts.
// B2 ships (a) a provenance stamp {source_tool, as_of, item_count} on every
// Brief money figure and on open_jobs, (b) a reconciliation check that compares
// the Brief against Books open items and the board KPI and FAILS LOUDLY with
// both numbers when they disagree — the guard that makes the F1 defect class
// unshippable — and (c) one canonical tool-count source with a documented
// delta rule. The Brief money SOURCE fix itself is the separate moneyfix lane;
// on a tree without it, this check must DETECT the Books-only-A/R divergence
// (fixture B below), and on a tree with it, the same fixture must reconcile.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ceo2';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
await import('../src/tools/index.js');
const { assembleBrief } = await import('../src/harness/brief.js');
const { briefReconciliation } = await import('../src/harness/reconciliation.js');
const { toolCounts, toolList } = await import('../src/api/tools.js');
const { registeredKeys } = await import('../src/tools/registry.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'agency', email: `ceo2-${seq}@example.com`, password: 'longenough123', workspaceName: `CEO B2 ${seq}` });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `ceo2-${seq}.example`])).insertId);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await createKey({ workspaceId, userId, name: 'ceo2 test', scopes: ['read', 'run', 'write'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: keyRow };
  const ownerAuth = { user, workspace, kind: 'session' };
  return { workspaceId, userId, projectId, workspace, user, auth, ownerAuth };
}
const invoice = async (t, cents, status = 'issued') => {
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Pat Customer']);
  return q(
    `INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, status, total_cents, paid_cents, public_token) VALUES (?,?,?, 'invoice', ?, ?, 0, ?)`,
    [t.workspaceId, t.projectId, Number(c.insertId), status, cents, `ceo2tok${seq}-${cents}`]);
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('B2: every Brief money figure carries a provenance stamp (source_tool, as_of, item_count)', async () => {
  const t = await tenant();
  await invoice(t, 50000);
  await invoice(t, 150000);
  const brief = await assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.state.money.open_ar_cents, 200000);
  const prov = brief.state.provenance;
  assert.ok(prov, 'state.provenance exists');
  assert.ok(prov.as_of, 'the stamps carry one as_of for the state block');
  for (const fig of ['open_ar', 'open_estimates', 'open_jobs']) {
    assert.ok(prov[fig], `${fig} is stamped`);
    assert.ok(typeof prov[fig].source_tool === 'string' && prov[fig].source_tool.length > 0, `${fig} names its source tool`);
    assert.equal(typeof prov[fig].item_count, 'number', `${fig} carries item_count`);
  }
  assert.equal(prov.open_ar.item_count, 2, 'the open_ar stamp counts the items behind the figure');
  assert.equal(prov.open_ar.item_count, brief.state.money.open_invoice_count, 'the stamp item_count agrees with the figure it stamps');
});

test('B2: the reconciliation check passes when Brief and Books read the same population', async () => {
  const t = await tenant();
  await invoice(t, 200700);
  const r = await briefReconciliation(t.workspaceId, t.projectId, { auth: t.ownerAuth });
  assert.equal(r.brief.open_ar_cents, 200700);
  assert.equal(r.books.open_ar_cents, 200700, `Books reads the same total (check printed brief=${r.brief.open_ar_cents} books=${r.books.open_ar_cents})`);
  assert.equal(r.checks.money_match, true);
});

test('B2: the reconciliation check DETECTS a Books-only A/R population the Brief misses, printing both numbers', async () => {
  const t = await tenant();
  // A Job A/R line (field receivables) with NO invoice document — the Project 2
  // shape from the audit. Books open items see it; a Brief that counts only
  // invoice documents does not. On a tree WITH the moneyfix this same fixture
  // reconciles (money_match true); until then the check must say so, loudly.
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, status) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, '26-109-Bank', 'Paid']);
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, amount_cents, paid_cents) VALUES (?,?,?,?,?)',
    [t.workspaceId, t.projectId, Number(job.insertId), 200700, 0]);
  const r = await briefReconciliation(t.workspaceId, t.projectId, { auth: t.ownerAuth });
  assert.equal(r.books.open_ar_cents, 200700, `Books open items see the job A/R line (got ${r.books.open_ar_cents})`);
  if (r.brief.open_ar_cents === 200700) {
    assert.equal(r.checks.money_match, true, 'the moneyfix is in this tree: the fixture reconciles');
  } else {
    assert.equal(r.checks.money_match, false, `the check must flag the divergence, printing both numbers (brief=${r.brief.open_ar_cents}, books=${r.books.open_ar_cents})`);
    assert.equal(r.brief.open_ar_cents, 0, 'pre-moneyfix, the Brief misses the Books-only population entirely');
  }
});

test('B2: one canonical tool count — healthz, catalog and MCP derive from the same function, with the delta named', () => {
  const counts = toolCounts();
  assert.equal(counts.catalog, toolList().length, 'the canonical catalog count is the tool list length');
  assert.equal(counts.handlers, registeredKeys().length, 'the handler count is the registry length');
  assert.ok(counts.handlers >= counts.catalog, 'handlers cover the catalog');
  const handlerOnly = counts.handler_only;
  assert.ok(Array.isArray(handlerOnly), 'the delta is a named list, not a shrug');
  assert.ok(Array.isArray(counts.catalog_only), 'catalog entries without a handler are named too');
  assert.equal(counts.handlers - counts.catalog, handlerOnly.length - counts.catalog_only.length, 'the handlers/catalog difference is exactly the two named deltas');
  assert.ok(typeof counts.delta_rule === 'string' && counts.delta_rule.length > 40, 'the delta rule is written down');
});

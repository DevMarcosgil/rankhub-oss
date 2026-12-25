// Harness Wave 1 with HARNESS_BRIEF off (the default): the flag-off state must be byte-identical to
// the pre-harness behavior — no harness tool in the catalog, the dispatch answers 404 unknown_tool,
// and the MCP instructions string is exactly the legacy string.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_harness_off
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool, toolList, toolDefinition } = await import('../src/api/tools.js');
const { mcpInstructions } = await import('../src/api/mcp.js');
const { config } = await import('../src/config.js');
await import('../src/tools/index.js');

const LEGACY_INSTRUCTIONS = 'RankHub: Semrush-class SEO, local, AI-visibility, content, PR, social and reporting suite, plus the business apps: CRM (leads and quotes, tasks, payments, reviews, lead sources), Field (jobs, estimates, proposals, photos, work orders, timesheets, job profit), Books (P&L, balance sheet, cash flow, A/R and A/P aging, trial balance, general ledger) and Concierge / property management (properties, units, maintenance, moves). Start with list_projects and list_tools (toolkit seo, crm, field, books, concierge, ...), or the Semrush-style flow: list_reports -> get_report_schema -> execute_report (dry_run=true quotes the cost without spending). Reads never spend; pass run=true to allow paid calls (plan caps apply) and confirm=true to publish or send. Named business tools: crm_*, field_*, books_*, pm_*, concierge_*; their writes (books_record_deposit, books_journal_entry, books_mark_ar_paid, field_job_move, field_job_create, field_plan_open, field_plan_scale, field_plan_save, field_plan_analyze, field_plan_upload_link, pm_maintenance_request) need confirm=true. Analyze a plan PDF yourself: field_plan_upload_link (a link to put the PDF on a job; POST to it with curl, or give it to the person) -> field_measures or field_plan (poll until every page is ready) -> field_plan_sheet (look at each sheet as an image, zoom with region). Report what the drawing prints and name the sheet; never estimate a size, area or price. Bank and cards: bank_* (statement text in, preview, import, review, rules, reconcile, spending); every bank_* write needs confirm=true.';

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('the flag is off by default', () => {
  assert.equal(config.harness?.brief, false);
});

test('no harness tool exists in the catalog while the flag is off', () => {
  assert.ok(!toolList().some((x) => x.key.startsWith('harness/')), 'catalog has no harness tools');
  assert.equal(toolDefinition('harness', 'brief'), null);
});

test('the dispatch answers 404 unknown_tool for harness/brief while the flag is off', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'hoff@example.com', password: 'longenough123', workspaceName: 'Off Co', plan: 'pro' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Off Brand', 'off.example']);
  const k = await createKey({ workspaceId, userId, name: 'off', scopes: ['read'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const res = await runTool({ auth: { user, workspace, kind: 'api-key', scopes: ['read'], apiKeyId: k.id, apiKey: keyRow }, toolkit: 'harness', slug: 'brief', args: { project: Number(p.insertId) } });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'unknown_tool');
});

test('MCP instructions are byte-identical to the legacy string while the flag is off', () => {
  assert.equal(mcpInstructions(), LEGACY_INSTRUCTIONS);
});

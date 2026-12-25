// Field insurance estimates use the selected project's CRM identity without becoming invoices.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ensureTestDb, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

process.env.FIELD_ESTIMATE_BRAND = '1';
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const auth = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { createJobTx } = await import('../src/field/store.js');
const { createEstimate, saveItems, readEstimate, estimatePdfFile } = await import('../src/field/estimating.js');
const { estimatePdf } = await import('../src/field/estimate-pdf.js');
const { saveSettings } = await import('../src/crm/payments.js');
const { documentBrand, saveDocSettings } = await import('../src/crm/doc-brand.js');

let app, H, owner, sibling, other, job, id;
const url = (projectId = owner.projectId) => `/field/estimate/${id}.pdf?project=${projectId}`;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  H = harness(app, { ...auth, q, team });
  // A first-project fallback would print a different company's details.
  sibling = await H.tenant('sibling@example.com');
  const { workspaceId, userId } = sibling;
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'North branch', 'north.example.com']);
  owner = { workspaceId, userId, projectId, ...H.client(userId, workspaceId, projectId) };
  other = await H.tenant('other@example.com');
  await saveSettings(sibling.scope, { business_name: 'Sibling West' });
  await saveSettings(other.scope, { business_name: 'Foreign East' });
  await saveSettings(owner.scope, { business_name: 'North Pine Services', business_email: 'office@north.example.com',
    business_phone: '555-0101', business_address: '20 Pine Way', default_terms: 'Private invoice terms' });
  await saveDocSettings(workspaceId, projectId, { doc_payable_to: 'Private remittance', doc_tax_id: 'TAX-PRIVATE' });
  job = await createJobTx(owner.scope, { customer_name: 'Alex Maple', customer_email: 'privatecustomer@example.com',
    address: '32 Maple Lane', job_code: '26-42-Maple' });
  await q('INSERT INTO field_job_insurance (workspace_id, project_id, job_id, policy_number, claim_number, notes) VALUES (?,?,?,?,?,?)',
    [workspaceId, projectId, job.id, 'POLICY-PRIVATE', 'CLAIM-PRIVATE', 'Private adjuster note']);
  const estimate = await createEstimate(owner.scope, { job_id: job.id, name: 'Wind damage', kind: 'structure',
    layout: { overhead_pct: 0, profit_pct: 0, deductible: { mode: 'auto', flat_cents: 25035 },
      comments: 'Private estimate comment', print_comments: false } });
  id = estimate.id;
  await saveItems(owner.scope, { id, revision: estimate.revision, item: { description: 'Replace shingles',
    unit: 'SQ', quantity: 4, unit_materials_cents: 37525, depreciation: { type: 'pct', pct: 20 }, note: 'Private line memo' } });
});
after(async () => { await app?.close(); await closePool(); });

async function textOf(bytes) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      pages.push(content.items.map(item => item.str).join(' '));
    }
    return pages.join(' ').replace(/\s+/g, ' ');
  } finally { await task.destroy(); }
}

test('FIELD_ESTIMATE_BRAND enables the project-branded export', () => {
  assert.equal(config.fieldEstimateBrand, true);
});

test('a signed-in download has the selected CRM identity and job, private headers and a matching digest', async () => {
  const brand = await documentBrand({ workspace_id: owner.workspaceId, project_id: owner.projectId,
    field_job_id: job.id, contact_id: job.contact_id });
  assert.equal(brand.name, 'North Pine Services');
  assert.equal(brand.job.code, '26-42-Maple');
  const response = await owner.b.get(url());
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/pdf');
  assert.equal(response.headers['content-disposition'], `attachment; filename="Estimate-${id}.pdf"`);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.equal(response.headers['x-content-sha256'], digest(response.rawPayload));
  const text = await textOf(response.rawPayload);
  for (const field of [brand.name.toUpperCase(), brand.email, brand.phone, brand.job.code, brand.job.address, 'Alex Maple', 'Wind damage']) {
    assert.ok(field && text.includes(field), `missing ${field} in ${text}`);
  }
  assert.doesNotMatch(text, /Sibling West|Foreign East|PRIVATE|privatecustomer@example\.com/i);
});

test('the file exporter preserves item pricing and signed insurance totals in cents', async () => {
  const { totals } = await readEstimate(owner.scope, id);
  // 4 x 37525 cents, less 20% depreciation then the 25035-cent deductible.
  assert.deepEqual([totals.rcv_cents, totals.depreciation_cents, totals.acv_cents, totals.deductible_cents, totals.net_claim_cents],
    [150100, 30020, 120080, 25035, 95045]);
  const file = await estimatePdfFile(owner.scope, id);
  assert.equal(file.sha256, digest(file.bytes));
  assert.equal(file.base64, file.bytes.toString('base64'));
  const text = await textOf(file.bytes);
  assert.match(text, /Replace shingles 4 SQ \$375\.25 \$1,501\.00/);
  assert.match(text, /Replacement cost \(RCV\) \$1,501\.00/);
  assert.match(text, /Depreciation -\$300\.20/);
  assert.match(text, /Actual cash value \(ACV\) \$1,200\.80/);
  assert.match(text, /Deductible -\$250\.35/);
  assert.match(text, /Net claim \$950\.45/);
  assert.match(text, /NORTH PINE SERVICES/);
});

test('no unauthenticated, sibling project or foreign workspace download', async () => {
  const anon = await app.inject({ method: 'GET', url: url() });
  assert.equal(anon.statusCode, 302);
  assert.match(anon.headers.location, /^\/login\?next=/);
  assert.notEqual(anon.headers['content-type'], 'application/pdf');
  const json = await app.inject({ method: 'GET', url: url(), headers: { accept: 'application/json' } });
  assert.equal(json.statusCode, 401);
  assert.equal(json.json().error, 'authentication_required');
  for (const t of [sibling, other]) {
    const response = await t.b.get(url(t.projectId));
    assert.equal(response.statusCode, 404);
    assert.equal(response.headers['x-content-sha256'], undefined);
    assert.doesNotMatch(response.body, /%PDF|North Pine|Maple/i);
    await assert.rejects(estimatePdfFile(t.scope, id), { statusCode: 404 });
  }
  assert.equal((await other.b.get(url())).statusCode, 404);
});

test('jobs.view alone cannot export a priced estimate, even on an assigned job', async () => {
  const crew = await H.withRole(owner, 'crew@example.com', ['jobs.view', 'jobs.assigned_only'], 'Crew');
  await team.assign(owner.scope, { job_id: job.id, user_id: crew.userId });
  const response = await crew.b.get(url());
  assert.equal(response.statusCode, 403);
  assert.equal(response.headers['x-content-sha256'], undefined);
  assert.doesNotMatch(response.body, /%PDF|North Pine|Maple/i);
  await assert.rejects(estimatePdfFile(crew.scope, id), { statusCode: 403 });
});

test('money.view does not bypass job assignments and the next request honors a new assignment', async () => {
  const rep = await H.withRole(owner, 'rep@example.com', ['jobs.view', 'money.view', 'jobs.assigned_only'], 'Rep');
  assert.equal((await rep.b.get(url())).statusCode, 404);
  await assert.rejects(estimatePdfFile(rep.scope, id), { statusCode: 404 });
  await team.assign(owner.scope, { job_id: job.id, user_id: rep.userId });
  const response = await rep.b.get(url());
  assert.equal(response.statusCode, 200);
  assert.match(await textOf(response.rawPayload), /NORTH PINE SERVICES/);
});

test('with branding off both entry points return the original estimatePdf bytes', async () => {
  const enabled = config.fieldEstimateBrand;
  config.fieldEstimateBrand = false;
  try {
    const expected = await estimatePdf(await readEstimate(owner.scope, id));
    const file = await estimatePdfFile(owner.scope, id);
    const response = await owner.b.get(url());
    assert.equal(response.statusCode, 200);
    assert.ok(expected.equals(file.bytes));
    assert.ok(expected.equals(response.rawPayload));
    assert.doesNotMatch(await textOf(response.rawPayload), /North Pine Services/i);
  } finally { config.fieldEstimateBrand = enabled; }
});

test('a financial role without jobs.view cannot open the itemized file', async () => {
  const clerk = await H.withRole(owner, 'clerk@example.com', ['money.view'], 'Clerk');
  const response = await clerk.b.get(url());
  assert.equal(response.statusCode, 404);
  assert.equal(response.headers['x-content-sha256'], undefined);
  await assert.rejects(estimatePdfFile(clerk.scope, id), { statusCode: 404 });
});

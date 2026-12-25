// Claim pages for one job (migration 380). Policy dates sit on the claim row. Coverages, assignments,
// milestones and forms are rows the person types. Copying a coverage onto an estimate goes through
// saveLayout, so the estimate's totals are recomputed there and a posted limit is ignored.
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { writeLog, dateOf, centsOf, fmtDate, money } from './store.js';
import { can as canPerm, maskMoneyText } from './team.js';
import { readInsurance } from './insurance.js';
import { saveLayout } from './estimating.js';
import { redactLogRows } from './log-privacy.js';
import { currentContext } from '../context.js';
import { coverageKey, keysOf, checkPolicyDates, formKind, formTitle, assignmentReady, mergeCoverages, readyToCopy, documentationRows, maskBareAmounts } from './claim-rules.js';

const MAX_ROWS = 50;
const day = (v) => fmtDate(v);
const dollars = (c) => (c == null ? '' : money(c));
const yes = (v) => v === true || v === 1 || v === '1';

async function ownedJob(db, scope, jobId) {
  const row = await db.get('SELECT j.id, j.job_code, j.address, j.archived_at, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id WHERE j.id=? AND j.workspace_id=? AND j.project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id);
  return row;
}
function openJob(job) {
  if (job.archived_at) fail(409, 'This job is archived.');
}

async function policyRow(db, scope, jobId) {
  return db.get('SELECT * FROM field_job_insurance WHERE job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [jobId, scope.workspaceId, scope.projectId]);
}

export async function savePolicy(scope, input = {}) {
  const dates = checkPolicyDates(dateOf(input.policy_effective_on, 'Effective date'), dateOf(input.policy_expires_on, 'End date'));
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const row = await policyRow(db, scope, job.id);
    if (!row) fail(409, 'Save the claim on the job before setting policy dates.');
    const expected = input.revision == null || input.revision === '' ? null : Number(input.revision);
    if (expected !== null && expected !== Number(row.revision)) fail(409, 'This claim changed. Refresh before saving.');
    await db.run('UPDATE field_job_insurance SET policy_effective_on=?, policy_expires_on=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [dates.effective, dates.expires, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'claim', `Claim #${row.id} policy dates saved`);
    const fresh = await db.get('SELECT revision FROM field_job_insurance WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, scope.workspaceId, scope.projectId]);
    return { job_id: job.id, revision: Number(fresh.revision), policy_effective_on: dates.effective, policy_expires_on: dates.expires };
  });
}

// A missing key keeps the stored amount. A blank string clears it. A new coverage with neither stores null.
function moneyOrKeep(input, key, label, existing) {
  if (input[key] === undefined) return existing === undefined ? null : (existing == null ? null : Number(existing));
  return centsOf(input[key], label);
}

export async function saveCoverage(scope, input = {}) {
  const key = coverageKey(input.coverage_key);
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const n = await db.get('SELECT COUNT(*) AS n FROM field_claim_coverages WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, scope.workspaceId, scope.projectId]);
    const existing = await db.get('SELECT id, name, limit_cents, deductible_cents FROM field_claim_coverages WHERE job_id=? AND workspace_id=? AND project_id=? AND coverage_key=? FOR UPDATE', [job.id, scope.workspaceId, scope.projectId, key]);
    if (!existing && Number(n.n) >= 4) fail(409, 'This claim already has coverages A through D.');
    const name = input.name === undefined && existing ? existing.name : str(input.name, { max: 80, label: 'Coverage name' });
    const limit_cents = moneyOrKeep(input, 'limit', 'Limit', existing ? existing.limit_cents : undefined);
    const deductible_cents = moneyOrKeep(input, 'deductible', 'Deductible', existing ? existing.deductible_cents : undefined);
    let coverageId = existing ? Number(existing.id) : null;
    if (existing) await db.run('UPDATE field_claim_coverages SET name=?, limit_cents=?, deductible_cents=? WHERE id=? AND workspace_id=? AND project_id=?', [name, limit_cents, deductible_cents, existing.id, scope.workspaceId, scope.projectId]);
    else coverageId = Number((await db.run('INSERT INTO field_claim_coverages (workspace_id, project_id, job_id, coverage_key, name, limit_cents, deductible_cents) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, key, name, limit_cents, deductible_cents])).insertId);
    await writeLog(db, scope, job.id, 'claim', `Coverage #${coverageId} saved`);
    const fresh = await db.get('SELECT id, coverage_key, name, limit_cents, deductible_cents FROM field_claim_coverages WHERE job_id=? AND workspace_id=? AND project_id=? AND coverage_key=?', [job.id, scope.workspaceId, scope.projectId, key]);
    return { job_id: job.id, id: Number(fresh.id), coverage_key: fresh.coverage_key, name: fresh.name, limit_cents: fresh.limit_cents == null ? null : Number(fresh.limit_cents), deductible_cents: fresh.deductible_cents == null ? null : Number(fresh.deductible_cents) };
  });
}

const CHILD = { field_claim_assignments: 'Assignment', field_claim_milestones: 'Milestone' };
async function removeOwned(db, scope, job, table, id, label) {
  if (!CHILD[table]) fail(500, 'Unknown record.');
  const row = await db.get(`SELECT id FROM ${table} WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE`, [idOf(id, label), job.id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, `${label} not found`);
  await db.run(`DELETE FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?`, [row.id, scope.workspaceId, scope.projectId]);
  return Number(row.id);
}

export async function deleteCoverage(scope, input = {}) {
  if (!yes(input.confirm_delete)) return { pending_delete: { table: 'coverage', id: Number(input.coverage_id) } };
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const row = await db.get('SELECT id, coverage_key FROM field_claim_coverages WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.coverage_id, 'Coverage'), job.id, scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Coverage not found');
    await db.run('DELETE FROM field_claim_coverages WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'claim', `Coverage #${row.id} removed`);
    return { job_id: job.id, id: Number(row.id), deleted: true };
  });
}

export async function saveAssignment(scope, input = {}) {
  const originator = str(input.originator, { max: 120, label: 'Originator' });
  const firm = str(input.firm, { max: 120, label: 'Firm' });
  assignmentReady(originator, firm);
  const sent = dateOf(input.sent_on, 'Sent date');
  const received = dateOf(input.received_on, 'Received date');
  const status = str(input.status, { max: 40, label: 'Status' });
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    let id = input.assignment_id ? idOf(input.assignment_id, 'Assignment') : null;
    if (id) {
      const row = await db.get('SELECT id FROM field_claim_assignments WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, job.id, scope.workspaceId, scope.projectId]);
      if (!row) fail(404, 'Assignment not found');
      await db.run('UPDATE field_claim_assignments SET originator=?, firm=?, sent_on=?, received_on=?, status=? WHERE id=? AND workspace_id=? AND project_id=?', [originator, firm, sent, received, status, id, scope.workspaceId, scope.projectId]);
    } else {
      const n = await db.get('SELECT COUNT(*) AS n FROM field_claim_assignments WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, scope.workspaceId, scope.projectId]);
      if (Number(n.n) >= MAX_ROWS) fail(409, 'This claim already has 50 assignments.');
      const r = await db.run('INSERT INTO field_claim_assignments (workspace_id, project_id, job_id, originator, firm, sent_on, received_on, status) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, originator, firm, sent, received, status]);
      id = Number(r.insertId);
    }
    await writeLog(db, scope, job.id, 'claim', `Assignment #${id} saved`);
    return { job_id: job.id, id };
  });
}

export async function deleteAssignment(scope, input = {}) {
  if (!yes(input.confirm_delete)) return { pending_delete: { table: 'assignment', id: Number(input.assignment_id) } };
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const id = await removeOwned(db, scope, job, 'field_claim_assignments', input.assignment_id, 'Assignment');
    await writeLog(db, scope, job.id, 'claim', `Assignment #${id} removed`);
    return { job_id: job.id, id, deleted: true };
  });
}

export async function saveMilestone(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Milestone' });
  const happened = dateOf(input.happened_on, 'Date');
  const note = str(input.note, { max: 500, label: 'Note' });
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    let id = input.milestone_id ? idOf(input.milestone_id, 'Milestone') : null;
    if (id) {
      const row = await db.get('SELECT id FROM field_claim_milestones WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, job.id, scope.workspaceId, scope.projectId]);
      if (!row) fail(404, 'Milestone not found');
      await db.run('UPDATE field_claim_milestones SET name=?, happened_on=?, note=? WHERE id=? AND workspace_id=? AND project_id=?', [name, happened, note, id, scope.workspaceId, scope.projectId]);
    } else {
      const n = await db.get('SELECT COUNT(*) AS n FROM field_claim_milestones WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, scope.workspaceId, scope.projectId]);
      if (Number(n.n) >= MAX_ROWS) fail(409, 'This claim already has 50 milestones.');
      const r = await db.run('INSERT INTO field_claim_milestones (workspace_id, project_id, job_id, name, happened_on, note) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, name, happened, note]);
      id = Number(r.insertId);
    }
    await writeLog(db, scope, job.id, 'claim', `Milestone #${id} saved`);
    return { job_id: job.id, id, name };
  });
}

export async function deleteMilestone(scope, input = {}) {
  if (!yes(input.confirm_delete)) return { pending_delete: { table: 'milestone', id: Number(input.milestone_id) } };
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const id = await removeOwned(db, scope, job, 'field_claim_milestones', input.milestone_id, 'Milestone');
    await writeLog(db, scope, job.id, 'claim', `Milestone #${id} removed`);
    return { job_id: job.id, id, deleted: true };
  });
}

export async function saveForm(scope, input = {}) {
  const kind = formKind(input.kind);
  const title = formTitle(kind, str(input.title, { max: 120, label: 'Form name' }));
  const body = str(input.body, { max: 8000, label: 'Form text' });
  const signedName = str(input.signed_name, { max: 120, label: 'Signed by' });
  const signedOn = dateOf(input.signed_on, 'Signed on');
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    let id = input.form_id ? idOf(input.form_id, 'Form') : null;
    if (id) {
      const row = await db.get('SELECT id FROM field_claim_forms WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, job.id, scope.workspaceId, scope.projectId]);
      if (!row) fail(404, 'Form not found');
      await db.run('UPDATE field_claim_forms SET kind=?, title=?, body=?, signed_name=?, signed_on=? WHERE id=? AND workspace_id=? AND project_id=?', [kind, title, body, signedName, signedOn, id, scope.workspaceId, scope.projectId]);
    } else {
      const n = await db.get('SELECT COUNT(*) AS n FROM field_claim_forms WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, scope.workspaceId, scope.projectId]);
      if (Number(n.n) >= MAX_ROWS) fail(409, 'This claim already has 50 forms.');
      const r = await db.run('INSERT INTO field_claim_forms (workspace_id, project_id, job_id, kind, title, body, signed_name, signed_on) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, kind, title, body, signedName, signedOn]);
      id = Number(r.insertId);
    }
    await writeLog(db, scope, job.id, 'claim', `Form #${id} saved`);
    return { job_id: job.id, id, title, kind };
  });
}

export async function deleteForm(scope, input = {}) {
  if (!yes(input.confirm_delete)) return { pending_delete: { table: 'form', id: Number(input.form_id) } };
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const row = await db.get('SELECT id, title FROM field_claim_forms WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.form_id, 'Form'), job.id, scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Form not found');
    await db.run('DELETE FROM field_claim_forms WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'claim', `Form #${row.id} removed`);
    return { job_id: job.id, id: Number(row.id), deleted: true };
  });
}

export async function addNote(scope, input = {}) {
  const said = str(input.said, { max: 2000, min: 1, label: 'Note' });
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    await writeLog(db, scope, job.id, 'claim', said);
    return { job_id: job.id };
  });
}

function splitRef(v) {
  const [id, revision] = String(v || '').split(':');
  return { id, revision };
}

// Copies the stored coverages onto one estimate of this job. limit and deductible posted with
// the request are not read. A locked estimate and a stale revision come back as 409 from saveLayout.
export async function useCoverages(scope, input = {}) {
  const ref = input.estimate_id ? { id: input.estimate_id, revision: input.revision } : splitRef(input.estimate);
  const keys = keysOf(input.keys);
  const replace = yes(input.replace);
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    openJob(job);
    const rows = await db.all('SELECT coverage_key, name, limit_cents, deductible_cents FROM field_claim_coverages WHERE job_id=? AND workspace_id=? AND project_id=? AND coverage_key IN (?,?,?,?)', [job.id, scope.workspaceId, scope.projectId, 'A', 'B', 'C', 'D']);
    const picked = keys.map((key) => {
      const row = rows.find((r) => r.coverage_key === key);
      if (!row) fail(404, `Coverage ${key} is not on this claim.`);
      const shaped = { key, name: row.name, limit_cents: row.limit_cents == null ? null : Number(row.limit_cents), deductible_cents: row.deductible_cents == null ? null : Number(row.deductible_cents) };
      readyToCopy(shaped);
      return shaped;
    });
    const est = await db.get('SELECT id, job_id, revision, status, layout FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(ref.id, 'Estimate'), scope.workspaceId, scope.projectId]);
    if (!est || Number(est.job_id) !== Number(job.id)) fail(404, 'Estimate not found');
    const layout = typeof est.layout === 'string' ? JSON.parse(est.layout) : (est.layout || {});
    const merged = mergeCoverages(layout.coverages, picked, { replace });
    if (!merged.added.length && !merged.replaced.length) fail(409, 'Those coverages are already on the estimate. Tick replace to overwrite the name, limit and deductible.');
    const saved = await saveLayout(scope, { id: est.id, revision: ref.revision, layout: { ...layout, coverages: merged.coverages } });
    await writeLog(db, scope, job.id, 'claim', `Coverages ${[...merged.added, ...merged.replaced].join(', ')} copied onto estimate #${est.id}`);
    return { job_id: job.id, estimate_id: est.id, added: merged.added, replaced: merged.replaced, skipped: merged.skipped, revision: saved.revision };
  });
}

// Claim data is personal and insurance data: carrier, policy and claim numbers, adjuster contact, the customer's name
// and address, form bodies and signer names. Owner decision 2026-11-12 (kept as built): an
// API key (MCP tool or JSON) reads a claim only when the role it acts for holds both jobs.view and money.view. A
// browser login is not limited here.
export async function claimApiRefusal(scope, auth) {
  const viaKey = auth?.kind === 'api-key' || currentContext().priceAuth?.kind === 'api-key';
  if (!viaKey) return null;
  if ((await canPerm(scope, 'jobs.view')) && (await canPerm(scope, 'money.view'))) return null;
  return 'An API key reads claim pages only for a role with jobs.view and money.view.';
}

const likeOf = (v) => `%${String(v).slice(0, 160).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

export async function readClaim(scope, jobId, { q: search = '', kind = '', docQ = '' } = {}) {
  const job = await one('SELECT j.id, j.job_code, j.address, j.archived_at, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id WHERE j.id=? AND j.workspace_id=? AND j.project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  const ins = await readInsurance(scope, job.id);
  const stored = ins.claim;
  // A missing row is not a filed claim. blankClaim uses revision 0 and the column's default status.
  const claim = stored.revision ? stored : { ...stored, claim_status: '' };
  const [coverages, assignments, milestones, forms, estimates] = await Promise.all([
    q('SELECT id, coverage_key, name, limit_cents, deductible_cents FROM field_claim_coverages WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY coverage_key', [job.id, scope.workspaceId, scope.projectId]),
    q('SELECT id, originator, firm, sent_on, received_on, status FROM field_claim_assignments WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id', [job.id, scope.workspaceId, scope.projectId]),
    q('SELECT id, name, happened_on, note FROM field_claim_milestones WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY happened_on IS NULL, happened_on, id', [job.id, scope.workspaceId, scope.projectId]),
    q('SELECT id, kind, title, body, signed_name, signed_on, created_at, updated_at FROM field_claim_forms WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id', [job.id, scope.workspaceId, scope.projectId]),
    q('SELECT id, name, status, revision, layout FROM field_estimates WHERE job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY id', [job.id, scope.workspaceId, scope.projectId]),
  ]);
  const kindFilter = String(kind || '').trim();
  if (kindFilter && !/^[a-z0-9_]{1,16}$/i.test(kindFilter)) fail(400, 'Filter must be a log kind.');
  const needle = String(search || '').trim();
  const seeMoney = await canPerm(scope, 'money.view');
  const logArgs = [scope.workspaceId, scope.projectId, job.id];
  let logSql = 'SELECT id, kind, said, created_at, subject_worker_id FROM field_log WHERE workspace_id=? AND project_id=? AND job_id=?';
  if (kindFilter) { logSql += ' AND kind=?'; logArgs.push(kindFilter); }
  // A role with money.view searches the stored text. Any other role searches the masked text in code below, so a
  // typed amount cannot be found by its digits (a search for 1,500 finds nothing where $1,500 is hidden).
  if (needle && seeMoney) { logSql += " AND said LIKE ? ESCAPE '\\\\'"; logArgs.push(likeOf(needle)); }
  logSql += ' ORDER BY id DESC LIMIT 200';
  const saidOf = (s) => (seeMoney ? s : maskBareAmounts(maskMoneyText(s))); // owner decision 2026-11-12: bare amounts too
  let timeline = (await redactLogRows(scope, await q(logSql, logArgs))).map((r) => ({ ...r, said: saidOf(r.said) }));
  if (needle && !seeMoney) {
    const n = needle.toLowerCase();
    timeline = timeline.filter((r) => String(r.said || '').toLowerCase().includes(n));
  }
  // Photos and files need documents.view. A file marked owner-only needs the admin permission, which an API key never holds.
  const canDocs = await canPerm(scope, 'documents.view');
  const ownerOnly = await canPerm(scope, 'admin');
  const photos = canDocs ? await q('SELECT id, caption, created_at, taken_at FROM field_photos WHERE job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 200', [job.id, scope.workspaceId, scope.projectId]) : [];
  const docsSql = `SELECT id, name, created_at FROM field_documents WHERE job_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${ownerOnly ? '' : " AND access <> 'owner'"} ORDER BY id DESC LIMIT 200`;
  const documents = canDocs ? await q(docsSql, [job.id, scope.workspaceId, scope.projectId]) : [];
  const notes = timeline.filter((r) => r.kind === 'note' || r.kind === 'claim');
  const shapedCoverages = coverages.map((c) => ({ id: Number(c.id), coverage_key: c.coverage_key, name: c.name, limit_cents: c.limit_cents == null ? null : Number(c.limit_cents), deductible_cents: c.deductible_cents == null ? null : Number(c.deductible_cents), limit_label: dollars(c.limit_cents), deductible_label: dollars(c.deductible_cents) }));
  return {
    job: { id: Number(job.id), job_code: job.job_code, address: job.address || '', customer_name: job.customer_name || '', archived_at: job.archived_at || null },
    claim: { ...claim, policy_effective_on: day(claim.policy_effective_on), policy_expires_on: day(claim.policy_expires_on), date_of_loss: day(claim.date_of_loss) },
    math: ins.math,
    revision: Number(claim.revision || 0),
    coverages: shapedCoverages,
    assignments: assignments.map((a) => ({ ...a, id: Number(a.id), sent_on: day(a.sent_on), received_on: day(a.received_on) })),
    milestones: milestones.map((m) => ({ ...m, id: Number(m.id), happened_on: day(m.happened_on) })),
    forms: forms.map((f) => ({ ...f, id: Number(f.id), signed_on: day(f.signed_on) })),
    estimates: estimates.map((e) => {
      const layout = typeof e.layout === 'string' ? JSON.parse(e.layout) : (e.layout || {});
      return { id: Number(e.id), name: e.name, status: e.status, revision: Number(e.revision), coverage_keys: (layout.coverages || []).map((c) => c.key).filter(Boolean) };
    }),
    timeline: timeline.map((r) => ({ id: Number(r.id), kind: r.kind, said: r.said, created_at: r.created_at })),
    documents: documentationRows({
      photos: photos.map((p) => ({ id: p.id, caption: p.caption, at: p.taken_at || p.created_at, href: `/field/photo?project=${scope.projectId}&id=${p.id}` })),
      documents: documents.map((d) => ({ id: d.id, name: d.name, at: d.created_at, href: `/field/documents/${d.id}/download?project=${scope.projectId}` })),
      forms: forms.map((f) => ({ id: f.id, title: f.title, at: f.updated_at || f.created_at, href: `/field/claim?project=${scope.projectId}&job=${job.id}&tab=forms` })),
      notes: notes.map((n) => ({ id: n.id, said: n.said, at: n.created_at, href: `/field/claim?project=${scope.projectId}&job=${job.id}&tab=timeline` })),
    }, docQ),
  };
}

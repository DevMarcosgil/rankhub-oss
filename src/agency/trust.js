// The verified hostname is the public selector. The signed-in agency is the editor selector.
// Revisions are immutable. Approval and publication are separate owner actions on exact revisions.
import { config } from '../config.js';
import { q, one } from '../db.js';
import { txRetry } from '../crm/store.js';
import { platformOperator } from '../launch/platform-access.js';
import { planAllowsAgency, requireAgency } from './core.js';
import { fail, positiveInt } from './util.js';

export const DOCUMENTS = Object.freeze({
  terms: {
    title: 'Terms of service', path: '/terms',
    template: 'Provider and effective date\n[Identify the legal service provider, dates and parties.]\n\nService and fees\n[Describe the service, limits, renewal, pricing and cancellation process.]\n\nCustomer responsibilities\n[Describe acceptable use, account security and responsibilities for content.]\n\nEnding service\n[Explain termination, export, deletion and dispute procedures.]\n\nContact\n[Supply the approved contact and governing law.]',
  },
  dpa: {
    title: 'Data processing agreement', path: '/dpa',
    template: 'Scope and roles\n[Name the parties, their roles, processing purposes and duration.]\n\nData and instructions\n[List categories of people, personal data, processing locations and documented instructions.]\n\nControls and transfers\n[Describe verified safeguards, subprocessors, international transfers and safeguards for those transfers.]\n\nRequests and incidents\n[Define assistance, reporting, contacts and audit rights.]\n\nEnd of processing\n[Specify return, deletion and retention. State how the agreement is accepted.]',
  },
  backup: {
    title: 'Backup and recovery', path: '/trust',
    template: 'Scope and retention\n[Describe data included and excluded, storage locations and verified retention.]\n\nRecovery\n[Describe the recovery process, latest successful restore test and limitations.]',
  },
  notice: {
    title: 'Service notice', path: '/trust',
    template: '[Describe the verified issue, affected service, time zone and start time.]\n[Describe the impact, workaround if available and next update.]',
  },
  offer: {
    title: 'Service offer', path: '/trust',
    template: '[Name the service and intended customer.]\n[Describe the included work, limits, cost, billing period and optional charges.]\n[Provide an approved way for prospective clients to get in touch.]',
  },
});

export async function directAgency(auth, ownerOnly = false) {
  if (auth?.support || auth?.impersonator || auth?.internal) fail(403, 'Use your own agency session.', 'direct_session_required');
  const ctx = await requireAgency(auth, { ownerOnly });
  if (ctx.agency.parent_workspace_id) fail(403, 'Only a parent agency can manage this workspace.');
  return ctx;
}

export function confirmAction(input) {
  if (input.confirm !== '1' && input.confirm !== true) fail(400, 'Review and confirm this action.', 'confirmation_required');
}

export async function lockAgency(db, auth, { ownerOnly = true, allowDowngrade = false } = {}) {
  const agencyId = auth.workspace.id;
  const row = await db.get(`SELECT w.id, w.plan, u.role, u.totp_enabled_at, u.email_verified_at, u.home_workspace_id
    FROM workspaces w JOIN users u ON u.workspace_id=w.id AND u.id=?
    WHERE w.id=? AND w.is_agency=1 AND w.parent_workspace_id IS NULL AND w.delete_requested_at IS NULL
    AND u.deactivated_at IS NULL AND u.session_version=? FOR UPDATE`, [auth.user.id, agencyId, auth.user.session_version]);
  if (!row || !(ownerOnly ? row.role === 'owner' : ['owner', 'admin'].includes(row.role))) fail(403, 'Sign in to the agency again.');
  if (!allowDowngrade && !planAllowsAgency(row.plan)) fail(402, 'The agency plan is required.');
  return row;
}

const canonicalHost = () => new URL(config.appUrl).hostname.toLowerCase();
const platformScope = auth => !!config.trustPlatformWorkspaceId && Number(auth.workspace.id) === config.trustPlatformWorkspaceId && platformOperator(auth);

export async function releaseDomains(auth) {
  const domains = await q("SELECT id,domain FROM workspace_domains WHERE workspace_id=? AND purpose='app' AND verified_at IS NOT NULL ORDER BY domain", [auth.workspace.id]);
  if (platformScope(auth)) domains.unshift({ id: 0, domain: canonicalHost() });
  return domains;
}

async function releaseTarget(db, auth, scope, domainId) {
  if (domainId === 0 || domainId === '0') {
    if (!platformScope(auth) || scope.plan !== 'internal' || !scope.totp_enabled_at || !scope.email_verified_at ||
        (scope.home_workspace_id && scope.home_workspace_id !== scope.id)) fail(403, 'This session cannot publish on the platform domain.');
    return { id: 0, domain: canonicalHost(), brand_name: config.appName };
  }
  const target = await db.get(`SELECT d.id,d.domain,b.brand_name FROM workspace_domains d
    JOIN agency_brand b ON b.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.id=? AND d.purpose='app'
    AND d.verified_at IS NOT NULL AND b.brand_name<>'' FOR UPDATE`, [scope.id, positiveInt(domainId, 'App domain')]);
  if (!target || target.domain === canonicalHost()) fail(404, 'A verified app domain and brand name are required.', 'not_found');
  return target;
}

function copyOf(body) {
  if (typeof body !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) fail(400, 'Use plain text.');
  const text = body.replace(/\r\n?/g, '\n').trim();
  if (!text || text.length > 24000) fail(400, 'Enter 1 to 24,000 characters.');
  return text;
}

export async function changeDocument(auth, kind, operation, input) {
  if (!Object.hasOwn(DOCUMENTS, kind) || !['draft','approve','publish','withdraw'].includes(operation)) fail(400, 'Unknown document or action.');
  const ownerOnly = operation !== 'draft';
  const { agency, user } = await directAgency(auth, ownerOnly);
  if (ownerOnly) confirmAction(input);
  return txRetry(async db => {
    const scope = await lockAgency(db, auth, { ownerOnly, allowDowngrade: operation === 'withdraw' });
    const latest = await db.get('SELECT id FROM agency_trust_revisions WHERE workspace_id=? AND kind=? ORDER BY id DESC LIMIT 1 FOR UPDATE', [agency.id, kind]);
    const stale = () => fail(409, 'The document changed. Reload and review the latest version.', 'stale_revision');
    let revision;
    if (operation === 'draft') {
      if (String(input.previous) !== String(latest?.id ?? 0)) stale();
      const write = await db.run('INSERT INTO agency_trust_revisions (workspace_id,kind,body,created_by) VALUES (?,?,?,?)',
        [agency.id, kind, copyOf(input.body), user.id]);
      revision = write.insertId;
    } else {
      revision = positiveInt(input.revision, 'Revision');
      const row = await db.get('SELECT id,body,approved_at,published_at,withdrawn_at FROM agency_trust_revisions WHERE workspace_id=? AND kind=? AND id=? FOR UPDATE', [agency.id, kind, revision]);
      if (!row) fail(404, 'Revision not found.', 'not_found');
      if (operation !== 'withdraw' && Number(latest.id) !== revision) stale();
      if (operation === 'approve') {
        if (row.approved_at || row.withdrawn_at) stale();
        if (/\[|\]|\b(TBD|TODO|TBC|placeholder)\b|\{\{/i.test(row.body)) fail(400, 'Replace all template prompts before approval.');
        await db.run('UPDATE agency_trust_revisions SET approved_by=?,approved_at=NOW(3) WHERE workspace_id=? AND id=?', [user.id, agency.id, revision]);
      } else if (operation === 'publish') {
        if (!row.approved_at || row.published_at || row.withdrawn_at) stale();
        const target = await releaseTarget(db, auth, scope, input.domain_id);
        // One active edition per kind. The previous text stays visible until the replacement commits.
        await db.run('UPDATE agency_trust_revisions SET withdrawn_by=?,withdrawn_at=NOW(3) WHERE workspace_id=? AND kind=? AND published_at IS NOT NULL AND withdrawn_at IS NULL', [user.id, agency.id, kind]);
        await db.run('UPDATE agency_trust_revisions SET published_by=?,published_at=NOW(3),domain_id=?,hostname=?,brand_name=? WHERE workspace_id=? AND id=?',
          [user.id, target.id, target.domain, target.brand_name, agency.id, revision]);
      } else {
        if (!row.published_at || row.withdrawn_at) stale();
        await db.run('UPDATE agency_trust_revisions SET withdrawn_by=?,withdrawn_at=NOW(3) WHERE workspace_id=? AND id=?', [user.id, agency.id, revision]);
      }
    }
    await db.run('INSERT INTO crm_activity (workspace_id,project_id,actor_id,action,entity_id,detail) VALUES (?,0,?,?,?,?)',
      [agency.id, user.id, 'agency.trust.' + operation, revision, kind + ' revision ' + revision]);
    return { ok: true, revision, operation };
  });
}

export async function editorialState(workspaceId) {
  const rows = await q(`SELECT r.id,r.kind,r.body,r.created_at,r.approved_at,r.published_at,r.withdrawn_at,r.hostname,
    (r.kind='notice' AND r.published_at<=DATE_SUB(NOW(3),INTERVAL 24 HOUR)) AS expired
    FROM agency_trust_revisions r WHERE r.workspace_id=? AND
    (r.id IN (SELECT MAX(id) FROM agency_trust_revisions WHERE workspace_id=? GROUP BY kind)
    OR (r.published_at IS NOT NULL AND r.withdrawn_at IS NULL)) ORDER BY r.id DESC`, [workspaceId, workspaceId]);
  return Object.entries(DOCUMENTS).map(([kind, def]) => ({
    ...def, kind, latest: rows.find(r => r.kind === kind) || null,
    released: rows.find(r => r.kind === kind && r.published_at && !r.withdrawn_at) || null,
  }));
}

// Always use the request Host. Neither the viewer's login nor a query parameter selects an agency.
export async function publicDocuments(hostHeader) {
  const host = String(hostHeader || '').toLowerCase();
  const result = { name: config.appName, documents: {} };
  if (!/^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host)) return result;
  const hostname = host.split(':')[0];
  let target;
  if (hostname === canonicalHost()) {
    if (!config.trustPlatformWorkspaceId) return result;
    target = { workspace_id: config.trustPlatformWorkspaceId, id: 0 };
  } else {
    target = await one("SELECT d.workspace_id,d.id FROM workspace_domains d JOIN workspaces w ON w.id=d.workspace_id WHERE d.domain=? AND d.purpose='app' AND d.verified_at IS NOT NULL AND w.is_agency=1", [hostname]);
    if (!target) return result;
  }
  const rows = await q(`SELECT r.kind,r.body,r.brand_name,r.published_at FROM agency_trust_revisions r
    JOIN workspaces w ON w.id=r.workspace_id
    LEFT JOIN workspace_domains d ON d.id=r.domain_id AND d.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.domain_id=? AND r.hostname=? AND w.is_agency=1 AND w.parent_workspace_id IS NULL
      AND w.delete_requested_at IS NULL AND w.plan IN ('internal','agency')
      AND ((r.domain_id=0 AND w.plan='internal') OR (d.domain=r.hostname AND d.purpose='app' AND d.verified_at IS NOT NULL))
      AND r.approved_at IS NOT NULL AND r.published_at IS NOT NULL AND r.withdrawn_at IS NULL
      AND (r.kind<>'notice' OR r.published_at>DATE_SUB(NOW(3),INTERVAL 24 HOUR)) ORDER BY r.id`, [target.workspace_id, target.id, hostname]);
  for (const row of rows) {
    if (!Object.hasOwn(DOCUMENTS, row.kind)) continue;
    result.name = row.brand_name;
    result.documents[row.kind] = { title: DOCUMENTS[row.kind].title, body: row.body, name: row.brand_name, published_at: row.published_at };
  }
  return result;
}

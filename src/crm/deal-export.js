// src/crm/deal-export.js — W1.3 D-A1-074: the deal list as CSV. It takes the same filters the deal list takes (search, owner,
// stage dates, custom field, follower, lsa source) and the same visibility (assigned-only logins see only their deals).
// The amount column is left empty when the login has no money.view. Every query carries workspace and project.
import { q, one } from '../db.js';
import { dealVisibilitySql, ensurePipeline } from './store.js';
import { normalizeDealFilters, dealFilterSql } from './deals-w12.js';
import { requireLevel } from './pipeline-access.js'; // W1.3 GHL-103
import { formulaSafe } from '../util/csv.js';

export const DEAL_EXPORT_COLUMNS = ['title', 'contact', 'stage', 'status', 'amount', 'owner', 'close_date', 'created', 'last_activity'];

const cell = v => { const s = formulaSafe(String(v ?? '')); return `"${s.replaceAll('"', '""')}"`; };
const money = cents => (cents == null ? '' : (Number(cents) / 100).toFixed(2));
const day = v => (v ? new Date(v).toISOString().slice(0, 10) : '');
const stamp = v => (v ? new Date(v).toISOString().replace('T', ' ').slice(0, 19) : '');

// input: { pipeline_id, archived, hideMoney, filters... }. Returns { filename, csv, count }.
export async function exportDeals(scope, input = {}) {
  const pipelineId = input.pipeline_id ? Number(input.pipeline_id) : await ensurePipeline(scope);
  const pipe = await one('SELECT id FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [pipelineId, scope.workspaceId, scope.projectId]);
  if (!pipe) return { filename: 'opportunities.csv', csv: cell('title') + '\r\n', count: 0 };
  await requireLevel(null, scope, pipelineId, 'view'); // a pipeline this login may not use is a 404, not an empty file
  const f = normalizeDealFilters(input.filters ?? {});
  const fsql = dealFilterSql(scope, f);
  const vis = await dealVisibilitySql(scope, 'o');
  const archived = input.archived === true || input.archived === '1';
  const like = `%${String(f.search ?? '').slice(0, 160)}%`;
  // Same owner and lsa rules as readPipeline (store.js): 'none' is unassigned, a number is that user.
  let ownerSql = ''; const ownerArgs = [];
  if (f.owner === 'none') ownerSql = ' AND o.assignee_id IS NULL';
  else if (f.owner) { ownerSql = ' AND o.assignee_id=?'; ownerArgs.push(Number(f.owner)); }
  const lsaSql = input.source === 'lsa' ? ' AND EXISTS (SELECT 1 FROM crm_lsa_leads l WHERE l.workspace_id=o.workspace_id AND l.project_id=o.project_id AND l.opportunity_id=o.id)' : '';
  const args = [scope.workspaceId, scope.projectId, pipelineId, like, like, ...vis.args, ...ownerArgs, ...fsql.args];
  const rows = await q(`SELECT o.title, o.amount_cents, o.status, o.close_date, o.created_at, o.last_activity_at, c.name AS contact_name, s.name AS stage_name, ou.name AS owner_name
    FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id
    LEFT JOIN users ou ON ou.id=o.assignee_id AND ou.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND s.pipeline_id=? AND o.archived_at IS ${archived ? 'NOT ' : ''}NULL AND (o.title LIKE ? OR c.name LIKE ?)${vis.sql}${ownerSql}${lsaSql}${fsql.where}
    ORDER BY o.created_at, o.id LIMIT 5000`, args);
  const head = DEAL_EXPORT_COLUMNS.join(',');
  const body = rows.map(r => [
    r.title, r.contact_name, r.stage_name, r.status,
    input.hideMoney ? '' : money(r.amount_cents),
    r.owner_name || '', day(r.close_date), stamp(r.created_at), stamp(r.last_activity_at),
  ].map(cell).join(','));
  return { filename: 'opportunities.csv', csv: [head, ...body].join('\r\n'), count: rows.length };
}

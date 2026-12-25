// src/crm/deals-w12.js — W1.2 opportunities: followers on contacts and deals (F-231, GHL-109), saved deal views (GHL-106), board filters
// (GHL-110), list columns (GHL-105), card colors by tag (GHL-112), bulk edit of owner / pipeline / field (D-A1-013), and delete / restore of
// deals and whole pipelines (D-A1-065). Every query carries workspace and project; a login that may not see a deal never reaches it.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, confirmDelete, deletedActivity, quoted, dealVisibilitySql } from './store.js';
import { notify } from './notifications.js';
import * as depth from './depth.js';
import { requireLevel } from './pipeline-access.js'; // W1.3 GHL-103
import { logRun, logFailure, trashPut, insertRow, restoreEntry } from './bulk-runs.js';
import { recordStageMove } from './stage-moves.js'; // GHL parity lane D GHL-375: stage-move log (CRM_STAGE_MOVE_LOG only)
import { afterDealMove, stageStatusIn } from '../journey-sync.js'; // cross-pipeline moves sync like a single move (same import depth.js uses)

const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const idList = (v, max) => { const a = [...new Set(arr(v).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]; if (!a.length || a.length > max) fail(400, `Select 1-${max}`); return a; };
const ph = a => a.map(() => '?').join(',');

// ---------- small per-project settings in crm_contact_config (user_id 0 = the project, a real id = that person) ----------
async function confGet(db, scope, k, userId = 0) {
  const r = await db.get('SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k=?', [scope.workspaceId, scope.projectId, userId, k]);
  return r ? r.v : null;
}
async function confSet(db, scope, k, v, userId = 0) {
  if (v == null) await db.run('DELETE FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k=?', [scope.workspaceId, scope.projectId, userId, k]);
  else await db.run('INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [scope.workspaceId, scope.projectId, userId, k, v]);
}
const reader = { get: one, run: q };

// ---------- followers (F-231, GHL-109) ----------
export const FOLLOWER_MAX = 10;
const FK = { contact: { table: 'crm_contact_followers', col: 'contact_id' }, deal: { table: 'crm_deal_followers', col: 'opportunity_id' } };
async function followTarget(db, scope, kind, id) {
  if (kind === 'contact') {
    const c = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    return { id: c.id, label: c.name };
  }
  const vis = await dealVisibilitySql(scope, 'o');
  const d = await db.get(`SELECT o.id, o.title FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(id, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args]);
  if (!d) fail(404, 'Deal not found');
  return { id: d.id, label: d.title };
}
export async function listFollowers(scope, kind, id) {
  const k = FK[kind] || fail(400, 'Choose contact or deal');
  await followTarget(reader, scope, kind, id);
  return q(`SELECT u.id, u.name, u.email FROM ${k.table} f JOIN users u ON u.id=f.user_id AND u.workspace_id=f.workspace_id WHERE f.workspace_id=? AND f.project_id=? AND f.${k.col}=? ORDER BY u.name, u.id`, [scope.workspaceId, scope.projectId, Number(id)]);
}
export async function addFollower(scope, input) {
  const kind = String(input.kind || ''); const k = FK[kind] || fail(400, 'Choose contact or deal');
  return tx(async db => {
    const t = await followTarget(db, scope, kind, input.id);
    const uid = idOf(input.user_id, 'Team member');
    if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [uid, scope.workspaceId])) fail(400, 'A follower must be a member of this workspace');
    if (await db.get(`SELECT 1 AS x FROM ${k.table} WHERE ${k.col}=? AND user_id=? AND workspace_id=?`, [t.id, uid, scope.workspaceId])) return { id: t.id, user_id: uid, added: false };
    if (Number((await db.get(`SELECT COUNT(*) AS n FROM ${k.table} WHERE ${k.col}=? AND workspace_id=?`, [t.id, scope.workspaceId])).n) >= FOLLOWER_MAX) fail(409, `A ${kind} can have up to ${FOLLOWER_MAX} followers`);
    await db.run(`INSERT INTO ${k.table} (workspace_id, project_id, ${k.col}, user_id) VALUES (?,?,?,?)`, [scope.workspaceId, scope.projectId, t.id, uid]);
    await activity(db, scope, `${kind}.follower_added`, t.id, `${t.label}: user ${uid}`);
    if (uid !== scope.userId) await notify(scope, [uid], { kind: 'workflow_notification', title: `You now follow: ${t.label}`, url: kind === 'deal' ? `/crm/opportunities?project=${scope.projectId}&opportunity=${t.id}` : `/crm/contacts?project=${scope.projectId}&contact=${t.id}` }, { db });
    return { id: t.id, user_id: uid, added: true };
  });
}
export async function removeFollower(scope, input) {
  const kind = String(input.kind || ''); const k = FK[kind] || fail(400, 'Choose contact or deal');
  return tx(async db => {
    const t = await followTarget(db, scope, kind, input.id);
    const r = await db.run(`DELETE FROM ${k.table} WHERE ${k.col}=? AND user_id=? AND workspace_id=?`, [t.id, idOf(input.user_id, 'Team member'), scope.workspaceId]);
    if (r.affectedRows) await activity(db, scope, `${kind}.follower_removed`, t.id, `${t.label}: user ${Number(input.user_id)}`);
    return { id: t.id, removed: r.affectedRows };
  });
}
// The two sync settings (GoHighLevel "decouple owners" sub-settings): default off.
export async function followerSettings(scope) {
  return { deal_owner_to_contact: (await confGet(reader, scope, 'fol_deal_to_contact')) === '1', contact_owner_to_deal: (await confGet(reader, scope, 'fol_contact_to_deal')) === '1' };
}
export async function saveFollowerSettings(scope, input) {
  const on = v => (Array.isArray(v) ? v[v.length - 1] : v) === '1' || v === true;
  return tx(async db => {
    await confSet(db, scope, 'fol_deal_to_contact', on(input.deal_owner_to_contact) ? '1' : '0');
    await confSet(db, scope, 'fol_contact_to_deal', on(input.contact_owner_to_deal) ? '1' : '0');
    await activity(db, scope, 'followers.settings', null, 'sync settings saved');
    return followerSettings(scope);
  });
}
// A deal's owner changed: if the setting is on, the new owner follows the deal's contact.
export async function syncDealOwner(db, scope, deal, newOwner) {
  if (!newOwner || (await confGet(db, scope, 'fol_deal_to_contact')) !== '1') return;
  const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_contact_followers WHERE contact_id=? AND workspace_id=?', [deal.contact_id, scope.workspaceId])).n);
  if (n < FOLLOWER_MAX) await db.run('INSERT IGNORE INTO crm_contact_followers (workspace_id, project_id, contact_id, user_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, deal.contact_id, newOwner]);
}
// A contact's owner changed: if the setting is on, the new owner follows that contact's open deals.
export async function syncContactOwner(db, scope, contactId, newOwner) {
  if (!newOwner || (await confGet(db, scope, 'fol_contact_to_deal')) !== '1') return;
  const deals = await db.all("SELECT id FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND contact_id=? AND status='open' AND archived_at IS NULL", [scope.workspaceId, scope.projectId, contactId]);
  for (const d of deals) {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_deal_followers WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId])).n);
    if (n < FOLLOWER_MAX) await db.run('INSERT IGNORE INTO crm_deal_followers (workspace_id, project_id, opportunity_id, user_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, d.id, newOwner]);
  }
}

// ---------- board filters and saved deal views (GHL-110, GHL-106) ----------
export const DEAL_FILTER_KEYS = ['search', 'owner', 'source', 'stale_days', 'stage_from', 'stage_to', 'field_key', 'field_op', 'field_value', 'follower'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function normalizeDealFilters(input = {}) {
  const f = typeof input === 'string' ? JSON.parse(input || '{}') : input;
  const out = {};
  if (f.search) out.search = String(f.search).trim().slice(0, 160);
  if (f.owner) { const o = String(f.owner); if (o !== 'none' && !/^\d{1,12}$/.test(o)) fail(400, 'Choose an owner'); out.owner = o; }
  if (f.source === 'lsa') out.source = 'lsa';
  if (f.stale_days) { const n = Number(f.stale_days); if (!Number.isInteger(n) || n < 1 || n > 3650) fail(400, 'Idle days must be a whole number'); out.stale_days = n; }
  for (const k of ['stage_from', 'stage_to']) if (f[k]) { if (!DAY.test(String(f[k])) || Number.isNaN(Date.parse(`${f[k]}T00:00:00Z`))) fail(400, 'Dates use YYYY-MM-DD'); out[k] = String(f[k]); }
  if (out.stage_from && out.stage_to && out.stage_from > out.stage_to) fail(400, 'The stage-change start date is after the end date');
  if (f.field_key) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(String(f.field_key))) fail(400, 'Unknown field');
    const op = ['eq', 'contains', 'empty', 'not_empty'].includes(f.field_op) ? f.field_op : 'eq';
    out.field_key = String(f.field_key); out.field_op = op; out.field_value = String(f.field_value ?? '').slice(0, 500);
  }
  if (f.follower) { const v = String(f.follower); if (v !== 'me' && !/^\d{1,12}$/.test(v)) fail(400, 'Choose a follower'); out.follower = v; }
  return out;
}
// SQL for those filters against the board's query (alias o = crm_opportunities). Every value is a bound parameter.
export function dealFilterSql(scope, f) {
  let where = ''; const args = [];
  const tz = 'UTC';
  void tz;
  if (f.stage_from) { where += ' AND COALESCE(o.stage_changed_at, o.created_at) >= ?'; args.push(new Date(`${f.stage_from}T00:00:00Z`)); }
  if (f.stage_to) { where += ' AND COALESCE(o.stage_changed_at, o.created_at) < ?'; args.push(new Date(Date.parse(`${f.stage_to}T00:00:00Z`) + 86400000)); }
  if (f.field_key) {
    const base = "SELECT 1 FROM crm_custom_field_values v JOIN crm_custom_fields cf ON cf.id=v.field_id AND cf.workspace_id=v.workspace_id WHERE v.record_id=o.id AND v.workspace_id=o.workspace_id AND cf.object_type='opportunity' AND cf.field_key=?";
    if (f.field_op === 'empty') { where += ` AND NOT EXISTS (${base} AND v.value_text<>'')`; args.push(f.field_key); }
    else if (f.field_op === 'not_empty') { where += ` AND EXISTS (${base} AND v.value_text<>'')`; args.push(f.field_key); }
    else if (f.field_op === 'contains') { where += ` AND EXISTS (${base} AND v.value_text LIKE ?)`; args.push(f.field_key, `%${String(f.field_value).replace(/[\\%_]/g, '\\$&')}%`); }
    else { where += ` AND EXISTS (${base} AND v.value_text=?)`; args.push(f.field_key, f.field_value); }
  }
  if (f.follower) { where += ' AND EXISTS (SELECT 1 FROM crm_deal_followers df WHERE df.opportunity_id=o.id AND df.workspace_id=o.workspace_id AND df.user_id=?)'; args.push(f.follower === 'me' ? (scope.userId ?? 0) : Number(f.follower)); }
  return { where, args };
}
export async function listDealLists(scope) {
  return q('SELECT id, name, pipeline_id, layout, filters FROM crm_deal_lists WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId])
    .then(rows => rows.map(r => ({ ...r, filters: typeof r.filters === 'string' ? JSON.parse(r.filters) : r.filters })));
}
export async function readDealList(scope, id) {
  const r = await one('SELECT id, name, pipeline_id, layout, filters FROM crm_deal_lists WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Deal list'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Deal list not found');
  return { ...r, filters: typeof r.filters === 'string' ? JSON.parse(r.filters) : r.filters };
}
export async function saveDealList(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const filters = normalizeDealFilters(input.filters ?? input);
  const layout = input.layout === 'list' ? 'list' : 'board';
  return tx(async db => {
    let pipe = null;
    if (input.pipeline_id) {
      pipe = await db.get('SELECT id FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.pipeline_id, 'Pipeline'), scope.workspaceId, scope.projectId]);
      if (!pipe) fail(404, 'Pipeline not found');
    }
    const have = await db.get('SELECT id FROM crm_deal_lists WHERE project_id=? AND name=?', [scope.projectId, name]);
    if (have) { await db.run('UPDATE crm_deal_lists SET pipeline_id=?, layout=?, filters=? WHERE id=? AND workspace_id=?', [pipe?.id ?? null, layout, JSON.stringify(filters), have.id, scope.workspaceId]); return { id: have.id }; }
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_deal_lists WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 50) fail(409, 'Use up to 50 saved deal views per project');
    const r = await db.run('INSERT INTO crm_deal_lists (workspace_id, project_id, name, pipeline_id, layout, filters, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, pipe?.id ?? null, layout, JSON.stringify(filters), scope.userId ?? null]);
    await activity(db, scope, 'deal_list.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}
export async function deleteDealList(scope, input) {
  return tx(async db => {
    const r = await db.get('SELECT id, name FROM crm_deal_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'Deal list'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Deal list not found');
    await db.run('DELETE FROM crm_deal_lists WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
    await activity(db, scope, 'deal_list.deleted', r.id, r.name);
    return { deleted: true };
  });
}

// ---------- list columns (GHL-105) and card colors (GHL-112) ----------
export const DEAL_COLUMNS = [['contact', 'Contact'], ['property', 'Property'], ['stage', 'Stage'], ['status', 'Status'], ['owner', 'Owner'], ['value', 'Value'], ['activity', 'Last activity'], ['updated', 'Updated'], ['close', 'Close date'], ['stage_changed', 'Stage changed'], ['created', 'Created'], ['followers', 'Followers'], ['tags', 'Tags']];
export const DEFAULT_DEAL_COLUMNS = ['contact', 'property', 'stage', 'status', 'owner', 'value', 'activity', 'updated'];
// W1.3 D-A1-072: the project's opportunity custom fields can be list columns too (cf:<key>).
async function dealColumnKeys(scope) {
  const cf = (await q("SELECT field_key FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='opportunity' AND archived_at IS NULL", [scope.workspaceId, scope.projectId])).map(f => `cf:${f.field_key}`);
  return new Set([...DEAL_COLUMNS.map(c => c[0]), ...cf]);
}
export async function dealColumns(scope) {
  const raw = await confGet(reader, scope, 'deal_cols', scope.userId ?? 0);
  let list = null;
  try { list = raw ? JSON.parse(raw) : null; } catch { list = null; }
  const ok = await dealColumnKeys(scope);
  return Array.isArray(list) && list.length ? list.filter(c => ok.has(c)) : DEFAULT_DEAL_COLUMNS;
}
export async function saveDealColumns(scope, input) {
  const ok = await dealColumnKeys(scope);
  const cols = arr(input.columns ?? input['columns[]']).map(String).filter(c => ok.has(c));
  if (arr(input.columns ?? input['columns[]']).some(c => !ok.has(String(c)))) fail(400, 'Unknown column');
  return tx(async db => {
    if (input.reset === '1' || !cols.length) await confSet(db, scope, 'deal_cols', null, scope.userId ?? 0);
    else await confSet(db, scope, 'deal_cols', JSON.stringify([...new Set(cols)]), scope.userId ?? 0);
    return { columns: cols };
  });
}
export const CARD_RULE_MAX = 20;
const HEX = /^#[0-9a-f]{6}$/;
export async function cardRules(scope) {
  try { return JSON.parse((await confGet(reader, scope, 'card_rules')) || '[]'); } catch { return []; }
}
// The form posts tag_<n> and color_<n>; the API may post rules=[{tag,color}]. A color is a #rrggbb value.
export async function saveCardRules(scope, input) {
  let rules = Array.isArray(input.rules) ? input.rules : [];
  if (!rules.length) for (let i = 1; i <= CARD_RULE_MAX; i++) if (input[`tag_${i}`]) rules.push({ tag: input[`tag_${i}`], color: input[`color_${i}`] });
  if (rules.length > CARD_RULE_MAX) fail(400, `Use up to ${CARD_RULE_MAX} rules`);
  const clean = rules.map(r => {
    const tag = String(r.tag || '').trim().toLowerCase(); const color = String(r.color || '').trim().toLowerCase();
    if (!tag || tag.length > 50) fail(400, 'Tags are 1-50 characters');
    if (!HEX.test(color)) fail(400, 'Card colors are #rrggbb');
    return { tag, color };
  });
  return tx(async db => { await confSet(db, scope, 'card_rules', clean.length ? JSON.stringify(clean) : null); await activity(db, scope, 'deal.card_rules', null, `${clean.length} rule(s)`); return { rules: clean }; });
}
// First rule whose tag the deal's contact has gives the card its tint.
export const cardColor = (rules, tags) => { const have = new Set((tags || []).map(t => String(t.tag ?? t))); const hit = rules.find(r => have.has(r.tag)); return hit ? hit.color : null; };

// ---------- bulk edit and delete (D-A1-013, D-A1-065) ----------
const DEAL_OPS = ['move', 'status', 'archive', 'unarchive', 'owner', 'pipeline', 'field', 'delete'];
async function visibleDeals(db, scope, ids, { archived = null } = {}) {
  const vis = await dealVisibilitySql(scope, 'o');
  const deals = await db.all(`SELECT o.*, s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.id IN (${ph(ids)})${vis.sql} FOR UPDATE`, [scope.workspaceId, scope.projectId, ...ids, ...vis.args]);
  if (deals.length !== ids.length) fail(404, 'Some selected deals were not found');
  void archived;
  return deals;
}
export async function bulkDeals(scope, input) {
  const op = DEAL_OPS.includes(input.op) ? input.op : fail(400, 'Choose a bulk action');
  const ids = idList(input.ids ?? input['ids[]'], 500);
  if (op === 'delete') confirmDelete(input);
  try {
    if (['move', 'status', 'archive'].includes(op)) {
      const out = await depth.bulkDeals(scope, { ...input, ids });
      await logRun({ run: q }, scope, { kind: 'deal', op, matched: out.matched, changed: out.changed });
      return out;
    }
    const out = await tx(async db => {
      const deals = await visibleDeals(db, scope, ids);
      let changed = 0; let detail = ''; let results = null;
      if (op === 'unarchive') {
        for (const d of deals) changed += (await db.run('UPDATE crm_opportunities SET archived_at=NULL, updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND archived_at IS NOT NULL', [d.id, scope.workspaceId])).affectedRows;
      } else if (op === 'owner') {
        const none = input.owner === '' || input.owner == null || String(input.owner).toLowerCase() === 'none';
        const owner = none ? null : idOf(input.owner, 'Owner');
        if (owner && !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [owner, scope.workspaceId])) fail(400, 'The owner must be a member of this workspace');
        for (const d of deals) {
          changed += (await db.run('UPDATE crm_opportunities SET assignee_id=?, updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [owner, d.id, scope.workspaceId])).affectedRows;
          if (owner !== d.assignee_id) await syncDealOwner(db, scope, d, owner);
        }
        detail = owner ? `owner ${owner}` : 'unassigned';
      } else if (op === 'pipeline') {
        // Cross-pipeline move (fix 2026-12-20): the form now names the target pipeline explicitly. Everything is
        // validated BEFORE any deal is written — the stage must belong to the named target, and the mover needs
        // EDIT on the target and on every source pipeline — so a refused move changes nothing (no half-apply),
        // and a run that passes returns one result row per deal.
        const st = await db.get('SELECT s.* FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [idOf(input.stage_id, 'Stage'), scope.workspaceId, scope.projectId]);
        if (!st) fail(404, 'Stage not found');
        let targetId = Number(st.pipeline_id);
        if (input.target_pipeline_id != null && String(input.target_pipeline_id) !== '') {
          const tp = await db.get('SELECT id FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.target_pipeline_id, 'Target pipeline'), scope.workspaceId, scope.projectId]);
          if (!tp) fail(404, 'Target pipeline not found');
          targetId = Number(tp.id);
          if (Number(st.pipeline_id) !== targetId) fail(400, 'That stage is not in the target pipeline');
        }
        await requireLevel(db, scope, targetId, 'edit');
        for (const pid of new Set(deals.map(d => Number(d.pipeline_id)))) await requireLevel(db, scope, pid, 'edit');
        results = [];
        for (const d of deals) {
          const row = { id: d.id, from_pipeline_id: Number(d.pipeline_id), from_stage_id: Number(d.stage_id), to_pipeline_id: targetId, to_stage_id: Number(st.id), moved: false };
          if (Number(d.stage_id) !== Number(st.id)) {
            changed += (await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), stage_changed_at=CURRENT_TIMESTAMP(3), stage_id=? WHERE id=? AND workspace_id=?', [st.id, d.id, scope.workspaceId])).affectedRows;
            await recordStageMove(db, scope, { dealId: d.id, from: d.stage_id, to: st.id, source: 'bulk' }); // GHL-375, a no-op with the flag off
            await stageStatusIn(db, scope, d.id, st); // ruling 32, as a single move: the stage kind sets the status
            await afterDealMove(db, scope, await db.get('SELECT * FROM crm_opportunities WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]), st);
            row.moved = true;
          }
          results.push(row);
        }
        detail = `to pipeline ${targetId} stage ${st.id}`;
      } else if (op === 'field') {
        const key = String(input.field_key || '');
        if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) fail(400, 'Choose a field');
        for (const d of deals) { await depth.saveFieldValues(scope, { object_type: 'opportunity', record_id: d.id, values: { [key]: String(input.field_value ?? '') } }); changed++; }
        detail = `field ${key}`;
      } else if (op === 'delete') {
        for (const d of deals) { await trashDeal(db, scope, d); changed++; }
      }
      await logRun(db, scope, { kind: 'deal', op, detail, matched: deals.length, changed });
      await activity(db, scope, `bulk.deals.${op}`, null, `${changed} of ${deals.length} deal(s)`);
      return { op, matched: deals.length, changed, ...(results ? { results } : {}) };
    });
    return out;
  } catch (e) { await logFailure(scope, 'deal', op, e, ids.length); throw e; }
}

// ---------- trash: deals and whole pipelines ----------
async function dealBlockers(db, scope, d) {
  const job = await db.get('SELECT job_code FROM field_jobs WHERE opportunity_id=? AND workspace_id=? LIMIT 1', [d.id, scope.workspaceId]);
  if (job) return `it became job ${job.job_code}`;
  const doc = await db.get("SELECT kind, number FROM crm_documents WHERE opportunity_id=? AND workspace_id=? AND (kind<>'estimate' OR paid_cents<>0 OR status IN ('accepted','invoiced')) LIMIT 1", [d.id, scope.workspaceId]);
  if (doc) return `it has ${doc.kind} ${doc.number || '(draft)'} on it`;
  return '';
}
const RELINK = [['crm_submissions', 'sub'], ['crm_documents', 'doc'], ['crm_tasks', 'task'], ['crm_notes', 'note'], ['crm_lsa_leads', 'lsa']];
async function snapshotDeal(db, scope, d) {
  const why = await dealBlockers(db, scope, d);
  if (why) fail(409, `${quoted(d.title)} stays on file because ${why}. Archive it instead.`);
  const values = await db.all("SELECT v.* FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='opportunity'", [d.id, scope.workspaceId]);
  const followers = await db.all('SELECT user_id FROM crm_deal_followers WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
  const links = {};
  for (const [table, k] of RELINK) links[k] = (await db.all(`SELECT id FROM ${table} WHERE opportunity_id=? AND workspace_id=?`, [d.id, scope.workspaceId])).map(r => r.id);
  return { row: d, values, followers: followers.map(f => f.user_id), links };
}
async function removeDeal(db, scope, d, snap) {
  for (const [table, k] of RELINK) if (snap.links[k].length) await db.run(`UPDATE ${table} SET opportunity_id=NULL WHERE workspace_id=? AND id IN (${ph(snap.links[k])})`, [scope.workspaceId, ...snap.links[k]]);
  await db.run("DELETE v FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='opportunity'", [d.id, scope.workspaceId]);
  await db.run('DELETE FROM crm_deal_followers WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
  await db.run('DELETE FROM crm_opportunities WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
}
async function trashDeal(db, scope, d) {
  const snap = await snapshotDeal(db, scope, d);
  await trashPut(db, scope, 'deal', d.id, d.title, snap);
  await removeDeal(db, scope, d, snap);
  await deletedActivity(db, scope, 'opportunity.deleted', d.id, `opportunity ${quoted(d.title)} (bulk)`);
}
async function restoreDealRows(db, scope, snap) {
  const d = snap.row;
  if (d.workspace_id !== scope.workspaceId || d.project_id !== scope.projectId) fail(409, 'This deleted item cannot be restored');
  if (await db.get('SELECT id FROM crm_opportunities WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId])) fail(409, 'That deal already exists');
  if (!await db.get('SELECT id FROM crm_stages WHERE id=? AND workspace_id=?', [d.stage_id, scope.workspaceId])) fail(409, 'The stage of this deal was removed; restore its pipeline first');
  if (!await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND deleted_at IS NULL', [d.contact_id, scope.workspaceId])) fail(409, 'The contact of this deal was deleted; restore the contact first');
  const { pipeline_id: _p, ...row } = d;
  await insertRow(db, 'crm_opportunities', row);
  for (const v of snap.values) if (await db.get('SELECT id FROM crm_custom_fields WHERE id=? AND workspace_id=?', [v.field_id, scope.workspaceId])) await db.run('INSERT IGNORE INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [v.field_id, v.record_id, v.workspace_id, v.project_id, v.value_text]);
  for (const u of snap.followers) if (await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [u, scope.workspaceId])) await db.run('INSERT IGNORE INTO crm_deal_followers (workspace_id, project_id, opportunity_id, user_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, d.id, u]);
  for (const [table, k] of RELINK) if (snap.links[k].length) await db.run(`UPDATE ${table} SET opportunity_id=? WHERE workspace_id=? AND opportunity_id IS NULL AND id IN (${ph(snap.links[k])})`, [d.id, scope.workspaceId, ...snap.links[k]]);
}
export async function deletePipeline(scope, input) {
  confirmDelete(input);
  try {
    return await tx(async db => {
      const p = await db.get('SELECT * FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.pipeline_id, 'Pipeline'), scope.workspaceId, scope.projectId]);
      if (!p) fail(404, 'Pipeline not found');
      if (Number(p.is_default)) fail(409, 'The main pipeline cannot be deleted');
      const stages = await db.all('SELECT * FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [scope.workspaceId, p.id]);
      if (stages.length) {
        if (await db.get(`SELECT 1 AS x FROM crm_forms WHERE workspace_id=? AND stage_id IN (${ph(stages.map(s => s.id))}) LIMIT 1`, [scope.workspaceId, ...stages.map(s => s.id)])) fail(409, 'A form sends leads to this pipeline; point the form elsewhere first');
      }
      const deals = stages.length ? await db.all(`SELECT o.*, s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND s.pipeline_id=? FOR UPDATE`, [scope.workspaceId, scope.projectId, p.id]) : [];
      const snaps = [];
      for (const d of deals) snaps.push(await snapshotDeal(db, scope, d));
      await trashPut(db, scope, 'pipeline', p.id, p.name, { row: p, stages, deals: snaps });
      for (let i = 0; i < deals.length; i++) await removeDeal(db, scope, deals[i], snaps[i]);
      if (stages.length) await db.run('DELETE FROM crm_stages WHERE workspace_id=? AND pipeline_id=?', [scope.workspaceId, p.id]);
      await db.run('DELETE FROM crm_pipelines WHERE id=? AND workspace_id=?', [p.id, scope.workspaceId]);
      await deletedActivity(db, scope, 'pipeline.deleted', p.id, `pipeline ${quoted(p.name)} with ${deals.length} deal(s)`);
      await logRun(db, scope, { kind: 'pipeline', op: 'delete', detail: p.name, matched: deals.length + 1, changed: deals.length + 1 });
      return { deleted: true, id: p.id, deals: deals.length };
    });
  } catch (e) { await logFailure(scope, 'pipeline', 'delete', e); throw e; }
}
export const TRASH_HANDLERS = {
  async deal(db, scope, snap) { await restoreDealRows(db, scope, snap); },
  async pipeline(db, scope, p) {
    const r = p.row;
    if (r.workspace_id !== scope.workspaceId || r.project_id !== scope.projectId) fail(409, 'This deleted item cannot be restored');
    if (await db.get('SELECT id FROM crm_pipelines WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId])) fail(409, 'That pipeline already exists');
    await insertRow(db, 'crm_pipelines', r);
    for (const s of p.stages) await insertRow(db, 'crm_stages', s);
    for (const snap of p.deals) await restoreDealRows(db, scope, snap);
  },
};
export async function restoreDeleted(scope, input) { return tx(db => restoreEntry(db, scope, input.trash_id, TRASH_HANDLERS)); }

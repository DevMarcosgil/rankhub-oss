// src/crm/deal-smart-tags.js — Deal Smart Tags (migration 594): owner-configured rules that tag a deal's
// contact when the deal matches. Deals carry their tags on their contact (crm_contact_tags, the store.setTags
// pattern), so a matched tag is added there — additively: only the missing tags are inserted, never a
// replace, and each addition raises the same contact_tag event setTags raises. Rules are configured by the
// owner in data; a rule whose threshold_cents (or match_value, for the text fields) is NULL is inert — this
// module invents no default money values. Applied from deal-record.saveDeal after the save settles.
import { q } from '../db.js';
import * as crm from './store.js';
import { emitEvent } from './events.js';

const { tx, activity } = crm;

// Pure: which tag names does this deal earn under these rules? deal carries amount_cents, probability,
// pipeline_id, stage_kind and external_source (see applySmartTagsForDeal's read).
export function evaluateDealSmartTagRules(deal, rules) {
  const matchedTags = [];
  for (const rule of rules || []) {
    if (!rule.active) continue;
    if (rule.pipeline_id && Number(rule.pipeline_id) !== Number(deal.pipeline_id)) continue;
    let hit = false;
    if (rule.match_field === 'amount_cents') {
      if (rule.threshold_cents == null || deal.amount_cents == null) continue; // NULL threshold: inert until configured
      const amt = Number(deal.amount_cents);
      const thr = Number(rule.threshold_cents);
      hit = rule.operator === 'gte' ? amt >= thr : rule.operator === 'lte' ? amt <= thr : amt === thr;
    } else if (rule.match_field === 'probability') {
      if (rule.match_value == null || rule.match_value === '' || deal.probability == null) continue;
      const p = Number(deal.probability);
      const v = Number(rule.match_value);
      if (!Number.isFinite(v)) continue;
      hit = rule.operator === 'gte' ? p >= v : rule.operator === 'lte' ? p <= v : p === v;
    } else if (rule.match_field === 'source') {
      // Deals have no contact_source / source column: the provenance column is external_source
      // (migration 052, set by the HighLevel import). A blank match_value never matches.
      if (!rule.match_value) continue;
      hit = String(deal.external_source || '').toLowerCase() === String(rule.match_value).toLowerCase();
    } else if (rule.match_field === 'stage_kind') {
      if (!rule.match_value) continue;
      hit = String(deal.stage_kind || '').toLowerCase() === String(rule.match_value).toLowerCase();
    }
    if (hit && rule.tag_name) matchedTags.push(rule.tag_name);
  }
  return [...new Set(matchedTags)];
}

export async function listSmartTagRules(db, scope) {
  return db.all('SELECT * FROM crm_deal_smart_tag_rules WHERE workspace_id=? AND project_id=? ORDER BY id', [scope.workspaceId, scope.projectId]);
}

// Add the tags this deal earns to its contact. db is a transaction handle. Returns the tags actually added.
// Tag names follow the contact-tag rules (store.setTags): trimmed, lowercased, at most 50 characters — a
// longer rule tag simply never lands.
export async function applySmartTags(db, scope, deal) {
  if (!deal || deal.contact_id == null) return [];
  const matched = evaluateDealSmartTagRules(deal, await listSmartTagRules(db, scope));
  const added = [];
  for (const raw of matched) {
    const tag = String(raw).trim().toLowerCase();
    if (!tag || tag.length > 50) continue;
    const existing = await db.get('SELECT tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=? AND tag=?', [deal.contact_id, scope.workspaceId, tag]);
    if (existing) continue;
    await db.run('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, deal.contact_id, tag]);
    await emitEvent(db, scope, 'contact_tag', Number(deal.contact_id), { tag, change: 'added' });
    added.push(tag);
  }
  if (added.length) await activity(db, scope, 'contact.tagged', Number(deal.contact_id), added.join(', '));
  return added;
}

// The seam deal-record.saveDeal calls: read the deal as the evaluator sees it (its stage supplies kind and
// pipeline), then apply in one transaction. Visibility was already enforced by saveDeal's own read.
export async function applySmartTagsForDeal(scope, dealId) {
  const rows = await q(`SELECT o.*, s.kind AS stage_kind, s.pipeline_id
    FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    WHERE o.id=? AND o.workspace_id=? AND o.project_id=?`, [dealId, scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  return tx((db) => applySmartTags(db, scope, rows[0]));
}

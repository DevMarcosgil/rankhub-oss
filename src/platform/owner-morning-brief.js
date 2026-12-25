// src/platform/owner-morning-brief.js — Law 6: Data + Action, Never Another Data Hub
// Aggregates top urgent owner moves across Books, Field, PM, Facility, and AI-SEO
// into one 390px Today brief where every item carries a one-tap draft action (zero auto-send).

import { q } from '../db.js';
import { fail } from '../crm/store.js';

export function buildOwnerMorningBrief({
  overdueInvoicesCount = 0,
  overdueArCents = 0,
  stalledJobsCount = 0,
  expiringVendorDocsCount = 0,
  expiringLeases30dCount = 0,
  unpricedFacilityCardsCount = 0,
  seoDriftRegressionsCount = 0,
  now = new Date(),
} = {}) {
  const moves = [];

  if (Number(overdueInvoicesCount) > 0) {
    moves.push({
      priority: 1,
      area: 'Books / A/R',
      title: `${Number(overdueInvoicesCount)} overdue invoice(s) ($${(Number(overdueArCents || 0) / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })})`,
      draft_action_label: 'Open payment reminder drafts',
      route: '/field/reports?preset=ar_aging',
      auto_send: false,
    });
  }
  if (Number(stalledJobsCount) > 0) {
    moves.push({
      priority: 2,
      area: 'Field',
      title: `${Number(stalledJobsCount)} job(s) stalled over 14 days`,
      draft_action_label: 'Review stalled jobs',
      route: '/field/reports?preset=days_in_status',
      auto_send: false,
    });
  }
  if (Number(expiringVendorDocsCount) > 0) {
    moves.push({
      priority: 3,
      area: 'Books / Compliance',
      title: `${Number(expiringVendorDocsCount)} vendor COI/W-9 record(s) missing or expiring`,
      draft_action_label: 'Draft COI/W-9 request',
      route: '/books/diligence',
      auto_send: false,
    });
  }
  if (Number(expiringLeases30dCount) > 0) {
    moves.push({
      priority: 4,
      area: 'PM / Leases',
      title: `${Number(expiringLeases30dCount)} lease(s) expiring within 30 days`,
      draft_action_label: 'Review renewal drafts',
      route: '/pm',
      auto_send: false,
    });
  }
  if (Number(unpricedFacilityCardsCount) > 0) {
    moves.push({
      priority: 5,
      area: 'Facility',
      title: `${Number(unpricedFacilityCardsCount)} facility card(s) awaiting bid/walkthrough`,
      draft_action_label: 'Open Needs Bid queue',
      route: '/field/jobs',
      auto_send: false,
    });
  }
  if (Number(seoDriftRegressionsCount) > 0) {
    moves.push({
      priority: 6,
      area: 'AI-SEO',
      title: `${Number(seoDriftRegressionsCount)} site deploy drift regression(s) detected`,
      draft_action_label: 'Inspect SEO drift diff',
      route: '/seo/citable-pages',
      auto_send: false,
    });
  }

  moves.sort((a, b) => a.priority - b.priority);

  return {
    brief_date: now.toISOString().slice(0, 10),
    priority_count: moves.length,
    all_clear: moves.length === 0,
    top_moves: moves.slice(0, 5),
    all_moves: moves,
    ship_dark_enforced: true,
  };
}

export async function saveOwnerMorningBrief(scope, brief) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  await q(
    `INSERT INTO owner_morning_briefs (workspace_id, project_id, brief_date, priority_count, brief_json, created_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE priority_count=VALUES(priority_count), brief_json=VALUES(brief_json)`,
    [workspaceId, projectId, brief.brief_date, brief.priority_count, JSON.stringify(brief), userId],
  );
  return brief;
}

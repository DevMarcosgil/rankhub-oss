// SEO > Citations: the citation work queue for the AEO dominance workflow — every citation
// target for one business (project) with its state, its type, and the exact listing copy
// packet used, in one place. It runs on the Directory Tracker's table (migration 528, extended
// by 814; src/directories/store.js): the 17 seeded link-gap targets and every catalog
// directory tracked from the Directory Tracker are the same rows this page works — a target is
// never tracked in two places. What this page adds over the catalog browser: custom targets
// the closed catalog cannot hold (the niche indexes a workflow finds), the workflow's status
// vocabulary (Prepared / Rejected), the copy packet per target, the submitted date, and the
// packet export.
//
// Tracking only: this page never submits, claims or edits a listing anywhere. The target link
// takes a human to the target; the packet is what they paste; this page records where it stands.
import { registerTool } from './registry.js';
import {
  DIRECTORY_CATALOG, TRACKER_STATUSES, TRACKER_STATUS_LABELS,
  CITATION_TYPES, CITATION_TYPE_LABELS, mergeCatalog, searchCatalog, trackerCounts, citationPacketText,
} from '../seo/directories.js';
import * as store from '../directories/store.js';

function needProject() {
  return { state: 'empty', message: 'Create a project first. Citations works on one business per project.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

registerTool('seo/citations', async ({ req, workspace, project }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const isPost = req?.method === 'POST';
  let notice = null;

  const seeded = await store.ensureSeeded(workspace.id, project.id).catch(() => 0);
  if (seeded) notice = `Seeded the tracker with the ${seeded} verified link-gap targets (directories that list competitors but not this business yet).`;

  // Writes (POST only, $0): add a custom target, or update one tracked target.
  if (isPost && query.action === 'add') {
    try {
      const row = await store.addCustomTarget(workspace.id, project.id, {
        name: String(query.name || ''), url: String(query.url || ''), type: String(query.type || 'directory'), notes: String(query.notes || ''),
      });
      notice = `${row.display_name || row.domain} added as a citation target.`;
    } catch (e) { notice = e.message; }
  } else if (isPost && query.action === 'update') {
    const patch = {};
    if (query.status !== undefined) patch.status = String(query.status || '');
    if (query.listing_url !== undefined) patch.listingUrl = String(query.listing_url || '');
    if (query.blocked_reason !== undefined) patch.blockedReason = String(query.blocked_reason || '');
    if (query.notes !== undefined) patch.notes = String(query.notes || '');
    if (query.target_type !== undefined) patch.targetType = String(query.target_type || '');
    if (query.copy_packet !== undefined) patch.copyPacket = String(query.copy_packet || '');
    if (query.submitted_at !== undefined) patch.submittedAt = String(query.submitted_at || '');
    try {
      const row = await store.updateEntry(workspace.id, project.id, String(query.domain || ''), patch);
      notice = `${row.domain}: ${TRACKER_STATUS_LABELS[row.status] || row.status}.`;
    } catch (e) { notice = e.message; }
  }

  const rows = await store.listTracker(workspace.id, project.id).catch(() => []);
  const merged = mergeCatalog(DIRECTORY_CATALOG, rows);
  const counts = trackerCounts(merged);
  const targets = merged.filter((e) => e.tracked);

  const filters = {
    q: String(query.q || ''),
    status: TRACKER_STATUSES.includes(query.status) ? query.status : '',
    type: CITATION_TYPES.includes(query.type) ? query.type : '',
  };
  let visible = searchCatalog(targets, { q: filters.q, status: filters.status });
  if (filters.type) visible = visible.filter((e) => e.targetType === filters.type);

  // Packet export: one target (?export=<domain>) or every tracked target (?export=all),
  // rendered as plain text the view shows in a copyable block.
  let exportText = null; let exportTitle = null;
  if (query.export === 'all') {
    exportTitle = `All packets (${targets.length} targets)`;
    exportText = targets.map((e) => citationPacketText(e)).join('\n\n');
  } else if (query.export) {
    const e = targets.find((t) => t.domain === String(query.export));
    if (e) { exportTitle = `Packet — ${e.name}`; exportText = citationPacketText(e); }
  }

  return {
    state: 'ok',
    message: notice || undefined,
    kpis: [
      { label: 'Live', value: `${counts.live} of ${counts.tracked}`, sub: 'targets live, of every target tracked' },
      { label: 'Submitted', value: counts.submitted, sub: 'sent, waiting on the target' },
      { label: 'Prepared', value: counts.prepared, sub: 'packet ready, gate still open' },
      { label: 'Filled', value: counts.filled, sub: 'form filled at the target, not yet submitted' },
      { label: 'Blocked', value: counts.blocked, sub: 'with the reason on the row' },
      { label: 'Rejected', value: counts.rejected, sub: 'declined by the target — rework from Prepared' },
    ],
    view: 'seo-citations',
    extra: { targets: visible, totalTargets: targets.length, filters, statuses: TRACKER_STATUSES, statusLabels: TRACKER_STATUS_LABELS, types: CITATION_TYPES, typeLabels: CITATION_TYPE_LABELS, counts, exportText, exportTitle, fmtDate },
    source: { name: 'directory_tracker (own data, migrations 528 + 814)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: 'One row per citation target per project in directory_tracker — the same rows the Directory Tracker seeds (the 17 verified link-gap targets) and tracks, extended by migration 814 with the target type, the listing copy packet and the submitted date. Custom targets (added here, or by a workflow through the store) carry their own name and URL because the closed directory catalog cannot hold the niche indexes the AEO workflow finds. Status moves: forward along Not started -> Prepared/Filled -> Submitted -> Live (steps may be skipped), one step back to correct a mistake, Blocked from anywhere with a reason, Rejected when the target declines (rework starts from Prepared). Entering Submitted stamps the date unless one is given. Live requires the listing URL, on the target\'s own domain. This page never submits anything to a target.',
  };
});

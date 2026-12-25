// SEO > Directory Tracker: the directory catalog (search + filters) and the per-project listing
// work queue. The catalog is code (src/seo/directories.js — the 78-source citation catalog
// enriched, plus the 14 verified link-gap directories the citation catalog does not carry); the
// per-project state is migration 528 (src/directories/store.js). A project's tracker is seeded
// once with the 17 verified link-gap targets at Not started.
//
// Tracking only: this page never submits, claims or edits a listing anywhere. The Claim / sign up
// link takes a human to the directory; the tracker records where the work stands.
import { registerTool } from './registry.js';
import { DIRECTORY_CATALOG, DIRECTORY_CATEGORIES, TRACKER_STATUSES, TRACKER_STATUS_LABELS, mergeCatalog, searchCatalog, trackerCounts } from '../seo/directories.js';
import * as store from '../directories/store.js';

function needProject() {
  return { state: 'empty', message: 'Create a project first. The Directory Tracker works on one business per project.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

registerTool('seo/directory-tracker', async ({ req, workspace, project }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const isPost = req?.method === 'POST';
  let notice = null;

  const seeded = await store.ensureSeeded(workspace.id, project.id).catch(() => 0);
  if (seeded) notice = `Seeded the tracker with the ${seeded} verified link-gap targets (directories that list competitors but not this business yet).`;

  // Writes (POST only, $0): add a catalog directory to the tracker, or update one tracked row.
  if (isPost && query.action === 'track') {
    try {
      const row = await store.trackDomain(workspace.id, project.id, String(query.domain || ''));
      notice = `${row.domain} added to the tracker.`;
    } catch (e) { notice = e.message; }
  } else if (isPost && query.action === 'update') {
    const patch = {};
    if (query.status !== undefined) patch.status = String(query.status || '');
    if (query.listing_url !== undefined) patch.listingUrl = String(query.listing_url || '');
    if (query.blocked_reason !== undefined) patch.blockedReason = String(query.blocked_reason || '');
    if (query.notes !== undefined) patch.notes = String(query.notes || '');
    try {
      const row = await store.updateEntry(workspace.id, project.id, String(query.domain || ''), patch);
      notice = `${row.domain}: ${TRACKER_STATUS_LABELS[row.status] || row.status}.`;
    } catch (e) { notice = e.message; }
  }

  const rows = await store.listTracker(workspace.id, project.id).catch(() => []);
  const merged = mergeCatalog(DIRECTORY_CATALOG, rows);
  const counts = trackerCounts(merged);

  const filters = {
    q: String(query.q || ''),
    category: DIRECTORY_CATEGORIES.includes(query.category) ? query.category : '',
    cost: ['free', 'freemium', 'paid'].includes(query.cost) ? query.cost : '',
    status: TRACKER_STATUSES.includes(query.status) ? query.status : '',
    targetsOnly: query.targets === '1',
  };
  const catalogRows = searchCatalog(merged, filters);
  const trackedRows = merged.filter((e) => e.tracked);

  return {
    state: 'ok',
    message: notice || undefined,
    kpis: [
      { label: 'Live', value: counts.live, sub: 'listings up, URL saved' },
      { label: 'Submitted', value: counts.submitted, sub: 'claimed / sent, waiting on the directory' },
      { label: 'Filled', value: counts.filled, sub: 'form filled, not yet submitted' },
      { label: 'Pending', value: counts.pending, sub: 'tracked, not started' },
      { label: 'Blocked', value: counts.blocked, sub: 'with the reason on the row' },
      { label: 'Tracked', value: counts.tracked, sub: `of ${DIRECTORY_CATALOG.length} catalog directories` },
    ],
    tables: [{
      title: `Catalog (${catalogRows.length} of ${DIRECTORY_CATALOG.length})`,
      columns: [
        { key: 'name', label: 'Directory' },
        { key: 'category', label: 'Category' },
        { key: 'tier', label: 'Tier', align: 'right', kind: 'int' },
        { key: 'cost', label: 'Cost' },
        { key: 'address', label: 'Street address' },
        { key: 'account', label: 'Account' },
        { key: 'target', label: 'Verified target' },
        { key: 'statusLabel', label: 'Tracker status', kind: 'chip' },
        { key: 'signup', label: 'Claim / sign up', link: 'signup' },
        { key: 'actions', label: '', kind: 'actions' },
      ],
      rows: catalogRows.map((e) => ({
        name: e.name, domain: e.domain, category: e.category, tier: e.tier,
        cost: e.cost || '—', address: e.address || '—', account: e.accountRequired == null ? '—' : e.accountRequired ? 'required' : 'not needed',
        target: e.verifiedTarget ? `yes — ${e.competitorsLinked} competitor${e.competitorsLinked === 1 ? '' : 's'} listed` : '',
        statusLabel: e.tracked ? TRACKER_STATUS_LABELS[e.status] : 'Not tracked',
        signup: e.signup,
        actions: e.tracked ? [] : [{ label: 'Add to tracker', href: `/seo/directory-tracker?project=${project.id}&action=track&domain=${encodeURIComponent(e.domain)}`, method: 'post' }],
      })),
      note: 'The catalog is the citation catalog (78 sources) plus the verified link-gap directories it did not carry (14). A dash means the source set does not document that field — it is filled in when the listing is worked, never guessed. "Verified target" = the directory lists competitors of the Acme Roofing deep run (2026-11-30) but not the business.',
    }],
    view: 'seo-directory-tracker',
    extra: { trackedRows, filters, categories: DIRECTORY_CATEGORIES, statuses: TRACKER_STATUSES, statusLabels: TRACKER_STATUS_LABELS, counts, fmtDate },
    source: { name: 'Directory catalog (code) + directory_tracker (own data)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: 'Catalog: src/seo/directories.js — CITATION_SOURCES (78) enriched with a category, merged with the 14 verified link-gap directories from the 2026-11-30 backlink-gap run (17 targets total; yellowpages.com, bbb.org and chamberofcommerce.com were already in the 78). Tracker: one row per directory per project (migration 528), seeded once per project with the 17 targets at Not started. Status moves: forward along Not started -> Filled -> Submitted -> Live (steps may be skipped), one step back to correct a mistake, Blocked from anywhere with a reason, out of Blocked to anywhere. Live requires the listing URL, on the directory\'s own domain. This page never submits anything to a directory.',
  };
});

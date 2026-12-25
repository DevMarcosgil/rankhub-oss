// Realty Books spreadsheet link and sync controls (Books PR8). This connector is separate from Roofing's Field sync.
import { registerTool } from './registry.js';
import { planGate } from './books-planning.js';
import { perform } from './books.js';
import * as team from '../field/team.js';
import * as charts from '../books/charts.js';
import { one } from '../db.js';
import { fail } from '../crm/store.js';
import { REALTY_TABS, realtyTabKeys } from '../books/realty-sheet-map.js';
import * as realtySync from '../books/realty-sheet-sync.js';

const head = (pid) => ({ title: 'Realty Books', tabs: [
  { label: 'Settings', href: `/books/settings?project=${pid}` },
  { label: 'Sheet sync', href: `/books/realty-sync?project=${pid}`, active: true },
], actions: [] });

async function isWorkspaceAdmin(scope) {
  const user = await one('SELECT role,deactivated_at FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  return !!user && !user.deactivated_at && ['owner', 'admin'].includes(user.role);
}
async function requireSyncAdmin(scope, permission, what) {
  if (!(await isWorkspaceAdmin(scope))) fail(403, `${what} needs a workspace owner or admin because the Realty workbook contains customer and financial records.`);
  await team.requirePerm(scope, permission, what);
}

registerTool('books/realty-sync', async (ctx) => {
  const g = await planGate(ctx, 'Realty Books sheet sync');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const base = `/books/realty-sync?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    'save-link': { perm: 'money.edit', run: async (b) => { await requireSyncAdmin(s, 'money.edit', 'Changing the Realty Books sheet link'); return realtySync.saveRealtySettings(s, b); }, done: 'Workbook link saved. Run a dry run before enabling sync.' },
    'dry-run': { perm: 'money.view', run: async () => { await requireSyncAdmin(s, 'money.view', 'Reading Realty Books for a dry run'); return realtySync.dryRunRealtySync(s); }, done: 'Dry run finished. Nothing was written.' },
    enable: { perm: 'money.edit', run: async () => { await requireSyncAdmin(s, 'money.edit', 'Enabling Realty Books sheet sync'); return realtySync.enableRealtySync(s); }, done: 'Realty Books sheet sync enabled.' },
    disable: { perm: 'money.edit', run: async () => { await requireSyncAdmin(s, 'money.edit', 'Disabling Realty Books sheet sync'); return realtySync.disableRealtySync(s); }, done: 'Realty Books sheet sync disabled.' },
    'sync-now': { perm: 'money.edit', run: async () => { await requireSyncAdmin(s, 'money.edit', 'Running Realty Books sheet sync'); return realtySync.syncRealtyNow(s); }, done: 'Realty Books sync finished.' },
    'save-row': { perm: 'money.edit', run: async (b) => { await requireSyncAdmin(s, 'money.edit', 'Editing Realty Books workbook data'); return realtySync.updateRealtyRow(s, String(b.tab || ''), String(b.row_key || ''), b); }, done: 'Saved. The next sheet sync will carry the change to the workbook.', to: () => `${base}&tab=${encodeURIComponent(String(ctx.req.query.tab || 'master'))}` },
  }, base);
  const status = await realtySync.realtySyncStatus(s);
  const wsAdmin = await isWorkspaceAdmin(s);
  const canAdmin = wsAdmin && !!perms.money_edit;
  const canDryRun = wsAdmin && !!perms.money_view;
  if (!wsAdmin || !perms.money_view) { delete status.spreadsheet_url; delete status.spreadsheet_id; }
  if (!perms.money_view) {
    delete status.mapping;
    status.dry_run_summary = '';
    delete status.dry_run_details;
    status.last_error = '';
    status.last_result = {};
  }
  const book = await charts.settingsRow(s);
  const selectedTab = realtyTabKeys.includes(String(ctx.req.query.tab || '')) ? String(ctx.req.query.tab) : '';
  if (selectedTab) await team.requirePerm(s, 'money.view', 'Reading Realty Books mapped rows');
  const offsetRaw = Number(ctx.req.query.offset);
  const page = selectedTab ? await realtySync.realtyTabRows(s, selectedTab, { offset: Number.isSafeInteger(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0, editKey: String(ctx.req.query.edit || '') }) : null;
  if (page && !canAdmin) page.edit = null;
  return {
    state: 'ok', view: 'books-realty-sync', head: head(s.projectId), ...outcome,
    extra: {
      pid: s.projectId, perms, status, can_admin: canAdmin, can_dry_run: canDryRun, chart: book?.chart || '',
      tabs: realtyTabKeys.map((key) => ({ key, title: status.mapping?.[key] || REALTY_TABS[key].title, direction: REALTY_TABS[key].direction })),
      dry_run: outcome.result?.tabs ? outcome.result : status.dry_run_details,
      selected_tab: selectedTab, page, can_edit_rows: canAdmin,
    },
  };
}, { cost: 'local' });

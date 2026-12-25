// Brand Kit toolset (Dec 20, 2026, D6): the MCP/API write door for the ONE
// brand kit record. Actions ride the existing tool catalog like every other
// tool page: GET reads; POST ?action=... writes.
//   get                read the draft, the approved kit and the resolved brand
//   propose-extraction import a website into a DRAFT (never applied)
//   update-draft       create/edit draft fields (incl. logo swaps on drafts)
//   approve            owner/admin role ONLY -- enforced in brand-kit.js
//                      (approveKit canApprove) and re-checked here; a caller
//                      without an owner/admin role gets the plain-language
//                      403 reason, never a silent draft-approval.
// Branding writes stay ADMIN_ONLY, mirroring field-jn109's save-branding wall.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as bk from '../brand-kit.js';

const link = (ctx, extra = {}) => `/field/brand-kit?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const source = { name: 'RankHub brand kit (own records)', cost: 0 };

registerTool('field/brand-kit', async (ctx) => {
  if (!config.brandKit) return { state: 'empty', message: 'The Brand Kit is not turned on for this server.' };
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const s = scopeOf(ctx);
  let done = {};
  if (req.method === 'POST') {
    const action = String(req.query.action || '');
    const actions = {
      'propose-extraction': (b) => bk.proposeExtraction(s, b.website_url || b.url || ''),
      'update-draft': (b) => bk.saveDraft(s, b, b.provenance || null),
      'swap-logo': (b) => bk.swapLogo(s, b),
      'approve': () => bk.approveKit(s, { canApprove: ['owner', 'admin'].includes(ctx.user.role) }),
      'add-asset': (b) => bk.addAsset(s, b),
      'delete-asset': (b) => bk.deleteAsset(s, b.asset_id),
    };
    if (!actions[action]) return { state: 'error', message: 'Unknown action' };
    if (!can(req.auth, 'admin')) {
      return { state: 'error', message: 'Only an owner or admin can change the brand kit. Your changes were not saved — ask an owner or admin to make this change.', statusCode: 403 };
    }
    try { done = { action, result: await actions[action](req.query) }; }
    catch (e) { if (e.crm) return { state: 'error', message: e.message, statusCode: e.statusCode }; throw e; }
  }
  const kits = await bk.getKits(s);
  const resolved = await bk.brandKitFor(s.workspaceId, s.projectId);
  const vm = {
    state: 'ok', view: 'brand-kit-tool',
    head: { title: 'Brand Kit', tabs: [{ label: 'Brand kit', href: link(ctx), active: true }], actions: [{ label: 'Open Brand section', href: `/settings/brand?project=${ctx.project.id}` }] },
    kpis: [
      { label: 'Approved kit', value: kits.approved ? 'v' + kits.approved.version : 'none yet' },
      { label: 'Draft', value: kits.draft ? 'v' + kits.draft.version + ' (not live)' : 'none' },
      { label: 'Resolved from', value: resolved.source },
      { label: 'Primary', value: resolved.primary || '—' },
    ],
    source,
    extra: { kits, resolved, assets: await bk.listAssets(s), canManage: can(req.auth, 'admin'), presets: bk.TRADE_PRESETS },
  };
  if (done.action) { vm.result = done.result; vm.flash = done.action === 'approve' ? 'Brand kit approved and live for this project.' : 'Draft saved. Nothing is live until an owner or admin approves it.'; }
  return vm;
}, { cost: 'local' });

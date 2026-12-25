// W10.9 D-A1-063: the page /crm/project-lists. Default screen: what is assigned to me across every list, then the lists. A list opens as a
// four-column board (To do, In progress, Waiting, Done) with one-tap moves, so a crew lead on a phone can move a card without a form.
// Registered only when CRM_PROJECT_LISTS=1 (src/tools/index.js). Rules and storage: src/crm/project-lists.js. Team only; sends nothing.
import { registerTool } from './registry.js';
import * as pl from '../crm/project-lists.js';

const link = (ctx, extra = {}) => `/crm/project-lists?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const DONE = { 'save-list': 'List saved.', 'archive-list': 'List updated.', 'save-item': 'Item saved.', 'move-item': 'Moved.', 'archive-item': 'Item updated. Removed items can be brought back from "Removed items" on the board.' };

registerTool('crm/project-lists', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Project lists belong to a project.' };
  const req = ctx.req; const q0 = req.query || {};
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role };
  const vm = { state: 'ok', view: 'crm-project-lists', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  let backList = q0.list || '';
  if (req.method === 'POST') {
    const action = String(q0.action || '');
    const actions = { 'save-list': pl.saveList, 'archive-list': pl.archiveList, 'save-item': pl.saveItem, 'move-item': pl.moveItem, 'archive-item': pl.archiveItem };
    try {
      if (!actions[action]) { vm.statusCode = 400; vm.error = vm.flash = 'Unknown action'; } else {
        vm.result = await actions[action](s, q0); vm.flash = DONE[action];
        if (action === 'save-list' && vm.result.id) backList = String(vm.result.id);
        if (action === 'archive-list') backList = '';
        vm.redirect = link(ctx, { ...(backList ? { list: backList } : {}), ...(backList && q0.mine === '1' ? { mine: '1' } : {}), saved: action });
      }
    } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.error = vm.flash = e.message; }
  }
  const archived = q0.tab === 'archived';
  const lists = await pl.listLists(s, { archived });
  let boardData = null; let notFound = false;
  if (q0.list && /^\d+$/.test(String(q0.list))) {
    try { boardData = await pl.board(s, q0.list, { mine: q0.mine === '1' }); } catch (e) { if (!e.crm) throw e; notFound = true; }
  }
  const removed = boardData && q0.removed === '1' ? await pl.removedItems(s, q0.list) : [];
  const mine = boardData || archived ? [] : await pl.myItems(s);
  Object.assign(vm, {
    head: { title: 'Project Lists', tabs: [{ label: 'Lists', href: link(ctx), active: !archived }, { label: 'Archived', href: link(ctx, { tab: 'archived' }), active: archived }], actions: [] },
    kpis: [{ label: archived ? 'Archived lists' : 'Lists', value: lists.length }, ...(boardData ? [{ label: 'Items on this board', value: boardData.total }] : [{ label: 'Assigned to me', value: mine.length }])],
    extra: { lists, board: boardData, notFound, mine, archived, mineOnly: q0.mine === '1', removed, showRemoved: q0.removed === '1', isAdmin: ['owner', 'admin'].includes(s.role), members: boardData ? await pl.teamMembers(s) : [], statuses: pl.STATUSES, statusLabels: pl.STATUS_LABELS, canWrite: ['owner', 'admin', 'member'].includes(s.role), projectId: ctx.project.id, saved: q0.saved || '' },
  });
  return vm;
}, { cost: 'local' });

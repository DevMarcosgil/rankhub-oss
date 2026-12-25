// src/tools/field-settings-i.js — lane I (2026-10-30). Wraps field/team and field/catalog the same way field-r13-sales.js does:
// GET renders the original page and adds vm.extra.i; a POST whose action is ours runs here (permission first), then the
// original page renders as a GET with the flash. Logic: src/field/settings-i.js (database) and settings-core.js (pure).
import { extendTool } from './field-r13-sales.js';
import * as si from '../field/settings-i.js';
import * as core from '../field/settings-core.js';
import * as team from '../field/team.js';
import { readProfile } from '../field/settings-i.js';

const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;
const TEAM = {
  words: { 'invite-many': 'Invitation links ready. Copy them now; they are shown once.', 'seed-standard': 'Standard roles added.', 'role-group': 'Role saved.', 'reset-role': 'Role reset to its defaults.', 'role-members': 'Role members saved.', 'role-look': 'Role saved.' },
  actions: {
    'invite-many': { perm: 'admin', run: (b, s) => si.inviteMany(s, b) }, // renders in place: the links show once
    'seed-standard': { perm: 'admin', run: (b, s) => si.seedStandardRoles(s), back: ctx => backTo(ctx, '/field/team', { tab: 'roles' }) },
    'role-group': { perm: 'admin', run: (b, s) => si.setRoleGroup(s, b), back: ctx => backTo(ctx, '/field/team', { tab: 'roles' }) },
    'reset-role': { perm: 'admin', run: (b, s) => si.resetRole(s, b), back: ctx => backTo(ctx, '/field/team', { tab: 'roles' }) },
    'role-members': { perm: 'admin', run: (b, s) => si.setRoleMembers(s, b), back: ctx => backTo(ctx, '/field/team', { tab: 'roles' }) },
    'role-look': { perm: 'admin', run: (b, s) => si.saveRoleLook(s, b), back: ctx => backTo(ctx, '/field/team', { tab: 'roles' }) },
  },
  async augment(vm, ctx, done) {
    if (!vm.extra) return;
    const s = { workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id };
    const f = ctx.req.query;
    const [members, details, profile] = await Promise.all([si.membersWithProfile(s, { q: f.q || '', status: f.status || '', role: f.role || '' }), si.roleDetails(s), readProfile(s)]);
    vm.extra.i = {
      members, filter: { q: f.q || '', status: f.status || '', role: f.role || '' }, seats: profile.seats,
      role_details: Object.fromEntries(details), groups: Object.fromEntries((vm.extra.roles || []).map(r => [r.id, core.groupsFor(r.permissions)])),
      standard: core.STANDARD_ROLES.map(r => r.name),
      standard_roles: core.STANDARD_ROLES.map(r => ({ name: r.name, description: r.description, groups: core.groupsFor(r.permissions) })),
      many: done?.action === 'invite-many' && !done.statusCode ? done.result : null,
    };
  },
};
const CATALOG = {
  words: { bulk: 'Items changed.', reorder: 'Order saved.', columns: 'Columns saved.', 'archive-all': 'Every item archived. Restore them from Show archived.' },
  actions: {
    bulk: { perm: 'money.edit', run: (b, s) => si.bulkCatalog(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    reorder: { perm: 'money.edit', run: (b, s) => si.reorderCatalog(s, b), back: ctx => backTo(ctx, '/field/catalog', { sort: 'manual' }) },
    columns: { perm: 'jobs.view', run: (b, s) => si.saveColumns(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    'archive-all': { perm: 'money.edit', run: (b, s) => si.archiveAll(s, b), back: ctx => backTo(ctx, '/field/catalog') },
  },
  async augment(vm, ctx) {
    if (!vm.extra) return;
    const s = { workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id };
    if (!ctx.project || !(await team.can(s, 'money.view'))) return;
    const q = ctx.req.query;
    vm.extra.i = await si.catalogView(s, { sort: q.sort, show: q.show, archived: q.archived, q: q.q, supplier: q.supplier });
    vm.extra.i.can_edit = await team.can(s, 'money.edit');
  },
};
export function installSettingsITools(reg) {
  return { team: extendTool(reg, 'field/team', TEAM), catalog: extendTool(reg, 'field/catalog', CATALOG) };
}

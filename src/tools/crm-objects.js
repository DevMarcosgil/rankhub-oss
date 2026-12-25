// Custom objects (GHL parity wave 2, lane 18; GHL-094): record types a workspace defines, their fields, their records and
// the links from a record to contacts, opportunities and companies. Opens from Contacts > Custom Objects.
// Reads on GET; writes are POSTs with an `action` (viewers get 403 from security.permissionFor). Defining a record
// type or its fields is an owner/admin action; members add, edit, archive and link records.
import * as bw from '../crm/bulk-w12.js'; // W1.2
import { listWorkflows } from '../crm/workflows.js';
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as obj from '../crm/custom-objects.js';
import * as depth from '../crm/depth.js';
import * as crm from '../crm/store.js';
import * as pn from '../crm/panel-w14.js'; // W1.4: the record side panel
import { q } from '../db.js';
import * as ra from '../crm/records-w15.js'; // W1.5 D-A1-025, D-A1-031: sort, columns, filters and lists of one record type
import * as rec16 from '../crm/records-w16.js'; // W1.6 D-A1-019, D-A1-022
import * as asc from '../crm/assoc-w15.js'; // W1.5 D-A1-011, D-A1-018: relationship labels and limits
import * as ri from '../crm/record-import-w15.js'; // W1.5 D-A1-008: CSV import of records
import * as ff from '../crm/field-files-w15.js'; // W1.5 D-A1-005: the file and signature fields (for the API and MCP)
import { listImports } from '../crm/import-w14.js';

const OWNER = new Set(['apply-template', 'save-activity-rule', 'delete-activity-rule', 'create-type', 'update-type', 'add-field', 'update-field', 'save-assoc', 'delete-assoc']);
const DONE = {
  'apply-template': 'Template added.', 'save-activity-rule': 'Default association saved.', 'delete-activity-rule': 'Default association removed.',
  'create-type': 'Record type created.', 'update-type': 'Record type saved.', 'add-field': 'Field added.', 'update-field': 'Field saved.',
  'create-record': 'Record saved.', 'update-record': 'Record saved.', 'add-link': 'Linked.', 'remove-link': 'Link removed.', 'bulk-records': 'Bulk action done.', 'restore-deleted': 'Restored.',
  'save-assoc': 'Relationship saved.', 'delete-assoc': 'Relationship removed.', 'save-record-list': 'List saved.', 'duplicate-record-list': 'List copied.', 'delete-record-list': 'List deleted.', 'save-record-columns': 'Columns saved.',
  'import-preview': 'Preview ready. Nothing is saved until you apply it.', 'import-apply': 'Import done.', 'share-note': 'Note shared with the record.', 'upload-field-file': 'Saved.', 'remove-field-file': 'Removed.',
  'add-panel-note': 'Note added.', 'delete-panel-note': 'Note deleted.', 'link-conversations': 'Conversations updated.', 'start-conversation': 'Conversation opened.', 'link-appointments': 'Appointments updated.', 'book-for': 'Appointment booked.',
};
const fieldsFromForm = (b) => {
  const out = {};
  for (const [k, v] of Object.entries(b)) if (k.startsWith('cf_')) out[k.slice(3)] = Array.isArray(v) ? v[v.length - 1] : v;
  return out;
};
const link = (ctx, extra = {}) => `/crm/objects?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;

registerTool('crm/objects', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Custom objects belong to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const vm = { state: 'ok', view: 'crm-objects', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const manage = can(req.auth, 'admin');
  let keep = {};
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'apply-template': () => rec16.applyObjectTemplate(s, b), // W1.6 D-A1-022
      'save-activity-rule': () => rec16.saveActivityRule(s, b), // W1.6 D-A1-019
      'delete-activity-rule': () => rec16.deleteActivityRule(s, b),
      'create-type': () => obj.createType(s, b),
      'update-type': () => obj.updateType(s, b),
      'add-field': () => obj.addTypeField(s, b),
      'update-field': () => obj.changeTypeField(s, b),
      'create-record': () => obj.createRecord(s, { ...b, values: b.values ?? fieldsFromForm(b) }),
      'update-record': () => obj.updateRecord(s, { ...b, values: b.values ?? (Object.keys(fieldsFromForm(b)).length ? fieldsFromForm(b) : undefined) }),
      'add-link': () => obj.addLink(s, b),
      // W1.5
      'save-assoc': () => asc.saveDef(s, b),
      'delete-assoc': () => asc.deleteDef(s, b),
      'save-record-list': () => ra.saveRecordList(s, b),
      'duplicate-record-list': () => ra.duplicateRecordList(s, b),
      'delete-record-list': () => ra.deleteRecordList(s, b),
      'save-record-columns': () => ra.saveRecordColumns(s, b),
      'import-preview': () => ri.previewRecordImport(s, b),
      'import-apply': () => ri.applyRecordImport(s, b),
      'share-note': () => pn.shareNoteToRecord(s, b),
      'upload-field-file': () => ff.attachFieldFile(s, b),
      'remove-field-file': () => ff.removeFieldFile(s, b),
      'remove-link': () => obj.removeLink(s, b),
      // W1.4: the side panel (each call re-checks that the record is in this project)
      'add-panel-note': () => pn.addPanelNote(s, { ...b, kind: 'record', id: b.record_id }),
      'delete-panel-note': () => pn.deletePanelNote(s, b),
      'link-conversations': () => pn.linkConversations(s, { ...b, kind: 'record', id: b.record_id }),
      'start-conversation': () => pn.startConversation(s, { ...b, kind: 'record', id: b.record_id }),
      'link-appointments': () => pn.linkAppointments(s, { ...b, kind: 'record', id: b.record_id }),
      'book-for': () => pn.bookFor(s, { ...b, kind: 'record', id: b.record_id }),
      // W1.2: bulk delete / email / add to workflow on ticked records; restore what was deleted (owner or admin)
      'bulk-records': () => { if (b.op === 'delete' && !manage) { throw Object.assign(new Error('Only an owner or admin can delete records.'), { crm: true, statusCode: 403 }); } return bw.bulkObjects(s, 'record', b); },
      'restore-deleted': () => { if (!manage) { throw Object.assign(new Error('Only an owner or admin can restore a deleted item.'), { crm: true, statusCode: 403 }); } return bw.restoreDeleted(s, b); },
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER.has(action) && !manage) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can change record types and their fields.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = DONE[action];
        if (b.type) keep.type = String(b.type);
        if (b.ptab) keep.ptab = String(b.ptab);
        if (action === 'create-type') keep = { type: vm.result.object_key };
        if (action === 'create-record') keep.record = String(vm.result.id);
        else if (b.record_id || b.record) keep.record = String(b.record_id || b.record);
        if (['add-field', 'update-field'].includes(action)) keep.tab = 'fields';
        if (['save-assoc', 'delete-assoc'].includes(action)) keep.tab = 'relationships';
        if (['save-record-list', 'duplicate-record-list'].includes(action) && vm.result?.id) keep.list = String(vm.result.id);
        if (action !== 'import-preview') vm.redirect = link(ctx, { ...keep, saved: action }); // the preview is this page's own answer
      } catch (e) { if (!e.crm && !(e instanceof SyntaxError)) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }
  const types = await obj.listTypes(s, { includeArchived: manage });
  const workflows = (await listWorkflows(s)).filter((w) => w.status === 'published');
  const deletedRecords = manage ? await bw.listDeleted(s, 'record') : [];
  const type = types.find((t) => t.object_key === b.type || String(t.id) === String(b.type)) || null;
  const tab = ['fields', 'relationships'].includes(b.tab) && manage ? b.tab : 'records';
  const extra = { templates: rec16.objectTemplateList(), activityRules: await rec16.listActivityRules(s), activityKinds: rec16.ACTIVITY_KINDS, workflows, deletedRecords, types, type, tab, canManage: manage, saved: b.saved || '', fieldTypes: depth.FIELD_TYPES, search: b.search || '', archived: b.archived === '1' };
  if (type) {
    extra.fields = await obj.typeFields(s, type, { includeArchived: manage && tab === 'fields' });
    extra.defs = await asc.listDefs(s, type.id); // W1.5 D-A1-011, D-A1-018
    extra.relationships = asc.RELATIONSHIPS; extra.assocKinds = asc.KINDS; extra.assocMax = asc.MAX_LIMIT;
    extra.uniqueFields = extra.fields.filter((f) => Number(f.is_unique));
    if (tab === 'records') {
      // W1.5 D-A1-031, D-A1-025: sort, filters, chosen columns and the type's saved lists
      const PAGE = 100; const page = Math.max(Number.parseInt(b.page, 10) || 1, 1);
      const typed = Object.fromEntries(Object.entries(b).filter(([k, v]) => v !== '' && v != null && (ra.FILTER_KEYS.includes(k) || /^ff_\d_(key|op|value)$/.test(k))));
      let list;
      try { list = await ra.queryRecords(s, type.id, { ...typed, sort: b.sort, dir: b.dir, list_id: b.list, limit: PAGE, offset: (page - 1) * PAGE }); }
      catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; list = await ra.queryRecords(s, type.id, { limit: PAGE }); }
      extra.records = list.items; extra.filters = list.filters; extra.sort = list.sort; extra.dir = list.dir; extra.total = list.total; extra.page = page; extra.pages = Math.max(Math.ceil(list.total / PAGE), 1);
      extra.lists = await ra.listRecordLists(s, type.id); extra.activeList = extra.lists.find((l) => String(l.id) === String(b.list)) || null;
      extra.columnChoices = await ra.columnChoices(s, type); extra.columns = extra.activeList?.columns?.length ? extra.activeList.columns : await ra.recordColumns(s, type);
      extra.sortable = extra.fields.filter((f) => !ra.SORT_BLOCKED.includes(f.field_type)); extra.fieldOps = ra.OPS; extra.shares = ra.SHARES;
      extra.imports = (await listImports(s, { limit: 60 })).filter((i) => i.kind === 'records').slice(0, 8);
      extra.importPreview = vm.result && b.action === 'import-preview' ? vm.result : null; extra.importCsv = extra.importPreview ? String(b.csv || '') : ''; extra.importModes = ['create', 'update', 'create_update'];
      if (b.export === 'csv') extra.exportCsv = await ra.exportRecordsCsv(s, type.id, { ...typed, sort: b.sort, dir: b.dir, list_id: b.list });
      if (b.record) {
        try {
          extra.record = await obj.readRecord(s, b.record);
          if (Number(extra.record.type_id) !== Number(type.id)) extra.record = null;
        } catch (e) { if (!e.crm) throw e; }
        if (extra.record) {
          extra.panel = { ...(await pn.readPanel(s, { kind: 'record', id: extra.record.id, notes_search: b.notes_search })), ...pn.neighbours(list.items.map((x) => x.id), extra.record.id) };
          extra.shareNotes = await pn.listShareableNotes(s, extra.record.id); // W1.5 D-A1-024
          extra.calendars = await q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name LIMIT 100', [s.workspaceId, s.projectId]);
          extra.hideEmpty = b.hide_empty === '1';
          extra.targets = {
            contact: (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, label: c.name })),
            opportunity: (await q('SELECT id, title FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 100', [s.workspaceId, s.projectId])).map((d) => ({ id: Number(d.id), label: d.title })),
            company: (await depth.listCompanies(s)).map((c) => ({ id: c.id, label: c.name })),
          };
        }
      }
    }
  }
  vm.kpis = [{ label: 'Record types', value: types.filter((t) => !t.archived_at).length }, ...(type ? [{ label: type.plural, value: Number(type.records) }] : [])];
  vm.head = {
    title: 'Custom objects',
    tabs: [{ label: 'Record types', href: link(ctx), active: !type }, ...types.filter((t) => !t.archived_at).map((t) => ({ label: t.plural, href: link(ctx, { type: t.object_key }), active: type?.id === t.id }))],
    actions: type ? [{ label: `+ Add ${type.singular.toLowerCase()}`, href: link(ctx, { type: type.object_key, add: '1' }), primary: true }] : [],
  };
  extra.adding = b.add === '1';
  vm.extra = extra;
  return vm;
}, { cost: 'local' });

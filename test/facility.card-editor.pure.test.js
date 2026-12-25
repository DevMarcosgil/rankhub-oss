import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CANONICAL_FREQUENCIES,
  createFacilityCardEditorService,
  isFacilityCardEditorEnabled,
  parseDueMonths,
  resolveAssigneeFromContacts,
  validateFrequency,
} from '../src/field/facility-card-editor.js';
import facilityCardEditorPlugin from '../src/routes/facility-card-editor-plugin.js';

// All test writes strictly target Project 22 (Bluegrass Test Services LLC)
const PROJECT_22_SCOPE = { workspaceId: 1, projectId: 22, userId: 1 };

/**
 * Fake template store mirroring src/field/jobs-org.js (c8e50021):
 * - createJobTemplate(scope, { name, description }) stores description under defaults.description
 * - updateJobTemplate(scope, { template_id, name, defaults }) keys strictly on `template_id`
 *   and replaces the full `defaults` object (just like main's jobs-org.js).
 */
function makeFakeTemplateStore(initial = []) {
  let seq = initial.reduce((m, t) => Math.max(m, Number(t.id || 0)), 500);
  const rows = initial.map((t) => ({ ...t, defaults: { ...(t.defaults || {}) } }));
  const calls = { list: 0, create: [], update: [] };

  return {
    calls,
    async listJobTemplates(scope) {
      assert.equal(scope.projectId, 22);
      calls.list += 1;
      return rows.map((r) => ({ ...r, defaults: { ...r.defaults } }));
    },
    async createJobTemplate(scope, input) {
      assert.equal(scope.projectId, 22);
      calls.create.push({ scope, input });
      assert.ok(input.name && input.name.length <= 120, 'Template name required (<=120 chars)');
      seq += 1;
      const created = {
        id: seq,
        name: input.name,
        defaults: {
          ...(input.description ? { description: input.description } : {}),
        },
      };
      rows.push(created);
      return { ...created, defaults: { ...created.defaults } };
    },
    async updateJobTemplate(scope, input) {
      assert.equal(scope.projectId, 22);
      calls.update.push({ scope, input });
      // Strictly enforce `template_id` key contract (main's jobs-org.js ignores `id`)
      assert.equal(input.id, undefined, 'updateJobTemplate must use template_id, not id');
      assert.ok(Number.isInteger(Number(input.template_id)) && Number(input.template_id) > 0, 'template_id is required');
      const idx = rows.findIndex((r) => Number(r.id) === Number(input.template_id));
      if (idx < 0) throw Object.assign(new Error('Template not found'), { statusCode: 404 });
      rows[idx] = {
        ...rows[idx],
        name: input.name,
        defaults: { ...(input.defaults || {}) },
      };
      return { ...rows[idx], defaults: { ...rows[idx].defaults } };
    },
  };
}

/**
 * Fake maintenance store strictly enforcing src/field/maintenance.js (c8e50021) contracts:
 * - saveRule keys ONLY on `input.rule_id` (ignores `input.id` — passing `id` would duplicate!)
 * - saveRule strictly requires a valid `input.job_template_id` present in templateStore
 * - saveRule has NO `instructions` column
 * - deleteRule keys ONLY on `input.rule_id` (passing `id` throws 400!)
 */
function makeFakeMaintStore(initial = [], templateStore = null) {
  let seq = initial.reduce((m, r) => Math.max(m, Number(r.id || 0)), 0);
  const rows = initial.map((r) => ({ ...r }));
  const calls = { list: 0, save: [], del: [] };

  return {
    FREQUENCIES: { ...CANONICAL_FREQUENCIES },
    calls,
    async listRules(scope) {
      assert.equal(scope.projectId, 22);
      calls.list += 1;
      return rows.map((r) => ({ ...r }));
    },
    async saveRule(scope, input) {
      assert.equal(scope.projectId, 22);
      calls.save.push({ scope, input });

      // Enforce main's contract: `id` is ignored by main; `instructions` is not a rule column
      assert.equal(input.id, undefined, 'saveRule must receive rule_id, never id');
      assert.equal(input.instructions, undefined, 'saveRule has no instructions column');

      // Enforce main's required job_template_id contract
      const tplId = Number(input.job_template_id);
      if (!Number.isInteger(tplId) || tplId <= 0) {
        throw Object.assign(new Error('Job template is required'), { statusCode: 400 });
      }
      if (templateStore) {
        const tpls = await templateStore.listJobTemplates(scope);
        const found = tpls.find((t) => Number(t.id) === tplId);
        if (!found) throw Object.assign(new Error('Job template not found'), { statusCode: 404 });
      }

      const frequency = CANONICAL_FREQUENCIES[input.frequency] ? input.frequency : 'yearly';

      if (input.rule_id) {
        const idx = rows.findIndex((r) => Number(r.id) === Number(input.rule_id));
        if (idx < 0) throw Object.assign(new Error('Rule not found'), { statusCode: 404 });
        const { rule_id, ...fields } = input;
        rows[idx] = { ...rows[idx], ...fields, frequency };
        return { ...rows[idx] };
      }

      seq += 1;
      const created = { id: seq, ...input, frequency };
      rows.push(created);
      return { ...created };
    },
    async deleteRule(scope, input) {
      assert.equal(scope.projectId, 22);
      calls.del.push({ scope, input });

      // Enforce main's `rule_id` contract: fails immediately if `id` is passed instead of `rule_id`
      assert.equal(input.id, undefined, 'deleteRule must receive rule_id, never id');
      const ruleId = Number(input.rule_id);
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        throw Object.assign(new Error('Rule is required'), { statusCode: 400 });
      }
      const idx = rows.findIndex((r) => Number(r.id) === ruleId);
      if (idx < 0) throw Object.assign(new Error('Rule not found'), { statusCode: 404 });
      rows.splice(idx, 1);
      return { id: ruleId, deleted: true };
    },
  };
}

function makeFakeFastify() {
  const routes = new Map();
  return {
    get(url, fn) {
      routes.set(`GET ${url}`, fn);
    },
    post(url, fn) {
      routes.set(`POST ${url}`, fn);
    },
    async dispatch(method, url, req = {}) {
      const fn = routes.get(`${method} ${url}`);
      assert.ok(fn, `Route not registered: ${method} ${url}`);
      let statusCode = 200;
      let body = null;
      const reply = {
        code(c) {
          statusCode = c;
          return this;
        },
        send(b) {
          body = b;
          return { statusCode, body };
        },
      };
      await fn(req, reply);
      return { statusCode, body };
    },
  };
}

const TEST_CRM_CONTACTS = [
  { id: 2201, name: 'Test Contact Alpha', email: 'alpha@example.test', phone: '' },
  { id: 2202, name: 'Test Contact Beta', email: 'beta@example.test', phone: '' },
];

test('FACILITY_CARD_EDITOR defaults OFF and blocks all editor operations and routes with zero store reads', async () => {
  assert.equal(isFacilityCardEditorEnabled({}), false);
  assert.equal(isFacilityCardEditorEnabled({ FACILITY_CARD_EDITOR: '0' }), false);
  assert.equal(isFacilityCardEditorEnabled({ FACILITY_CARD_EDITOR: '1' }), true);

  const tplStore = makeFakeTemplateStore();
  const store = makeFakeMaintStore([], tplStore);
  let contactCalls = 0;
  const svc = createFacilityCardEditorService({
    maintStore: store,
    templateStore: tplStore,
    queryContacts: async () => {
      contactCalls += 1;
      return TEST_CRM_CONTACTS;
    },
    env: {},
  });

  const state = await svc.getEditorState(PROJECT_22_SCOPE);
  assert.deepEqual(state, { enabled: false, rules: [], contacts: [], frequencies: [] });
  assert.equal(store.calls.list, 0);
  assert.equal(tplStore.calls.list, 0);
  assert.equal(contactCalls, 0);

  await assert.rejects(() => svc.saveCard(PROJECT_22_SCOPE, { title: 'Test Card', frequency: 'yearly' }), { statusCode: 404 });
  await assert.rejects(() => svc.removeCard(PROJECT_22_SCOPE, { rule_id: 1 }), { statusCode: 404 });

  const app = makeFakeFastify();
  await facilityCardEditorPlugin(app, { service: svc, env: {} });
  const req = {
    auth: { user: { id: 1, workspace_id: 1 } },
    query: { project_id: 22 },
    body: { project_id: 22, title: 'X', frequency: 'yearly' },
    params: { rule_id: 1 },
  };
  assert.equal((await app.dispatch('GET', '/api/field/facility/cards', req)).statusCode, 404);
  assert.equal((await app.dispatch('POST', '/api/field/facility/cards', req)).statusCode, 404);
  assert.equal((await app.dispatch('POST', '/api/field/facility/cards/:rule_id/delete', req)).statusCode, 404);
});

test('list, create (auto-creates backing job template), edit (rule_id + instructions sync), and delete (rule_id) on Project 22', async () => {
  const tplStore = makeFakeTemplateStore([
    {
      id: 501,
      name: 'Inspect Exit Signs',
      defaults: {
        description: 'Press test button on each exit sign.',
        crew: 'Facility Team',
      },
    },
  ]);
  const store = makeFakeMaintStore(
    [
      {
        id: 10,
        job_template_id: 501,
        title: 'Inspect Exit Signs',
        frequency: 'monthly',
        due_months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        contact_id: 2201,
        assignee_name: 'Test Contact Alpha',
        active: 1,
      },
    ],
    tplStore
  );

  const svc = createFacilityCardEditorService({
    maintStore: store,
    templateStore: tplStore,
    queryContacts: async () => TEST_CRM_CONTACTS,
    env: { FACILITY_CARD_EDITOR: '1' },
  });

  const app = makeFakeFastify();
  await facilityCardEditorPlugin(app, { service: svc, env: { FACILITY_CARD_EDITOR: '1' } });
  const auth = { user: { id: 1, workspace_id: 1 } };

  // 1. List — enriches instructions from backing job template defaults.description
  const listed = await app.dispatch('GET', '/api/field/facility/cards', { auth, query: { project_id: 22 } });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.enabled, true);
  assert.equal(listed.body.rules.length, 1);
  assert.equal(listed.body.rules[0].rule_id, 10);
  assert.equal(listed.body.rules[0].instructions, 'Press test button on each exit sign.');
  assert.deepEqual(
    listed.body.frequencies.map((f) => f.value),
    ['monthly', 'quarterly', 'semiannual', 'yearly']
  );

  // 2. Create WITHOUT pre-existing job_template_id — auto-creates backing template and passes job_template_id to saveRule
  const created = await app.dispatch('POST', '/api/field/facility/cards', {
    auth,
    body: {
      project_id: 22,
      title: 'Check Roof Drains',
      instructions: 'Clear leaves from drain baskets.',
      frequency: 'quarterly',
      due_months: '3,6,9,12',
      contact_id: 2202,
      active: 1,
    },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.body.rule.id, 11);
  assert.equal(created.body.rule.rule_id, 11);
  assert.equal(created.body.rule.job_template_id, 502);
  assert.equal(created.body.rule.instructions, 'Clear leaves from drain baskets.');
  assert.equal(created.body.rule.contact_id, 2202);
  assert.equal(created.body.rule.assignee_name, 'Test Contact Beta');
  assert.deepEqual(created.body.rule.due_months, [3, 6, 9, 12]);
  assert.equal(tplStore.calls.create.length, 1);

  // 3. Edit using rule_id — updates existing rule in place (no duplicate!) and syncs instructions to template defaults.description
  const edited = await app.dispatch('POST', '/api/field/facility/cards', {
    auth,
    body: {
      project_id: 22,
      rule_id: 10,
      job_template_id: 501,
      title: 'Inspect Exit Signs & Emergency Lights',
      instructions: 'Press test button and verify 90-minute battery indicator.',
      frequency: 'semiannual',
      due_months: [4, 10],
      contact_id: 2202,
      active: 0,
    },
  });
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.body.rule.id, 10);
  assert.equal(edited.body.rule.title, 'Inspect Exit Signs & Emergency Lights');
  assert.equal(edited.body.rule.frequency, 'semiannual');
  assert.equal(edited.body.rule.active, 0);
  assert.equal(edited.body.rule.instructions, 'Press test button and verify 90-minute battery indicator.');

  // Verify no duplicate rule was created AND other template defaults (crew) were preserved
  const afterEdit = await svc.getEditorState(PROJECT_22_SCOPE);
  assert.equal(afterEdit.rules.length, 2);
  assert.equal(afterEdit.rules.find((r) => r.id === 10).instructions, 'Press test button and verify 90-minute battery indicator.');
  const updatedTpl = (await tplStore.listJobTemplates(PROJECT_22_SCOPE)).find((t) => t.id === 501);
  assert.equal(updatedTpl.defaults.crew, 'Facility Team');
  assert.equal(updatedTpl.defaults.description, 'Press test button and verify 90-minute battery indicator.');

  // 4. Delete using rule_id — calls maintStore.deleteRule(scope, { rule_id: 11 })
  const deleted = await app.dispatch('POST', '/api/field/facility/cards/:rule_id/delete', {
    auth,
    params: { rule_id: 11 },
    body: { project_id: 22 },
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.body.deleted.deleted, true);
  assert.equal(deleted.body.deleted.id, 11);
  assert.deepEqual(store.calls.del[0].input, { rule_id: 11 });

  const afterDel = await svc.getEditorState(PROJECT_22_SCOPE);
  assert.equal(afterDel.rules.length, 1);
});

test('strict frequency validation rejects typos/unknown values instead of silently coercing to yearly', async () => {
  const tplStore = makeFakeTemplateStore();
  const store = makeFakeMaintStore([], tplStore);
  const svc = createFacilityCardEditorService({
    maintStore: store,
    templateStore: tplStore,
    queryContacts: async () => TEST_CRM_CONTACTS,
    env: { FACILITY_CARD_EDITOR: '1' },
  });

  // Hyphenated 'semi-annual' and arbitrary strings must be rejected with 400
  assert.throws(() => validateFrequency('semi-annual'), { statusCode: 400 });
  assert.throws(() => validateFrequency('biweekly'), { statusCode: 400 });
  assert.throws(() => validateFrequency(''), { statusCode: 400 });
  assert.equal(validateFrequency('semiannual'), 'semiannual');

  await assert.rejects(
    () =>
      svc.saveCard(PROJECT_22_SCOPE, {
        title: 'Bad Freq Card',
        frequency: 'semi-annual',
      }),
    { statusCode: 400 }
  );
  assert.equal(store.calls.save.length, 0);
  assert.equal(tplStore.calls.create.length, 0);
});

test('assignee picker strictly enforces project CRM contacts and rejects free-typed or unknown contacts', async () => {
  const tplStore = makeFakeTemplateStore();
  const store = makeFakeMaintStore([], tplStore);
  const svc = createFacilityCardEditorService({
    maintStore: store,
    templateStore: tplStore,
    queryContacts: async () => TEST_CRM_CONTACTS,
    env: { FACILITY_CARD_EDITOR: '1' },
  });

  await assert.rejects(
    () => svc.saveCard(PROJECT_22_SCOPE, { title: 'Test', frequency: 'yearly', assignee_name: 'Free Typed Person' }),
    { statusCode: 400 }
  );
  await assert.rejects(
    () => svc.saveCard(PROJECT_22_SCOPE, { title: 'Test', frequency: 'yearly', contact_id: 99999 }),
    { statusCode: 400 }
  );
  assert.equal(store.calls.save.length, 0);

  const unassigned = resolveAssigneeFromContacts('', TEST_CRM_CONTACTS);
  assert.deepEqual(unassigned, { contact_id: null, assignee_name: '' });
  assert.deepEqual(parseDueMonths([12, 1, 6, 1]), [1, 6, 12]);
  assert.throws(() => parseDueMonths([0, 13]), { statusCode: 400 });
});

test('EJS partial obeys CSP gate, /static/ script path, FREQUENCIES select, rule_id inputs, flag guard, and zero WSG references', () => {
  const ejsPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../views/tools/partials/facility-card-editor.ejs');
  const html = fs.readFileSync(ejsPath, 'utf8');
  assert.match(html, /facilityCardEditorEnabled/);
  assert.ok(html.includes(`src="<%= asset('/static/facility-card-editor.js') %>"`));
  assert.doesNotMatch(html, /\/public\/facility-card-editor\.js/);
  assert.match(html, /<select name="frequency"/);
  assert.match(html, /name="rule_id"/);
  assert.match(html, /data-rule-id="/);
  assert.doesNotMatch(html, /\son(click|change|submit|input)=/i);
  assert.doesNotMatch(html, /Legacy Services Group|\bWSG\b/i);
});

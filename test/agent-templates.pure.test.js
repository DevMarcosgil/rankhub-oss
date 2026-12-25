// W7 Stage 2 — Company Templates (flag AGENT_TEMPLATES, migration 890) — pure suite:
// the template format (validate + checksum), the secret/record scanner (the hard
// rule: structure and SOP text only — never the source business's records, data
// or keys), the flow sanitizer (credential-shaped values never ride along), the
// built-in templates (CRR "Home Services Company v1" + the Beattyville facility
// pack must themselves pass the scanner), export/import over the in-memory
// stores (slug-based references remapped on import, team manifests re-pointed
// at the importing workspace's new packages, cross-workspace isolation), and the
// saved-template store's workspace scoping. No database:
//   node --test test/agent-templates.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TEMPLATE_FORMAT, TEMPLATE_FORMAT_VERSION, validateTemplateDocument, scanTemplatePayload,
  sanitizeFlowDefinition, createCompanyTemplateStore, exportCompanyTemplate, importCompanyTemplate,
  templateMeta,
} from '../src/agents/templates.js';
import { BUILTIN_TEMPLATES } from '../src/agents/builtin-templates.js';
import { createAgentLibraryStore } from '../src/agents/library.js';
import { createFlowStore } from '../src/flows/flow-store.js';
import { MCP_TOOLS } from '../src/api/mcp-tools.js';

const KNOWN_TOOL = MCP_TOOLS[0].name;
const FAKE_KEY = 'sk-live-FAKE00001111222233334444';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3AAA';

function minimalDoc(over = {}) {
  return {
    format: TEMPLATE_FORMAT,
    format_version: TEMPLATE_FORMAT_VERSION,
    slug: 'acme-starter',
    name: 'Acme Starter',
    description: 'A starter company.',
    packages: [{
      slug: 'lead-intake', name: 'Lead Intake', kind: 'agent', role: 'Answers leads',
      brief: { job: 'Answer every new lead.', facts_rule: 'Facts from the record only.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
      tool_allowlist: [KNOWN_TOOL],
      approval_policy: { approver: 'owner', reserved_always: ['delete', 'spend', 'send', 'credentials', 'legal'], approval_required_for: [], delegation_scope: '' },
      credential_scope: { mode: 'review_only', scopes: [], note: '' },
      done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
      kill_criteria: ['Stop if the lead says STOP'],
      budget_cap_cents: null,
      flow_bindings: [{ flow_slug: 'new-lead-nurture', label: 'Nurture' }],
      sop_bindings: [{ ref: 'lead-intake', reason: 'The intake script' }],
      team: null,
    }],
    flows: [{
      slug: 'new-lead-nurture', name: 'New Lead Nurture', description: 'Drafts follow-ups.',
      trigger_kind: 'rankhub_event', trigger_event_key: 'lead.created', schedule_cron: null,
      graph: { nodes: [{ id: 't1', name: 'New Lead', type: 'trigger.rankhub_event', parameters: { event_key: 'lead.created' } }], connections: {} },
      settings: {},
    }],
    sops: [{ slug: 'lead-intake', title: 'Lead Intake', description: 'How intake works.', body_md: 'Answer fast.', references: [] }],
    ...over,
  };
}

// ---------------------------------------------------------------- scanner
test('scanner: a clean minimal document passes', () => {
  const scan = scanTemplatePayload(minimalDoc());
  assert.equal(scan.ok, true, JSON.stringify(scan.violations));
});

test('scanner: rejects a planted API key value anywhere in the payload', () => {
  const doc = minimalDoc();
  doc.sops[0].body_md = `Use this key: ${FAKE_KEY}`;
  const scan = scanTemplatePayload(doc);
  assert.equal(scan.ok, false);
  assert.ok(scan.violations.some((v) => /secret|key/i.test(v)), JSON.stringify(scan.violations));
});

test('scanner: rejects a JWT-shaped value', () => {
  const doc = minimalDoc();
  doc.packages[0].brief.voice = FAKE_JWT;
  assert.equal(scanTemplatePayload(doc).ok, false);
});

test('scanner: rejects record sections — customer/job data has no place in a template', () => {
  const doc = minimalDoc();
  doc.customers = [{ name: 'A Real Customer', phone: '555-0100' }];
  const scan = scanTemplatePayload(doc);
  assert.equal(scan.ok, false);
  assert.ok(scan.violations.some((v) => /customers|record/i.test(v)), JSON.stringify(scan.violations));
});

test('scanner: rejects webhook token fields outright', () => {
  const doc = minimalDoc();
  doc.flows[0].webhook_token_hash = 'a'.repeat(64);
  const scan = scanTemplatePayload(doc);
  assert.equal(scan.ok, false);
  assert.ok(scan.violations.some((v) => /webhook/i.test(v)), JSON.stringify(scan.violations));
});

test('scanner: rejects a flow entry carrying pin_data (recorded run payloads)', () => {
  const doc = minimalDoc();
  doc.flows[0].pin_data = { node: { customer_phone: '555-0100' } };
  assert.equal(scanTemplatePayload(doc).ok, false);
});

// ---------------------------------------------------------------- validator
test('validator: normalizes a good document and stamps a checksum', () => {
  const doc = validateTemplateDocument(minimalDoc());
  assert.equal(doc.format, TEMPLATE_FORMAT);
  assert.equal(doc.packages.length, 1);
  assert.ok(/^[a-f0-9]{64}$/.test(doc.checksum_sha256));
});

test('validator: rejects the wrong format and a tampered checksum', () => {
  assert.throws(() => validateTemplateDocument({ format: 'other' }), /format/i);
  const doc = validateTemplateDocument(minimalDoc());
  doc.name = 'Tampered Name';
  assert.throws(() => validateTemplateDocument(doc), /checksum/i);
});

test('validator: a package without does_not_count is refused (library rule)', () => {
  const doc = minimalDoc();
  doc.packages[0].done_conditions.does_not_count = [];
  assert.throws(() => validateTemplateDocument(doc), /does_not_count/);
});

test('validator: a team manifest pointing outside the document is refused', () => {
  const doc = minimalDoc();
  doc.packages.push({
    slug: 'crew', name: 'Crew', kind: 'team', role: 'The crew',
    brief: { job: 'Coordinate.', facts_rule: '', anti_jobs: [], voice: '' },
    tool_allowlist: [], approval_policy: { approver: 'owner' }, credential_scope: { mode: 'none', scopes: [] },
    done_conditions: { done_when: ['Done'], does_not_count: ['A draft'] }, kill_criteria: [],
    budget_cap_cents: null, flow_bindings: [], sop_bindings: [],
    team: { boss: 'ghost-package', members: [{ package: 'ghost-package', stage: 1, sends_to: [], receives_from: [] }] },
  });
  assert.throws(() => validateTemplateDocument(doc), /team|boss|member/i);
});

// ---------------------------------------------------------------- sanitizer
test('sanitizer: credential-shaped values in a flow graph/settings are redacted, clean values survive', () => {
  const flow = {
    slug: 'f', name: 'F', description: '', trigger_kind: 'manual', trigger_event_key: null, schedule_cron: null,
    graph: { nodes: [{ id: 'n1', name: 'Call API', type: 'external.http', parameters: { url: 'https://example.com/hook', api_key: FAKE_KEY, credentials: { id: 42, name: 'Twilio' }, note: 'plain text stays' } }], connections: {} },
    settings: { auth_token: 'tok_1234567890abcdef', retry: 3 },
  };
  const { flow: clean, stripped } = sanitizeFlowDefinition(flow);
  const serialized = JSON.stringify(clean);
  assert.ok(!serialized.includes(FAKE_KEY), 'the planted key must not survive sanitizing');
  assert.ok(!serialized.includes('tok_1234567890abcdef'));
  assert.ok(!serialized.includes('"id":42') || !serialized.includes('Twilio'), 'credential references must not survive');
  assert.ok(clean.graph.nodes[0].parameters.url.includes('example.com'), 'ordinary values survive');
  assert.equal(clean.graph.nodes[0].parameters.note, 'plain text stays');
  assert.equal(clean.settings.retry, 3);
  assert.ok(stripped.length >= 3, `expected >=3 stripped paths, got ${JSON.stringify(stripped)}`);
});

// ---------------------------------------------------------------- builtins
test('builtins: CRR Home Services Company v1 and the Beattyville facility pack exist, validate and scan clean', () => {
  assert.equal(BUILTIN_TEMPLATES.length, 2);
  const crr = BUILTIN_TEMPLATES.find((t) => t.slug === 'home-services-company-v1');
  const bville = BUILTIN_TEMPLATES.find((t) => t.slug === 'beattyville-facility-pack');
  assert.ok(crr, 'template #1 present');
  assert.equal(crr.name, 'Home Services Company v1');
  assert.ok(bville, 'template #2 present');
  for (const t of BUILTIN_TEMPLATES) {
    const doc = validateTemplateDocument(t);
    const scan = scanTemplatePayload(doc);
    assert.equal(scan.ok, true, `${t.slug}: ${JSON.stringify(scan.violations)}`);
    assert.ok(doc.packages.length >= 2, `${t.slug} carries real roles`);
    assert.ok(doc.sops.length >= 2, `${t.slug} carries real SOPs`);
    const meta = templateMeta(doc, 'builtin');
    assert.equal(meta.counts.packages, doc.packages.length);
  }
});

// ---------------------------------------------------------------- export/import (in-memory)
function seededStores() {
  const flowStore = createFlowStore({ inMemory: true });
  const libraryStore = createAgentLibraryStore({ inMemory: true, flowStore });
  return { flowStore, libraryStore };
}

async function seedWorkspace1({ flowStore, libraryStore }) {
  const scope = { workspaceId: 1, projectId: 11, userId: 10 };
  const flow = await flowStore.createWorkflow(scope, {
    name: 'New Lead Nurture', slug: 'new-lead-nurture', description: 'Drafts follow-ups.', status: 'draft',
    trigger_kind: 'rankhub_event', trigger_event_key: 'lead.created', schedule_cron: null,
    graph: { nodes: [{ id: 't1', name: 'New Lead', type: 'trigger.rankhub_event', parameters: { event_key: 'lead.created', api_key: FAKE_KEY } }], connections: {} },
    settings: { greeting: 'Hi', auth_token: 'tok_1234567890abcdef' },
    pin_data: { t1: { customer_phone: '555-0100' } },
  });
  const pkg = await libraryStore.createPackage(scope, {
    name: 'Lead Intake', role: 'Answers leads',
    brief: { job: 'Answer every new lead.', facts_rule: 'Facts only.', anti_jobs: [], voice: 'Warm.' },
    tool_allowlist: [KNOWN_TOOL], credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Answered'], does_not_count: ['A draft'] },
    kill_criteria: ['Stop on STOP'],
    flow_bindings: [{ flow_id: flow.workflow.id, project_id: 11, label: 'Nurture' }],
    sop_bindings: [{ ref: 'lead-intake', reason: 'The script' }],
  });
  const member = await libraryStore.createPackage(scope, {
    name: 'Review Asker', role: 'Asks for reviews',
    brief: { job: 'Ask happy customers for a review.', facts_rule: 'Facts only.', anti_jobs: [], voice: 'Warm.' },
    tool_allowlist: [], credential_scope: { mode: 'none', scopes: [] },
    done_conditions: { done_when: ['Asked'], does_not_count: ['A draft ask'] },
    kill_criteria: [], flow_bindings: [], sop_bindings: [],
  });
  const team = await libraryStore.createPackage(scope, {
    name: 'Front Office', kind: 'team', role: 'The front office',
    brief: { job: 'Run the front office.', facts_rule: '', anti_jobs: [], voice: '' },
    tool_allowlist: [], credential_scope: { mode: 'none', scopes: [] },
    done_conditions: { done_when: ['Day closed'], does_not_count: ['A draft'] },
    kill_criteria: [], flow_bindings: [], sop_bindings: [],
    team: { boss_package_id: pkg.id, members: [
      { package_id: pkg.id, stage: 1, sends_to: [member.id], receives_from: [] },
      { package_id: member.id, stage: 2, sends_to: [], receives_from: [pkg.id] },
    ] },
  });
  return { scope, pkg, member, team, flowId: flow.workflow.id };
}

const fakeSops = async () => [{ slug: 'lead-intake', title: 'Lead Intake', description: 'How intake works.', body_md: 'Answer fast. Never invent a price.', references: [{ key: 'script', title: 'Script', body_md: 'Hi, thanks for calling.' }] }];

test('export: builds a slug-based document; planted secrets and pin data never cross', async () => {
  const stores = seededStores();
  const { scope } = await seedWorkspace1(stores);
  const { document: doc, report } = await exportCompanyTemplate({
    scope, name: 'Exported Co', libraryStore: stores.libraryStore, flowStore: stores.flowStore, sopSource: fakeSops,
  });
  const serialized = JSON.stringify(doc);
  assert.ok(!serialized.includes(FAKE_KEY), 'planted flow key must not cross');
  assert.ok(!serialized.includes('tok_1234567890abcdef'), 'planted settings token must not cross');
  assert.ok(!serialized.includes('555-0100'), 'pin data (a record payload) must not cross');
  assert.equal(scanTemplatePayload(doc).ok, true);
  assert.equal(doc.packages.length, 3);
  const lead = doc.packages.find((p) => p.slug === 'lead-intake');
  assert.equal(lead.flow_bindings[0].flow_slug, 'new-lead-nurture');
  const teamDoc = doc.packages.find((p) => p.kind === 'team');
  assert.equal(teamDoc.team.boss, 'lead-intake');
  assert.deepEqual(teamDoc.team.members.map((m) => m.package).sort(), ['lead-intake', 'review-asker']);
  assert.equal(doc.flows.length, 1);
  assert.equal(doc.sops.length, 1);
  assert.ok(report.stripped.length >= 2, 'the export report admits what was stripped');
});

test('import: installs into the importing workspace only, remaps team + flow references, reports honestly', async () => {
  const stores = seededStores();
  const { scope } = await seedWorkspace1(stores);
  const { document: doc } = await exportCompanyTemplate({
    scope, name: 'Exported Co', libraryStore: stores.libraryStore, flowStore: stores.flowStore, sopSource: fakeSops,
  });
  const published = [];
  const target = { workspaceId: 2, projectId: 22, userId: 20 };
  const report = await importCompanyTemplate({
    scope: target, document: doc, libraryStore: stores.libraryStore, flowStore: stores.flowStore,
    sopExists: async () => false,
    sopPublish: async (ws, projectId, draft) => { published.push({ ws, projectId, draft }); return { slug: draft.slug }; },
  });
  assert.deepEqual(report.errors, []);
  assert.equal(report.packages.created.length, 3);
  assert.equal(report.flows.created.length, 1);
  assert.equal(report.sops.created.length, 1);
  assert.equal(published[0].ws, 2);
  // Workspace 2 owns its copies; workspace 1 is untouched.
  const ws2pkgs = await stores.libraryStore.listPackages({ workspaceId: 2, userId: 20 }, { includeRetired: true });
  assert.equal(ws2pkgs.length, 3);
  assert.ok(ws2pkgs.every((p) => p.author_workspace_id === 2));
  const ws1pkgs = await stores.libraryStore.listPackages({ workspaceId: 1, userId: 10 }, { includeRetired: true });
  assert.equal(ws1pkgs.length, 3);
  // Team manifest points at workspace 2's NEW package ids, never workspace 1's.
  const team2 = ws2pkgs.find((p) => p.kind === 'team');
  const ws2ids = new Set(ws2pkgs.map((p) => p.id));
  assert.ok(team2.team.members.every((m) => ws2ids.has(m.package_id)));
  // The bound flow exists as a draft in workspace 2's project and the package binding points at it.
  const flows2 = await stores.flowStore.listWorkflows({ workspaceId: 2, projectId: 22 });
  assert.equal(flows2.length, 1);
  assert.equal(flows2[0].status, 'draft');
  const lead2 = ws2pkgs.find((p) => p.name === 'Lead Intake');
  assert.equal(lead2.flow_bindings[0].flow_id, flows2[0].id);
  assert.equal(lead2.flow_bindings[0].project_id, 22);
  // A second import skips what already exists instead of duplicating flows/SOPs.
  const report2 = await importCompanyTemplate({
    scope: target, document: doc, libraryStore: stores.libraryStore, flowStore: stores.flowStore,
    sopExists: async () => true,
    sopPublish: async () => { throw new Error('must not publish over an existing SOP'); },
  });
  assert.equal(report2.flows.skipped.length, 1);
  assert.equal(report2.sops.skipped.length, 1);
});

test('import: a document carrying a planted secret is refused before anything is created', async () => {
  const stores = seededStores();
  const doc = minimalDoc();
  doc.flows[0].settings = { api_key: FAKE_KEY };
  const target = { workspaceId: 9, projectId: 99, userId: 90 };
  await assert.rejects(
    () => importCompanyTemplate({ scope: target, document: doc, libraryStore: stores.libraryStore, flowStore: stores.flowStore, sopExists: async () => false, sopPublish: async () => ({}) }),
    /scan|secret|refused/i,
  );
  const pkgs = await stores.libraryStore.listPackages({ workspaceId: 9, userId: 90 }, { includeRetired: true });
  assert.equal(pkgs.length, 0);
});

// ---------------------------------------------------------------- saved-template store
test('saved templates: workspace-scoped — another workspace cannot read or delete them', async () => {
  const store = createCompanyTemplateStore({ inMemory: true });
  const doc = validateTemplateDocument(minimalDoc());
  const saved = await store.saveTemplate({ workspaceId: 1, userId: 10 }, doc, { sourceWorkspaceId: 1 });
  assert.equal(saved.slug, 'acme-starter');
  assert.equal((await store.listTemplates({ workspaceId: 1 })).length, 1);
  assert.equal((await store.listTemplates({ workspaceId: 2 })).length, 0);
  assert.equal(await store.getTemplate({ workspaceId: 2 }, 'acme-starter'), null);
  assert.equal(await store.deleteTemplate({ workspaceId: 2 }, 'acme-starter'), false);
  assert.equal(await store.deleteTemplate({ workspaceId: 1 }, 'acme-starter'), true);
  assert.equal((await store.listTemplates({ workspaceId: 1 })).length, 0);
});

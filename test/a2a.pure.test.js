// G-03 (Dec 28, 2026): A2A agent card + delegation surface — the pure
// module (src/a2a.js) that builds the card peer agents read at
// /.well-known/agent-card.json and maps stored delegation rows onto the
// A2A Task shape. Pure: no DB. A card that fails its own validator, or a
// skill list that drifts from the delegation surface, is worse than none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  A2A_PROTOCOL_VERSION, A2A_SKILL_IDS, A2A_TASK_STATES,
  buildAgentCard, validateAgentCard, extractMessageText, resolveSkillId, a2aTaskFromRow,
} from '../src/a2a.js';

const ORIGIN = 'https://verticalagent.app';
const card = buildAgentCard(ORIGIN);

test('the card is an A2A agent card pointing at this origin\'s delegation endpoint', () => {
  assert.equal(card.protocolVersion, A2A_PROTOCOL_VERSION);
  assert.equal(card.name, 'RankHub');
  assert.ok(card.description && card.description.length >= 100, 'a real description');
  assert.equal(card.url, `${ORIGIN}/a2a`, 'the JSON-RPC delegation endpoint');
  assert.equal(card.preferredTransport, 'JSONRPC');
  assert.deepEqual(card.additionalInterfaces, [{ url: `${ORIGIN}/a2a`, transport: 'JSONRPC' }]);
  assert.equal(card.provider.organization, 'RankHub');
  assert.equal(card.provider.url, `${ORIGIN}/verticalagent`);
  assert.ok(card.version, 'card carries a version');
  assert.equal(card.documentationUrl, `${ORIGIN}/connect-ai`, 'docs point at the live Connect-your-AI page');
  assert.equal(card.supportsAuthenticatedExtendedCard, false, 'no extended card is promised — none is served');
});

test('capabilities are honest: no streaming, no push, task history yes', () => {
  assert.equal(card.capabilities.streaming, false);
  assert.equal(card.capabilities.pushNotifications, false);
  assert.equal(card.capabilities.stateTransitionHistory, true);
  assert.ok(card.defaultInputModes.includes('text/plain'));
  assert.ok(card.defaultOutputModes.includes('application/json'));
});

test('the skills are exactly the gap-entry delegation skills: estimate, dispatch, follow-up', () => {
  assert.deepEqual([...A2A_SKILL_IDS].sort(), ['dispatch', 'estimate', 'follow-up']);
  assert.deepEqual(card.skills.map((s) => s.id).sort(), ['dispatch', 'estimate', 'follow-up']);
  for (const s of card.skills) {
    assert.ok(s.name, `${s.id}: name`);
    assert.ok(s.description && s.description.length >= 40, `${s.id}: a reviewable description`);
    assert.ok(Array.isArray(s.tags) && s.tags.length >= 2, `${s.id}: tags`);
    assert.ok(Array.isArray(s.examples) && s.examples.length >= 1, `${s.id}: at least one example`);
    assert.ok(s.inputModes.includes('text/plain'), `${s.id}: text input`);
    assert.ok(s.outputModes.includes('application/json'), `${s.id}: json output`);
  }
});

test('auth on the card matches the real surfaces: scoped rh_ key or OAuth 2.1 (G-02)', () => {
  const schemes = card.securitySchemes;
  assert.equal(schemes.bearer.type, 'http');
  assert.equal(schemes.bearer.scheme, 'bearer');
  assert.equal(schemes.oauth2.type, 'oauth2');
  const flow = schemes.oauth2.flows.authorizationCode;
  assert.equal(flow.authorizationUrl, `${ORIGIN}/oauth/authorize`);
  assert.equal(flow.tokenUrl, `${ORIGIN}/oauth/token`);
  for (const scope of ['read', 'run', 'write']) assert.ok(flow.scopes[scope], `oauth scope ${scope} described`);
  assert.ok(Array.isArray(card.security) && card.security.length >= 1, 'a security requirement is declared');
});

test('the validator passes the shipped card and catches a broken one', () => {
  assert.deepEqual(validateAgentCard(card, ORIGIN), [], 'shipped card is valid');
  const broken = JSON.parse(JSON.stringify(card));
  broken.url = 'https://example.com/a2a';
  broken.capabilities.streaming = true;
  broken.skills = broken.skills.filter((s) => s.id !== 'dispatch');
  delete broken.securitySchemes.oauth2;
  const problems = validateAgentCard(broken, ORIGIN);
  assert.ok(problems.some((p) => p.includes('url')), 'wrong endpoint caught');
  assert.ok(problems.some((p) => p.includes('streaming')), 'streaming claim caught — the endpoint does not stream');
  assert.ok(problems.some((p) => p.includes('dispatch')), 'missing skill caught');
  assert.ok(problems.some((p) => p.includes('oauth2')), 'missing oauth2 scheme caught');
});

test('no card copy claims a registry listing or live peer network that does not exist', () => {
  const text = JSON.stringify(card).toLowerCase();
  for (const banned of ['listed in', 'a2a registry member', 'certified a2a', '100+ companies']) {
    assert.ok(!text.includes(banned), `card never claims "${banned}"`);
  }
});

test('message text extraction reads both A2A part spellings and ignores non-text parts', () => {
  assert.equal(extractMessageText({ parts: [{ kind: 'text', text: 'Price a roof' }] }), 'Price a roof');
  assert.equal(extractMessageText({ parts: [{ type: 'text', text: 'Book it' }, { kind: 'file', file: {} }, { kind: 'text', text: 'Friday' }] }), 'Book it\nFriday');
  assert.equal(extractMessageText({ parts: [] }), '');
  assert.equal(extractMessageText(null), '');
  assert.equal(extractMessageText({}), '');
});

test('skill resolution: explicit metadata wins, unknown skills are refused, none defaults honestly', () => {
  assert.equal(resolveSkillId({ metadata: { skillId: 'estimate' } }), 'estimate');
  assert.equal(resolveSkillId({ metadata: { skill_id: 'follow-up' } }), 'follow-up');
  assert.equal(resolveSkillId({ skillId: 'dispatch' }), 'dispatch');
  assert.equal(resolveSkillId({ metadata: { skillId: 'teleport' } }), null, 'unknown skill resolves to null so the route can refuse it');
  assert.equal(resolveSkillId({ parts: [{ kind: 'text', text: 'hello' }] }), null, 'no skill named — the route asks, it does not guess');
  assert.equal(resolveSkillId(null), null);
});

test('a stored delegation row maps onto the A2A Task shape', () => {
  const row = {
    task_id: 'a2a_123', context_id: 'ctx-9', workspace_id: 7, project_id: 42,
    skill_id: 'estimate', state: 'submitted',
    message_json: JSON.stringify({ role: 'user', parts: [{ kind: 'text', text: 'Price a roof' }], messageId: 'm1' }),
    result_json: null, created_at: new Date('2026-12-28T10:00:00.000Z'), updated_at: new Date('2026-12-28T10:00:00.000Z'),
  };
  const task = a2aTaskFromRow(row);
  assert.equal(task.id, 'a2a_123');
  assert.equal(task.contextId, 'ctx-9');
  assert.equal(task.status.state, 'submitted');
  assert.ok(A2A_TASK_STATES.includes(task.status.state));
  assert.equal(task.status.timestamp, '2026-12-28T10:00:00.000Z');
  assert.deepEqual(task.artifacts, []);
  assert.equal(task.history[0].parts[0].text, 'Price a roof');
  assert.equal(task.metadata.skill_id, 'estimate');
  assert.equal(task.metadata.project_id, 42);
  const done = a2aTaskFromRow({ ...row, state: 'completed', result_json: JSON.stringify({ summary: 'Estimate drafted' }) });
  assert.equal(done.status.state, 'completed');
  assert.equal(done.artifacts[0].parts[0].text, 'Estimate drafted');
  const weird = a2aTaskFromRow({ ...row, state: 'bogus-state' });
  assert.equal(weird.status.state, 'unknown', 'an unrecognized stored state surfaces as A2A unknown, never invented');
});

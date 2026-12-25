// Batch W (2026-10-02 fix plan), $0 code part: saved brand voice per project + the claims register
// (data/facts.json) in the AI Article Generator (E90). Claude is faked through content.deps; nothing is sent
// or published.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const content = await import('../src/tools/content.js');
const voice = await import('../src/engines/brand-voice.js');

const realClaude = content.deps.claude;
before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { content.deps.claude = realClaude; const { closePool } = await import('../src/db.js'); await closePool(); });

const FACTS = { phones: ['555-010-0100'], licences: [{ number: '900100', kind: 'real_estate', label: 'KY real estate licence', domains: ['acmeproperty.example'] }], domains: ['acmeproperty.example', 'acmeroofing.example'], mustAppear: [] };

test('claims register prompt and claims check flag everything outside data/facts.json', () => {
  // BUG-006: the real estate licence is never offered to the roofing site; it is for acmeproperty.example only.
  const reg = voice.claimsRegister({ domain: 'acmeroofing.example' }, FACTS);
  assert.deepEqual(reg, { phones: ['555-010-0100'], licences: [], licenceText: [], statements: [], roofing: true, website: 'acmeroofing.example' });
  assert.match(voice.registerPrompt(reg), /only contact and credential facts you may state are phone 555-010-0100; website acmeroofing.example/);
  const mgr = voice.claimsRegister({ domain: 'acmeproperty.example' }, FACTS);
  assert.deepEqual(mgr.licences, ['900100']);
  assert.match(voice.registerPrompt(mgr), /KY real estate licence 900100 \(state it only as exactly that licence/);
  const draft = 'Call (555) 010-0100 or 606-555-0199. Visit acmeroofing.example or roofdeals.net. Serving Richmond since 1998 with 25 years of experience, rated 4.9 stars, save 20% for $199. [confirm: warranty length]';
  const cc = voice.claimsCheck(draft, reg, FACTS);
  const kinds = cc.flags.map((f) => f.kind);
  assert.deepEqual(cc.flags.filter((f) => f.kind === 'phone not in register').map((f) => f.text.replace(/\D/g, '')), ['6065550199']);
  assert.deepEqual(cc.flags.filter((f) => f.kind === 'domain not in register').map((f) => f.text), ['roofdeals.net']);
  for (const k of ['year founded: confirm', 'years in business: confirm', 'percentage: confirm', 'price: confirm', 'rating / review count: confirm']) assert.ok(kinds.includes(k), k);
  assert.equal(cc.placeholders, 1);
  assert.deepEqual(voice.claimsCheck('Call 555-010-0100 at acmeroofing.example.', reg, FACTS).flags, []);
});

test('Article Generator: saves the brand voice, sends it with the register, and checks the draft', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-w", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874)', [ws.insertId]);
  let project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const workspace = { id: ws.insertId, plan: 'internal' };
  const tool = getTool('content/article-generator');
  const saved = await tool.handler({ workspace, project, input: { keyword: '', location: 1017874 }, req: { query: { action: 'save-voice', voice: 'Straight talk from a local roofer.  No hype.' } } });
  assert.equal(saved.flash, 'Brand voice saved for this project.');
  project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  assert.equal(voice.voiceOf(project), 'Straight talk from a local roofer. No hype.');
  const sent = [];
  content.deps.claude = async (args) => { sent.push(args); return { text: '# Roof repair in Richmond\n\nCall 606-555-0199 today. We have served Richmond since 2001.', model: 'fake', usage: { input: 10, output: 20 }, truncated: false }; };
  const vm = await tool.handler({ workspace, project, input: { keyword: 'roof repair richmond', location: 1017874, run: true }, req: { query: {} } });
  assert.equal(sent.length, 1);
  assert.match(sent[0].system, /Tone: Straight talk from a local roofer\. No hype\./, 'saved voice is the tone when the form leaves it blank');
  assert.match(sent[0].system, /Claims register: the only contact and credential facts you may state are phone 555-010-0100/);
  const check = vm.tables.find((t) => /Claims check/.test(t.title));
  assert.ok(check);
  assert.deepEqual(check.rows.map((r) => r.kind), ['phone not in register', 'year founded: confirm']);
  assert.equal(vm.claims.flags.length, 2);
  const doc = await one('SELECT kind FROM content_docs WHERE workspace_id = ? ORDER BY id DESC LIMIT 1', [workspace.id]);
  assert.equal(doc.kind, 'draft', 'saved as a draft; nothing published');
});

// FACT-KY (Marcos, 2026-10-05): Kentucky issues no state roofing contractor licence. The KY roofing writer may say so;
// 900100 stays the realty licence (acmeproperty.example only) and never reaches a roofing prompt.
test('FACT-KY: the CRR prompt offers the KY statement and never 900100; MGR still gets 900100; the gate blocks it on CRR', async () => {
  const { prePublishQA, loadFacts } = await import('../src/harvest/qa.js');
  const facts = loadFacts(); // the real data/facts.json
  const lic = facts.licenceRecords.find((l) => l.number === '900100');
  assert.equal(lic.kind, 'real_estate');
  assert.deepEqual(lic.domains, ['acmeproperty.example']);
  const crr = { name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017874 };
  const crrPrompt = voice.registerPrompt(voice.claimsRegister(crr, facts));
  assert.match(crrPrompt, /Kentucky issues no state roofing contractor licence\./);
  assert.match(crrPrompt, /never write a licence number and never call the business a licensed roofer/);
  assert.doesNotMatch(crrPrompt, /900100/);
  // Region from the location name or settings works too; a non-KY roofer does not get the KY statement.
  assert.match(voice.registerPrompt(voice.claimsRegister({ domain: 'acmeroofing.example', location_name: 'Lexington,Kentucky,United States' }, facts)), /Kentucky issues no state/);
  assert.doesNotMatch(voice.registerPrompt(voice.claimsRegister({ domain: 'acmeroofing.example', settings: { state: 'OH' } }, facts)), /Kentucky issues/);
  const mgr = { name: 'Acme Property Group', domain: 'acmeproperty.example', location_code: 1017874 };
  const mgrPrompt = voice.registerPrompt(voice.claimsRegister(mgr, facts));
  assert.match(mgrPrompt, /KY real estate licence 900100/);
  assert.doesNotMatch(mgrPrompt, /roofing contractor licence/, 'a realty project does not get the roofing statement');
  // The publish gate, told the project, blocks the realty number on the roofing site.
  const crrGate = prePublishQA({ channel: 'facebook', text: 'Kentucky requires a roofing licence. Ours is 900100.', mediaUrl: 'https://x.test/a.jpg' }, { project: crr, siblings: [] });
  assert.ok(crrGate.failing.includes('PQ-03'), 'CRR: 900100 blocked');
  const crrGate2 = prePublishQA({ channel: 'facebook', text: 'License No. 900100.', mediaUrl: 'https://x.test/a.jpg' }, { project: crr, siblings: [] });
  assert.ok(crrGate2.failing.includes('PQ-03'));
  const mgrGate = prePublishQA({ channel: 'facebook', text: 'License No. 900100.', mediaUrl: 'https://x.test/a.jpg' }, { project: mgr, siblings: [] });
  assert.ok(!mgrGate.failing.includes('PQ-03'), 'MGR: its own licence passes');
  // The writer's own check flags it on CRR as well.
  const flags = voice.claimsCheck('Ours is 900100.', voice.claimsRegister(crr, facts), facts).flags.map((f) => f.kind);
  assert.ok(flags.includes('licence not in register'));
});

test('FACT-KY: the Article Generator sends the KY statement to the CRR writer and no 900100', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-k", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874)', [ws.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const sent = [];
  content.deps.claude = async (args) => { sent.push(args); return { text: '# Roof repair\n\nCall 555-010-0100.', model: 'fake', usage: { input: 1, output: 1 }, truncated: false }; };
  await getTool('content/article-generator').handler({ workspace: { id: ws.insertId, plan: 'internal' }, project, input: { keyword: 'roof repair richmond', location: 1017874, run: true }, req: { query: {} } });
  assert.equal(sent.length, 1);
  assert.match(sent[0].system, /Kentucky issues no state roofing contractor licence/);
  assert.doesNotMatch(`${sent[0].system}\n${sent[0].user || ''}`, /900100/);
});

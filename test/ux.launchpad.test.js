// UX reskin step 5 (docs/ux/UX-DESIGN-GUIDE.md section 7): Launchpad laid out like the GHL setup guide. Progress
// bar on top, guide groups on the left (ring + "N of M steps done"), an accordion of steps on the right with a
// Done / To do status, the first unfinished step open, and a note when a whole group is done.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/crm/${tool}?format=json&project=${p.insertId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { projectId: p.insertId, b, must };
}

test('launchpad: progress card, group list with rings, step accordion with status, first open step', async () => {
  const a = await tenant('lp@example.com');
  const page = await a.b.get(`/crm/launchpad?project=${a.projectId}`);
  assert.equal(page.statusCode, 200);
  const b = page.body;
  assert.match(b, /<section class="lp-top" aria-label="Setup progress">/);
  assert.match(b, /role="progressbar" aria-label="Setup progress" aria-valuenow="\d+"/);
  // Left: the three guide groups with a ring and a done count; the first unfinished group is active.
  const groups = [...b.matchAll(/<span class="lp-group-text"><strong>([^<]+)<\/strong><span class="note">(\d+) of (\d+) steps done<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(groups, ['Foundational setup', 'Sales &amp; conversations', 'Website &amp; monetization']);
  assert.match(b, /<a class="active" href="\/crm\/launchpad\?project=\d+&group=foundation" aria-current=page><span class="lp-ring"/);
  // Right: the group's steps; "Add a project" is done (a project exists), the next step is open and To do.
  assert.match(b, /<header class="lp-steps-head">\s*<h3>Foundational setup<\/h3>\s*<span class="count-pill">1\/6 done<\/span>/);
  assert.match(b, /<details class="lp-step done" >\s*<summary>\s*<span class="lp-check" aria-hidden="true">✓<\/span>\s*<span class="lp-step-title">Add a project for each brand<\/span>\s*<span class="lp-status is-done">Done<\/span>/);
  assert.match(b, /<details class="lp-step " open>\s*<summary>\s*<span class="lp-check" aria-hidden="true">2<\/span>\s*<span class="lp-step-title">Connect Search Console and GA4<\/span>\s*<span class="lp-status ">To do<\/span>/);
  assert.equal((b.match(/<details class="lp-step[^"]*" open>/g) || []).length, 1, 'one step open at a time');
  assert.doesNotMatch(b, /lp-all-done/);
  // The steps the guide asks for are all there (connect Google, project, audit, rank check, GHL, contacts).
  for (const t of ['Connect Search Console and GA4', 'Run the first site audit', 'Run the first rank check', 'Connect GoHighLevel', 'Import or add contacts']) assert.ok(b.includes(t), t);
});

test('launchpad: a finished group says so and opens no step', async () => {
  const a = await tenant('lp2@example.com');
  // Finish the whole "Website & monetization" group with real records.
  const stages = (await (await a.b.get(`/crm/opportunities?format=json&project=${a.projectId}`)).json()).extra.stages;
  await a.must('forms', { action: 'create', title: 'Quote', stage_id: stages[0].id });
  await a.must('trigger-links', { action: 'save-link', name: 'Promo', target_url: 'https://example.com/promo' });
  await a.must('payments', { action: 'save-product', name: 'Inspection', price: '99', unit: 'each' });
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing' });
  const vm = await (await a.b.get(`/crm/launchpad?format=json&project=${a.projectId}&group=website`)).json();
  const web = vm.extra.groups.find((g) => g.key === 'website');
  assert.equal(web.done, web.total, `website steps: ${JSON.stringify(web.steps.map((s) => [s.key, s.done]))}`);
  const b = (await a.b.get(`/crm/launchpad?project=${a.projectId}&group=website`)).body;
  assert.match(b, /<p class="lp-all-done">Every step in this group is done\./);
  assert.doesNotMatch(b, /<details class="lp-step[^"]*" open>/);
  assert.match(b, /class="complete" href="\/crm\/launchpad\?project=\d+&group=website"|class="active complete" href="\/crm\/launchpad\?project=\d+&group=website"/);
});

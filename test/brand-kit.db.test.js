// DB tests for the Brand Kit (Dec 20, 2026): draft-not-applied, extraction
// conflict (D2), approval write-through, MCP draft-only enforcement, isolation,
// and the Brand section in both shells. Run:
// node --test test/brand-kit.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

process.env.BRAND_KIT = '1';
process.env.ROS_FULL_SUITE = '1';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool } = await import('../src/db.js');
const bk = await import('../src/brand-kit.js');

let app;
before(async () => { await resetTables(); config.brandKit = true; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

const client = (wid, uid) => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 360000 }) });
async function office(tag) {
  const owner = await createWorkspaceWithOwner({ email: tag + '@example.org', password: 'test-brandkit-only!', workspaceName: tag, plan: 'free' });
  const pid = Number((await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)', [owner.workspaceId, tag + ' Co', 'example-' + tag + '.com', 'crr'])).insertId);
  const pid2 = Number((await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)', [owner.workspaceId, tag + ' Other', '', 'default'])).insertId);
  return { ...owner, pid, pid2, ...client(owner.workspaceId, owner.userId) };
}
const scope = (o, pid = o.pid) => ({ workspaceId: o.workspaceId, projectId: pid, userId: o.userId });

const CRR_HTML = `<html><head><link rel="stylesheet" href="https://acmeroofing.example/site.css"><link rel="icon" href="/favicon-512.png"></head><body><img src="/wp-content/uploads/crr-logo-reversed-on-charcoal.png"></body></html>`;
const CRR_CSS = `:root{--ink:#1E2A32;--accent:#E5541B;--paper:#F2F5F6;--display:'Archivo Condensed';--body:'Public Sans';--utility:'Archivo';}`;
const fetcher = async (url) => ({ ok: true, status: 200, text: async () => (String(url).endsWith('.css') ? CRR_CSS : CRR_HTML) });

test('extraction reproduces the section 3 conflict, lands as draft, nothing auto-applied', async () => {
  const o = await office('extract');
  const r = await bk.proposeExtraction(scope(o), 'https://acmeroofing.example/', { fetcher });
  assert.equal(r.draft.status, 'draft');
  // Extracted website palette is charcoal/orange; existing document palette is
  // the crr brand_key navy/amber, so both fields conflict (D2).
  const fields = r.conflicts.map((c) => c.field);
  assert.ok(fields.includes('primary'), 'primary conflict flagged');
  assert.ok(fields.includes('accent'), 'accent conflict flagged');
  assert.equal(r.extracted.primary, '#1e2a32');
  assert.equal(r.extracted.accent, '#e5541b');
  // Pre-selected: the EXISTING document palette stays in the draft.
  assert.equal(r.draft.primary, '#0f2942');
  assert.equal(r.draft.accent, '#d97706');
  assert.equal(r.draft.font_heading, 'Archivo Condensed');
  assert.equal(r.draft.provenance.primary.source, 'website:https://acmeroofing.example/');
  // Nothing applied: no approved kit, resolver still fallback, KV untouched.
  const kits = await bk.getKits(scope(o));
  assert.equal(kits.approved, null);
  const resolved = await bk.brandKitFor(o.workspaceId, o.pid);
  assert.equal(resolved.source, 'fallback');
  const kv = await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [o.workspaceId, 'branding.color.project.' + o.pid]);
  assert.equal(kv, null);
});

test('approve: MCP draft-only enforcement, then write-through to KV, board, voice', async () => {
  const o = await office('approve');
  await bk.saveDraft(scope(o), { primary: '#123abc', accent: '#c2410c', background: '#ffffff', surface: '#f8fafc', text: '#0f172a', logo_light_bg: 'https://example.com/logo.png', voice: 'Plain and direct.' });
  // A caller without owner/admin approval rights can never approve (D6).
  await assert.rejects(() => bk.approveKit(scope(o), { canApprove: false }), /Only an owner or admin can approve/);
  assert.equal((await bk.getKits(scope(o))).approved, null);
  const r = await bk.approveKit(scope(o), { canApprove: true });
  assert.equal(r.kit.status, 'approved');
  assert.ok(r.kit.approved_by);
  // Write-through: project KV branding keys.
  const color = await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [o.workspaceId, 'branding.color.project.' + o.pid]);
  assert.equal(color.v, '#123abc');
  const logo = await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [o.workspaceId, 'branding.logo.project.' + o.pid]);
  assert.equal(logo.v, 'https://example.com/logo.png');
  // Write-through: default Brand Board + brand voice seed.
  const board = await one("SELECT * FROM crm_brand_boards WHERE workspace_id=? AND project_id=? AND is_default=1 AND status='active'", [o.workspaceId, o.pid]);
  assert.ok(board);
  assert.equal(JSON.parse(board.colors).primary, '#123abc');
  const proj = await one('SELECT settings FROM projects WHERE workspace_id=? AND id=?', [o.workspaceId, o.pid]);
  const settings = typeof proj.settings === 'string' ? JSON.parse(proj.settings || '{}') : (proj.settings || {});
  assert.equal(settings.brand_voice, 'Plain and direct.');
  // Resolver now reads the kit.
  const resolved = await bk.brandKitFor(o.workspaceId, o.pid);
  assert.equal(resolved.source, 'kit');
  assert.equal(resolved.primary, '#123abc');
});

test('isolation: project A kit changes nothing for project B; edits to approved kit draft-version (D5)', async () => {
  const o = await office('isolate');
  await bk.saveDraft(scope(o), { primary: '#aa0000', logo_light_bg: 'https://example.com/a.png' });
  await bk.approveKit(scope(o), { canApprove: true });
  const b = await bk.brandKitFor(o.workspaceId, o.pid2);
  assert.equal(b.source, 'fallback');
  assert.notEqual(b.primary, '#aa0000');
  // Editing the approved kit creates a new draft; the live kit is unchanged.
  await bk.saveDraft(scope(o), { primary: '#00aa00' });
  const kits = await bk.getKits(scope(o));
  assert.equal(kits.approved.primary, '#aa0000');
  assert.equal(kits.draft.primary, '#00aa00');
  assert.ok(kits.draft.version > kits.approved.version);
  // Logo swap saves directly on the approved kit.
  const swapped = await bk.swapLogo(scope(o), { logo_light_bg: 'https://example.com/a2.png' });
  assert.equal(swapped.logo_light_bg, 'https://example.com/a2.png');
  assert.equal(swapped.status, 'approved');
});

test('brand section renders in both shells and the wizard brand step is reachable + skippable', async () => {
  const o = await office('shells');
  for (const base of ['/settings/brand', '/ros/settings/brand']) {
    const res = await o.get(base + '?project=' + o.pid);
    assert.equal(res.statusCode, 200, base);
    const $ = load(res.body);
    assert.match($.text(), /Brand kit/);
    assert.match($.text(), /Proposal cover preview/);
    assert.match($.text(), /Invoice/);
  }
  // Wizard: brand step exists at position 5 (after services), saves a draft, skips cleanly.
  const { WIZARD_STEPS, STEP_KEYS } = await import('../src/saas/onboarding-wizard.js');
  assert.equal(WIZARD_STEPS.length, 8);
  assert.equal(STEP_KEYS[4], 'brand');
  const b = client(o.workspaceId, o.userId);
  const page = await b.get('/setup/brand?project=' + o.pid);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Import from my website/);
  const save = await b.post('/setup/brand?project=' + o.pid, { action: 'save', project: String(o.pid), revision: 'pending', primary: '#0f2942', accent: '#d97706' });
  assert.equal(save.statusCode, 303);
  const kits = await bk.getKits(scope(o));
  assert.ok(kits.draft, 'wizard save created a draft kit');
  assert.equal(kits.approved, null, 'wizard never approves');
  const wizNow = await (await import('../src/saas/onboarding-wizard.js')).getWizard(scope(o));
  const skip = await b.post('/ros/setup/brand?project=' + o.pid, { action: 'skip', project: String(o.pid), revision: wizNow.steps.brand.at || 'pending' });
  assert.equal(skip.statusCode, 303);
});

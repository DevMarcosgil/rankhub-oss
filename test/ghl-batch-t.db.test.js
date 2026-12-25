// test/ghl-batch-t.db.test.js - GHL Batch T (20 phone/ads rows) against MariaDB. Every Batch T flag defaults off;
// tests turn flags on by writing config.crm directly, like the other flag suites. Nothing here sends: no provider
// is configured, the only platform calls go through stubbed http, and every object stays a draft or PAUSED.
// Run one file at a time: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const ok = await (await import('./helpers.js')).dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const ads = await import('../src/ads/manager.js');
const templates = await import('../src/ads/templates.js');
const audiences = await import('../src/ads/audiences.js');
const preview = await import('../src/ads/preview.js');
const pixel = await import('../src/ads/pixel.js');
const leadSync = await import('../src/ads/lead-sync.js');
const brandProfile = await import('../src/crm/phone/brand-profile.js');
const bundles = await import('../src/crm/phone/bundles.js');
const loa = await import('../src/crm/phone/loa.js');
const ports = await import('../src/crm/phone/w25.js');
const snapshots = await import('../src/agency/snapshots.js');
const { resetTables } = await import('./helpers.js');

const FLAGS = ['adsCustomValues', 'adsClone', 'adsTemplates', 'adsAudiences', 'adsEditLive', 'adsApi', 'adsPreviewLinks', 'adsLeadSync', 'adsPixel', 'adsRunAsAd', 'a2pBrandProfile', 'portLoaPdf', 'phoneBundles'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; await closePool(); });
beforeEach(async () => { for (const f of FLAGS) config.crm[f] = false; await resetTables(); });
const on = (...fs) => { for (const f of fs) config.crm[f] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' } };
}
const metaSpec = (over = {}) => ({ name: 'Roofs', objective: 'OUTCOME_TRAFFIC', adsets: [{ name: 'S1', daily_budget_cents: 1500, targeting: { countries: ['US'] }, ads: [{ name: 'A1', message: 'Roof repair, done right', headline: 'Free inspection', link: 'https://example.com/', cta: 'GET_QUOTE' }] }], ...over });
const is404 = (e) => e.crm === true && e.statusCode === 404;

// ---------- the flags themselves ----------
test('all Batch T flags default off', async () => {
  for (const f of FLAGS) assert.equal(config.crm[f], false, `${f} must default off`);
});

// ---------- GHL-327 templates + D-A5-035 clone ----------
test('GHL-327 templates: flag off refuses; on, a template starts a clean draft', async () => {
  const t = await tenant('tpl@example.com');
  const draft = await ads.saveDraft(t.scope, 'meta', metaSpec());
  await assert.rejects(() => templates.saveTemplate(t.scope, { name: 'T1', campaign_id: draft.id }), is404);
  on('adsTemplates');
  const tpl = await templates.saveTemplate(t.scope, { name: 'T1', campaign_id: draft.id });
  assert.equal((await templates.listTemplates(t.scope)).length, 1);
  const started = await templates.draftFromTemplate(t.scope, tpl.id, { name: 'From template' });
  const c = await ads.read(t.scope, started.id);
  assert.equal(c.status, 'draft');
  assert.equal(c.external_ids, null);
  assert.equal(c.name, 'From template');
  await templates.removeTemplate(t.scope, tpl.id);
  assert.equal((await templates.listTemplates(t.scope)).length, 0);
});

test('D-A5-035 clone: a submitted campaign clones into a draft with no external ids', async () => {
  const t = await tenant('clone@example.com');
  const draft = await ads.saveDraft(t.scope, 'meta', metaSpec());
  await assert.rejects(() => ads.cloneCampaign(t.scope, draft.id), is404);
  await q('UPDATE ad_campaigns SET status="submitted", external_ids=? WHERE id=?', [JSON.stringify({ campaign: '123' }), draft.id]);
  on('adsClone');
  const c = await ads.cloneCampaign(t.scope, draft.id);
  const copy = await ads.read(t.scope, c.id);
  assert.equal(copy.status, 'draft');
  assert.equal(copy.external_ids, null);
  assert.match(copy.name, /copy$/);
});

// ---------- D-A5-034 custom values at submit ----------
test('D-A5-034 custom values: an unknown token blocks the submit; a known one resolves and reaches the credential check', async () => {
  const t = await tenant('cv@example.com');
  on('adsCustomValues');
  await depth.saveCustomValue(t.scope, { label: 'City', value_key: 'city', value_text: 'Lexington' });
  const bad = await ads.saveDraft(t.scope, 'meta', metaSpec({ adsets: [{ name: 'S1', daily_budget_cents: 1500, targeting: { countries: ['US'] }, ads: [{ name: 'A1', message: 'Roofs in {{custom.town}}', link: 'https://example.com/', cta: 'LEARN_MORE' }] }] }));
  await assert.rejects(() => ads.submitCampaign(t.scope, bad.id), /custom values that are not set/);
  const good = await ads.saveDraft(t.scope, 'meta', metaSpec({ adsets: [{ name: 'S1', daily_budget_cents: 1500, targeting: { countries: ['US'] }, ads: [{ name: 'A1', message: 'Roofs in {{custom.city}}', link: 'https://example.com/', cta: 'LEARN_MORE' }] }] }));
  // Resolution passes, the publish gate passes, and the run stops at the missing Meta credential - the honest end.
  await assert.rejects(() => ads.submitCampaign(t.scope, good.id), (e) => e.code === 'needs_credentials');
  const off = await ads.saveDraft(t.scope, 'meta', metaSpec());
  config.crm.adsCustomValues = false;
  await assert.rejects(() => ads.submitCampaign(t.scope, off.id), (e) => e.code === 'needs_credentials'); // flag off: no resolution step at all
});

// ---------- D-A5-037 edit live (stubbed http) ----------
test('D-A5-037 edit live: only the changed objects are called, the stored spec moves, activation is refused', async () => {
  const t = await tenant('edit@example.com');
  const draft = await ads.saveDraft(t.scope, 'meta', metaSpec());
  await q('UPDATE ad_campaigns SET status="submitted", external_ids=? WHERE id=?', [JSON.stringify({ campaign: 'C1', adset0: 'S1', creative0_0: 'CR1', ad0_0: 'AD1' }), draft.id]);
  const calls = [];
  const http = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => (url.includes('adcreatives') ? { id: 'CR2' } : { success: true }) }; };
  await assert.rejects(() => ads.editSubmitted(t.scope, draft.id, {}, { http, confirm: true }), is404);
  on('adsEditLive');
  await assert.rejects(() => ads.editSubmitted(t.scope, draft.id, {}, { http }), /confirm/);
  const changed = metaSpec(); changed.adsets[0].daily_budget_cents = 3000; changed.adsets[0].ads[0].message = 'New message';
  // editSubmitted checks the Meta credential before it calls out (same as submitCampaign): stub one in env,
  // like social.w2.pure does, so the stubbed http above is what actually gets exercised. Removed in finally.
  process.env.ADS_META_TOKEN = 'stub-token'; process.env.ADS_META_ACCOUNT = '123456789'; process.env.ADS_META_PAGE = '987654321';
  let r;
  try { r = await ads.editSubmitted(t.scope, draft.id, { spec: changed }, { http, confirm: true }); }
  finally { delete process.env.ADS_META_TOKEN; delete process.env.ADS_META_ACCOUNT; delete process.env.ADS_META_PAGE; }
  assert.deepEqual(r.updated.sort(), ['ad0_0', 'adset0']);
  assert.equal(r.calls, 3); // adset update + new creative + ad repoint
  assert.ok(calls.some((c) => c.url.endsWith('/S1') && c.body.daily_budget === 3000));
  assert.ok(calls.some((c) => c.url.endsWith('/AD1') && c.body.creative.creative_id === 'CR2'));
  const stored = await ads.read(t.scope, draft.id);
  assert.equal(stored.spec.adsets[0].daily_budget_cents, 3000);
  assert.equal(stored.spec.adsets[0].ads[0].message, 'New message');
  await assert.rejects(() => ads.editSubmitted(t.scope, draft.id, { status: 'ACTIVE' }, { http, confirm: true }), /can only be paused/);
  const noop = await ads.editSubmitted(t.scope, draft.id, {}, { http, confirm: true });
  assert.equal(noop.calls, 0);
});

// ---------- D-A5-040 run as ad ----------
test('D-A5-040 run as ad: a post becomes a traffic draft; empty text is refused', async () => {
  const t = await tenant('runad@example.com');
  await assert.rejects(() => ads.draftFromPost(t.scope, { text: 'Hello' }), is404);
  on('adsRunAsAd');
  const d = await ads.draftFromPost(t.scope, { text: 'New roof in Richmond', image_url: 'https://example.com/x.jpg', link: 'https://example.com/' });
  const c = await ads.read(t.scope, d.id);
  assert.equal(c.spec.objective, 'OUTCOME_TRAFFIC');
  assert.equal(c.spec.adsets[0].ads[0].message, 'New roof in Richmond');
  await assert.rejects(() => ads.draftFromPost(t.scope, { text: '  ' }), /no text/);
});

// ---------- D-A5-043 preview links ----------
test('D-A5-043 preview links: a live token reads the campaign; revoke kills it', async () => {
  const t = await tenant('prev@example.com');
  const draft = await ads.saveDraft(t.scope, 'meta', metaSpec());
  await assert.rejects(() => preview.createPreviewLink(t.scope, draft.id), is404);
  on('adsPreviewLinks');
  const link = await preview.createPreviewLink(t.scope, draft.id, { days: 7 });
  const info = await preview.previewForToken(link.token);
  assert.equal(info.name, 'Roofs');
  assert.equal(info.spec.adsets[0].ads[0].message, 'Roof repair, done right');
  assert.equal(await preview.previewForToken('not-a-token'), null);
  await preview.revokePreviewLink(t.scope, link.id);
  assert.equal(await preview.previewForToken(link.token), null);
});

// ---------- D-A5-048/112 pixels ----------
test('D-A5-048 pixels: ids are digits-only; without a credential a create stays local and says so', async () => {
  const t = await tenant('pixel@example.com');
  await assert.rejects(() => pixel.savePixel(t.scope, { name: 'Main', pixel_id: '1234567890' }), is404);
  on('adsPixel');
  await assert.rejects(() => pixel.savePixel(t.scope, { name: 'Main', pixel_id: 'abc' }), /digits only/);
  const saved = await pixel.savePixel(t.scope, { name: 'Main', pixel_id: '1234567890' });
  assert.equal(saved.status, 'local');
  assert.equal(await pixel.projectPixel(t.scope), '1234567890');
  const made = await pixel.createPixel(t.scope, { name: 'Second' });
  assert.equal(made.status, 'local');
  assert.match(made.note, /connect Meta/);
  assert.equal((await pixel.listPixels(t.scope)).length, 2);
});

// ---------- D-A5-033 audiences ----------
test('D-A5-033 audiences: a smart list becomes a hashed audience; lookalike and upload states follow', async () => {
  const t = await tenant('aud@example.com');
  await tx((db) => createContact(db, t.scope, { name: 'Ann', email: 'ann@example.com', phone: '5025550123' }));
  await tx((db) => createContact(db, t.scope, { name: 'Bob', email: 'bob@example.com', phone: '' }));
  await tx((db) => createContact(db, t.scope, { name: 'No Reach', email: '', phone: '' }));
  const list = await depth.saveSmartList(t.scope, { name: 'Everyone', filters: {} });
  await assert.rejects(() => audiences.buildFromSmartList(t.scope, { name: 'A1', smart_list_id: list.id }), is404);
  on('adsAudiences');
  const a = await audiences.buildFromSmartList(t.scope, { name: 'A1', smart_list_id: list.id });
  assert.equal(a.contacts, 3);
  assert.equal(a.members, 3); // ann email + ann phone + bob email, deduped hashes
  const look = await audiences.buildLookalike(t.scope, { name: 'A1 lookalike', audience_id: a.id, ratio_pct: 2 });
  assert.equal(look.ratio_pct, 2);
  await audiences.markUploaded(t.scope, a.id, { external_id: '987654', matched_count: 250 });
  const rows = await audiences.listAudiences(t.scope);
  const first = rows.find((r) => Number(r.id) === Number(a.id));
  assert.equal(first.status, 'ready');
  assert.equal(first.external_id, '987654');
  // The hashed members themselves are never stored on the record.
  assert.ok(!JSON.stringify(rows).includes('ann@example.com'));
});

// ---------- D-A5-050 lead sync ----------
test('D-A5-050 lead sync: mapping lands custom fields on the contact, the log is idempotent, unknowns are skipped with a reason', async () => {
  const t = await tenant('leads@example.com');
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?, 'contact', 'city', 'City', 'text')", [t.workspaceId, t.projectId]);
  await assert.rejects(() => leadSync.saveFormMap(t.scope, { form_id: 'F1', mapping: { city: 'city' } }), is404);
  on('adsLeadSync');
  await leadSync.saveFormMap(t.scope, { form_id: 'F1', mapping: { city: 'city', zip: 'zip_code' } });
  const lead = { id: 'L1', formId: 'F1', adId: 'AD9', fields: { full_name: 'Lee Lead', email: 'lee@example.com', phone_number: '5025559999', city: 'Berea', zip: '40403' } };
  const r = await leadSync.importLead(t.scope, lead);
  assert.equal(r, 'imported');
  const contact = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=?', [t.workspaceId, t.projectId, 'lee@example.com']);
  assert.ok(contact);
  const val = await one('SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND f.field_key=?', [contact.id, 'city']);
  assert.equal(val.value_text, 'Berea');
  const log = await leadSync.listLeadLog(t.scope);
  assert.equal(log.length, 1);
  assert.equal(log[0].status, 'imported');
  assert.match(log[0].reason, /zip_code \(no such custom field\)/);
  assert.equal(await leadSync.leadSeen(t.scope, 'L1'), true);
  const dupe = await leadSync.importLead(t.scope, lead); // a second import of the same lead keeps one log row
  assert.equal(dupe, 'imported');
  assert.equal((await leadSync.listLeadLog(t.scope)).length, 1);
  const empty = await leadSync.importLead(t.scope, { id: 'L2', formId: 'F1', fields: { full_name: 'Nobody' } });
  assert.equal(empty, 'skipped');
});

// ---------- D-A5-047 snapshots ----------
test('D-A5-047 snapshots: the ads section carries specs only and loads as drafts', async () => {
  const t = await tenant('snap@example.com');
  const t2 = await tenant('snap2@example.com');
  const draft = await ads.saveDraft(t.scope, 'meta', metaSpec());
  await q('UPDATE ad_campaigns SET status="submitted", external_ids=? WHERE id=?', [JSON.stringify({ campaign: '555' }), draft.id]);
  const built = await snapshots.buildPayload(t.workspaceId, t.projectId, ['ads']);
  const rows = built.payload.sections.ads.ad_campaigns;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].external_ids, undefined);
  assert.equal(rows[0].status, undefined);
  assert.ok(!JSON.stringify(built.payload.sections).includes('555'));
  const applied = await snapshots.applyPayload(built.payload, { workspaceId: t2.workspaceId, projectId: t2.projectId, sections: ['ads'] });
  assert.equal(applied.created.ad_campaigns, 1);
  const loaded = await ads.list(t2.scope);
  assert.equal(loaded[0].status, 'draft');
});

// ---------- GHL-761 brand profile ----------
test('GHL-761 brand profile: readiness follows the facts; the tax id is sealed and never read back', async () => {
  const t = await tenant('brand@example.com');
  await assert.rejects(() => brandProfile.saveBrandProfile(t.scope, { legal_name: 'X' }), is404);
  on('a2pBrandProfile');
  const part = await brandProfile.saveBrandProfile(t.scope, { legal_name: 'Acme Roofing LLC', entity_type: 'llc' });
  assert.equal(part.status, 'draft');
  assert.ok(part.readiness.missing.includes('Tax id (EIN)'));
  const full = await brandProfile.saveBrandProfile(t.scope, { vertical: 'Roofing', website: 'https://acmeroofing.example', street: '1 Main St', city: 'Richmond', region: 'KY', postal: '40475', contact_name: 'Workspace Owner', contact_email: 'a@b.com', contact_phone: '8595550123', tax_id: '12-3456789' });
  assert.equal(full.status, 'ready');
  assert.deepEqual(full.readiness.missing, []);
  const row = await one('SELECT tax_id_sealed, tax_id_last2 FROM crm_a2p_brand_profiles WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.equal(row.tax_id_last2, '89');
  assert.ok(!String(row.tax_id_sealed).includes('3456789'));
  const read = await brandProfile.readBrandProfile(t.scope);
  assert.equal(read.profile.tax_id_on_file, true);
  assert.equal(read.profile.tax_id_sealed, undefined);
  assert.equal(read.readiness.ready, true);
});

// ---------- GHL-775 bundles ----------
test('GHL-775 bundles: addresses and bundles save, list and delete; a used address cannot be deleted', async () => {
  const t = await tenant('bundles@example.com');
  await assert.rejects(() => bundles.saveAddress(t.scope, { name: 'HQ', country: 'GB' }), is404);
  on('phoneBundles');
  const addr = await bundles.saveAddress(t.scope, { name: 'London HQ', street: '1 High St', city: 'London', postal: 'SW1A 1AA', country: 'GB', status: 'approved', provider_sid: 'AD123' });
  const bun = await bundles.saveBundle(t.scope, { name: 'UK business', country: 'GB', end_user_type: 'business', address_id: addr.id, requirements_note: 'Companies House extract' });
  assert.equal(bun.address_id, addr.id);
  const list = await bundles.listBundles(t.scope);
  assert.equal(list.length, 1);
  assert.equal(list[0].address_name, 'London HQ');
  await assert.rejects(() => bundles.removeAddress(t.scope, addr.id), /still uses this address/);
  await bundles.removeBundle(t.scope, bun.id);
  await bundles.removeAddress(t.scope, addr.id);
  assert.equal((await bundles.listAddresses(t.scope)).length, 0);
});

// ---------- GHL-773 LOA PDF ----------
test('GHL-773 LOA: the letter is built from the stored port and never prints the sealed secret', async () => {
  const t = await tenant('loa@example.com');
  const port = await ports.savePort(t.scope, { e164: '(502) 555-0123', current_carrier: 'Old Carrier', account_name: 'Central Roof', service_address: '1 Main St, Richmond KY', account_number: 'ACCT-SECRET-1', pin: '9876', loa_name: 'Workspace Owner' });
  await assert.rejects(() => loa.loaForPort(t.scope, port.id), is404);
  on('portLoaPdf');
  const { pdf, filename } = await loa.loaForPort(t.scope, port.id);
  assert.match(filename, /^loa-15025550123\.pdf$/);
  const text = pdf.toString('latin1');
  assert.ok(text.startsWith('%PDF'));
  assert.ok(!text.includes('ACCT-SECRET-1'));
  assert.ok(!text.includes('9876'));
});

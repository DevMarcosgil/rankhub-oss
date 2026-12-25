// Ad Manager records (GHL parity wave 2, lane 13): campaign drafts, lead form drafts, and the explicit submit step.
// A draft never leaves the server on its own. submitCampaign needs an owner/admin (the tool checks), the platform
// credential, and passes the ad text through the publish gate first. Everything it creates at the platform is PAUSED.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';
import * as metaAds from './meta.js';
import * as googleAds from './google.js';
import * as creds from './creds.js';
import * as meta from '../integrations/meta.js';
import * as customValues from './custom-values.js';
import { prePublishQA } from '../harvest/qa.js';
import { qaContextFor } from '../harvest/qa-db.js';

export const PLATFORMS = ['meta', 'google'];

export function validate(platform, input) {
  if (platform === 'meta') return metaAds.validateSpec(input);
  if (platform === 'google') return googleAds.validateSpec(input);
  fail(400, 'Choose meta or google');
}

export async function saveDraft(scope, platform, input, { id = null } = {}) {
  const v = validate(platform, input);
  if (!v.spec.name) fail(400, 'Name the campaign');
  // A draft may be incomplete (it is not sent); only the name is required to keep it. The errors travel with it.
  const spec = JSON.stringify(v.spec);
  if (spec.length > 400000) fail(400, 'This campaign is too large');
  if (id) {
    const r = await q('UPDATE ad_campaigns SET name=?, objective=?, daily_budget_cents=?, spec=?, error=NULL WHERE id=? AND workspace_id=? AND project_id=? AND platform=? AND status="draft"', [v.spec.name, v.spec.objective || '', v.daily_budget_cents || 0, spec, Number(id), scope.workspaceId, scope.projectId, platform]);
    if (!r.affectedRows) fail(404, 'Draft not found, or it was already submitted');
    return { id: Number(id), errors: v.errors };
  }
  const n = Number((await one('SELECT COUNT(*) AS n FROM ad_campaigns WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n >= 100) fail(400, 'Use up to 100 campaigns per project');
  const r = await q('INSERT INTO ad_campaigns (workspace_id, project_id, platform, name, objective, daily_budget_cents, spec, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, platform, v.spec.name, v.spec.objective || '', v.daily_budget_cents || 0, spec, scope.userId ?? null]);
  return { id: r.insertId, errors: v.errors };
}

export async function list(scope) {
  return q('SELECT id, platform, name, objective, daily_budget_cents, status, error, created_at FROM ad_campaigns WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}

export async function read(scope, id) {
  const r = await one('SELECT * FROM ad_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Campaign not found');
  return { ...r, spec: JSON.parse(r.spec), external_ids: r.external_ids ? JSON.parse(r.external_ids) : null };
}

export async function remove(scope, id) {
  const r = await q('DELETE FROM ad_campaigns WHERE id=? AND workspace_id=? AND project_id=? AND status IN ("draft","failed")', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Only a draft can be deleted; a submitted campaign is managed in the ad platform');
  return { id: Number(id) };
}

const adTexts = (platform, spec) => (platform === 'meta'
  ? spec.adsets.flatMap((s) => s.ads.flatMap((a) => [a.message, a.headline]))
  : spec.ad_groups.flatMap((g) => g.ads.flatMap((a) => [...a.headlines, ...a.descriptions]))).filter(Boolean);

/**
 * Sends a draft to the platform, PAUSED. Refused when the spec has errors, when the ad text fails the publish gate
 * (brand rules, claims, phone numbers) or when the credential is missing. Returns { ids }. The campaign is not turned on.
 */
export async function submitCampaign(scope, id, { http, verified = false } = {}) {
  const c = await read(scope, id);
  if (c.status !== 'draft' && c.status !== 'failed') fail(409, 'This campaign was already submitted');
  let rawSpec = c.spec;
  if (customValues.customValuesOn()) rawSpec = (await customValues.resolveForProject(scope, c.spec)).spec; // D-A5-034: resolve at submit; an unknown token blocks here
  const v = validate(c.platform, rawSpec);
  if (v.errors.length) fail(400, `Fix these first: ${v.errors.slice(0, 4).join(' ')}`);
  const ctx = await qaContextFor({ projectId: scope.projectId, workspaceId: scope.workspaceId });
  const gate = prePublishQA({ channel: 'facebook', text: adTexts(c.platform, v.spec).join('\n'), mediaUrl: '', profile: `project:${scope.projectId}`, verified: { claims: !!verified } }, ctx);
  if (!gate.ok) fail(409, `The ad text did not pass the publish gate (${gate.failing.join(', ')}). Fix it, or tick "I verified the numbers" if the claims are checked.`);
  const have = c.platform === 'meta' ? creds.metaCreds() : creds.googleCreds();
  if (!have) throw Object.assign(new Error(`needs ${creds.NEEDS[c.platform].envVar}`), { code: 'needs_credentials', needs: creds.NEEDS[c.platform] });
  try {
    const ids = c.platform === 'meta' ? await metaAds.submit(v.spec, { http }) : await googleAds.submit(v.spec, { http });
    await q('UPDATE ad_campaigns SET status="submitted", external_ids=?, error=NULL WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(ids), c.id, scope.workspaceId, scope.projectId]);
    return { ids };
  } catch (e) {
    if (e.code === 'needs_credentials') throw e;
    await q('UPDATE ad_campaigns SET status="failed", external_ids=?, error=? WHERE id=? AND workspace_id=? AND project_id=?', [e.created ? JSON.stringify(e.created) : null, String(e.message).slice(0, 490), c.id, scope.workspaceId, scope.projectId]);
    throw e;
  }
}

// ---------- lead forms ----------

export async function saveLeadForm(scope, input) {
  const v = metaAds.validateLeadForm(input);
  if (v.errors.length) fail(400, v.errors.join(' '));
  const r = await q('INSERT INTO ad_lead_forms (workspace_id, project_id, name, spec) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, v.spec.name, JSON.stringify(v.spec)]);
  return { id: r.insertId };
}
export async function listLeadForms(scope) {
  return q('SELECT id, name, status, external_id, error, created_at FROM ad_lead_forms WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}
/** Creates the saved form on the connected Facebook Page. The Page token needs the pages_manage_ads permission. */
export async function sendLeadForm(scope, id, { http } = {}) {
  const f = await one('SELECT * FROM ad_lead_forms WHERE id=? AND workspace_id=? AND project_id=? AND status IN ("draft","failed")', [Number(id), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'Form not found, or it was already created');
  if (!meta.isConfigured()) throw Object.assign(new Error('needs META_PAGE_TOKEN, META_PAGE_ID'), { code: 'needs_credentials', needs: meta.needs() });
  try {
    const r = await meta.createLeadForm(JSON.parse(f.spec), { http });
    if (!r.id) throw new Error('Facebook returned no form id');
    await q('UPDATE ad_lead_forms SET status="created", external_id=?, error=NULL WHERE id=? AND workspace_id=? AND project_id=?', [r.id, f.id, scope.workspaceId, scope.projectId]);
    return { id: f.id, externalId: r.id };
  } catch (e) {
    await q('UPDATE ad_lead_forms SET status="failed", error=? WHERE id=? AND workspace_id=? AND project_id=?', [String(e.message).slice(0, 490), f.id, scope.workspaceId, scope.projectId]);
    throw e;
  }
}

// ---------- Batch T (W9.4, 2026-11-30) ----------

/** D-A5-035: clone a campaign into a new draft. Name, objective, budget and spec are copied; external ids and the
 *  status are NOT — the clone starts life as an unsubmitted draft. Behind CRM_ADS_CLONE. */
export async function cloneCampaign(scope, id) {
  if (!config.crm?.adsClone) fail(404, 'Not available on this server.', 'not_found');
  const c = await read(scope, id);
  const spec = { ...c.spec, name: `${String(c.spec.name || c.name || 'Campaign').slice(0, 110)} copy` };
  const saved = await saveDraft(scope, c.platform, spec);
  return { id: saved.id, name: spec.name, errors: saved.errors };
}

/** D-A5-040: a new ad draft prefilled from a planner post (or a WhatsApp thread's text): the post text becomes the
 *  ad message, its image the ad image, its link the ad link. Meta traffic spec; the owner completes budget and
 *  targeting before anything can be sent. Behind CRM_ADS_RUN_AS_AD. */
export async function draftFromPost(scope, { text = '', image_url = '', link = '', name = '' } = {}) {
  if (!config.crm?.adsRunAsAd) fail(404, 'Not available on this server.', 'not_found');
  const message = String(text || '').trim();
  if (!message) fail(400, 'That post has no text to run as an ad.');
  const spec = {
    name: String(name || '').trim() || `Post ad: ${message.slice(0, 60)}`,
    objective: 'OUTCOME_TRAFFIC',
    adsets: [{ name: 'Ad set 1', daily_budget_cents: 500, targeting: { countries: ['US'] }, ads: [{ name: 'Ad 1', message, headline: '', link: /^https:\/\/\S+$/i.test(String(link || '')) ? String(link) : 'https://example.com/', image_url: /^https:\/\/\S+$/i.test(String(image_url || '')) ? String(image_url) : '', cta: 'LEARN_MORE' }] }],
  };
  const saved = await saveDraft(scope, 'meta', spec);
  return { id: saved.id, errors: saved.errors };
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** D-A5-037 pure core: what changed between the stored spec and the edited one, per object. Keys are the external-id
 *  keys submit() stored (campaign, adset<i>, ad<i>_<j>). Status may only ever move to PAUSED from here: turning an
 *  ad on stays a human step in Ads Manager (the meta.js hard rule). */
export function diffSpecs(oldSpec, newSpec, patch = {}) {
  const out = { campaign: {}, adsets: {}, ads: {} };
  if (patch.status !== undefined && patch.status !== 'PAUSED') fail(400, 'From here a campaign can only be paused. Turn it on in Ads Manager.');
  if (newSpec.name !== oldSpec.name) out.campaign.name = newSpec.name;
  if (!same(newSpec.budget || null, oldSpec.budget || null)) out.campaign.budget = newSpec.budget || null;
  if (patch.status === 'PAUSED') out.campaign.status = 'PAUSED';
  (newSpec.adsets || []).forEach((s, i) => {
    const o = (oldSpec.adsets || [])[i];
    if (!o) return;
    const d = {};
    if (s.daily_budget_cents !== o.daily_budget_cents) d.daily_budget_cents = s.daily_budget_cents;
    if ((s.bid_strategy || '') !== (o.bid_strategy || '')) d.bid_strategy = s.bid_strategy || 'LOWEST_COST_WITHOUT_CAP';
    if ((s.bid_amount_cents || 0) !== (o.bid_amount_cents || 0)) d.bid_amount_cents = s.bid_amount_cents || 0;
    if ((s.start_time || '') !== (o.start_time || '')) d.start_time = s.start_time || null;
    if ((s.end_time || '') !== (o.end_time || '')) d.end_time = s.end_time || null;
    if (!same(s.targeting, o.targeting)) d.targeting = s.targeting;
    if (Object.keys(d).length) out.adsets[`adset${i}`] = d;
    (s.ads || []).forEach((a, j) => {
      const oa = (o.ads || [])[j];
      if (!oa) return;
      const ad = {};
      for (const k of ['message', 'headline', 'link', 'image_url', 'cta', 'creative_type']) if ((a[k] || '') !== (oa[k] || '')) ad[k] = a[k];
      if (!same(a.cards || null, oa.cards || null)) ad.cards = a.cards || null;
      if (Object.keys(ad).length) out.ads[`ad${i}_${j}`] = { changes: ad, ad: a };
    });
  });
  return out;
}

/** D-A5-037: edit a submitted Meta campaign — budget, schedule, targeting and ad text — by sending update calls to
 *  the stored external ids. A changed ad gets a new creative (Meta cannot edit one in place) and the ad is pointed
 *  at it. Owner/admin only (the caller checks) with an explicit confirm. Behind CRM_ADS_EDIT_LIVE. */
export async function editSubmitted(scope, id, patch = {}, { http = globalThis.fetch, confirm = false } = {}) {
  if (!config.crm?.adsEditLive) fail(404, 'Not available on this server.', 'not_found');
  if (!confirm) fail(400, 'Tick confirm to send these changes to Meta.');
  const c = await read(scope, id);
  if (c.platform !== 'meta') fail(400, 'Editing a live campaign is built for Meta campaigns.');
  if (c.status !== 'submitted' || !c.external_ids?.campaign) fail(409, 'Only a submitted campaign with stored platform ids can be edited.');
  const v = validate('meta', patch.spec || c.spec);
  if (v.errors.length) fail(400, `Fix these first: ${v.errors.slice(0, 4).join(' ')}`);
  const diff = diffSpecs(c.spec, v.spec, patch);
  const changed = Object.keys(diff.campaign).length + Object.keys(diff.adsets).length + Object.keys(diff.ads).length;
  if (!changed) return { id: c.id, updated: [], calls: 0, note: 'Nothing changed.' };
  const have = creds.metaCreds();
  if (!have) throw Object.assign(new Error(`needs ${creds.NEEDS.meta.envVar}`), { code: 'needs_credentials', needs: creds.NEEDS.meta });
  const GRAPH = 'https://graph.facebook.com/v21.0';
  const post = async (path, bodyObj) => {
    const res = await http(`${GRAPH}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${have.token}` }, body: JSON.stringify(bodyObj) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`Meta ${res.status}: ${String(json?.error?.message || JSON.stringify(json)).replace(have.token, '[token]').slice(0, 300)}`), { code: 'meta_error' });
    return json;
  };
  const ids = c.external_ids;
  const updated = [];
  let calls = 0;
  if (Object.keys(diff.campaign).length) {
    const bodyObj = {};
    if (diff.campaign.name) bodyObj.name = diff.campaign.name;
    if (diff.campaign.status) bodyObj.status = 'PAUSED';
    if (diff.campaign.budget) {
      if (diff.campaign.budget.daily_budget_cents) bodyObj.daily_budget = diff.campaign.budget.daily_budget_cents;
      if (diff.campaign.budget.lifetime_budget_cents) bodyObj.lifetime_budget = diff.campaign.budget.lifetime_budget_cents;
      if (diff.campaign.budget.bid_strategy) { bodyObj.bid_strategy = diff.campaign.budget.bid_strategy; if (diff.campaign.budget.bid_amount_cents) bodyObj.bid_amount = diff.campaign.budget.bid_amount_cents; }
    }
    await post(`/${ids.campaign}`, bodyObj); calls++; updated.push('campaign');
  }
  for (const [key, d] of Object.entries(diff.adsets)) {
    if (!ids[key]) continue;
    const bodyObj = {};
    if (d.daily_budget_cents !== undefined) bodyObj.daily_budget = d.daily_budget_cents;
    if (d.bid_strategy) { bodyObj.bid_strategy = d.bid_strategy; if (d.bid_amount_cents) bodyObj.bid_amount = d.bid_amount_cents; }
    if (d.start_time !== undefined) bodyObj.start_time = d.start_time;
    if (d.end_time !== undefined) bodyObj.end_time = d.end_time;
    if (d.targeting) { const callsBuilt = metaAds.buildCalls({ ...v.spec, adsets: [v.spec.adsets[Number(key.slice(5))]] }, have); bodyObj.targeting = callsBuilt[1].body.targeting; }
    await post(`/${ids[key]}`, bodyObj); calls++; updated.push(key);
  }
  for (const [key, { ad }] of Object.entries(diff.ads)) {
    if (!ids[key]) continue;
    const built = metaAds.buildCalls({ ...v.spec, adsets: [{ ...v.spec.adsets[0], ads: [ad] }] }, have);
    const creativeCall = built.find((x) => x.key.startsWith('creative'));
    const created = await post(creativeCall.path, creativeCall.body); calls++;
    if (!created.id) throw Object.assign(new Error('Meta returned no creative id for the edited ad'), { code: 'meta_error' });
    await post(`/${ids[key]}`, { creative: { creative_id: String(created.id) } }); calls++; updated.push(key);
  }
  await q('UPDATE ad_campaigns SET spec=?, name=?, daily_budget_cents=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(v.spec), v.spec.name, v.daily_budget_cents || 0, c.id, scope.workspaceId, scope.projectId]);
  return { id: c.id, updated, calls };
}

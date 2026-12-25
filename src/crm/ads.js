// Ad reporting (GHL parity wave 2, lane 18; GHL-365, 366, 367, 368, 017). Daily campaign numbers from Google Ads and Meta are
// cached in crm_ad_stats by an explicit "Sync" (owner/admin); reports and Dashboard widgets read the cache and never call a
// provider. Leads are matched to a campaign by the utm_campaign the lead arrived with (the tracking template makes that so),
// so cost per lead is the campaign's own spend over leads that really carry its name. Until keys exist the sync says so and
// the pages show the saved settings and an empty state, never made-up numbers.
// Same contract as depth.js: every function takes a scope { workspaceId, projectId, userId } from the session.
import { q, one } from '../db.js';
import { tx, fail, activity } from './store.js';
import { makeAds, AdsError } from '../integrations/ads-insights.js';
import { normalizeAdSettings, aggregate, paginate, pickColumns, rangeOf, RANGES, PROVIDERS, PROVIDER_LABEL, trackedUrl } from './ads-rules.js';

export { PROVIDERS, PROVIDER_LABEL, RANGES, pickColumns, trackedUrl };
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

export async function adSettings(scope) {
  return (await one('SELECT * FROM crm_ad_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])) || { google_customer_id: '', meta_account_id: '', utm_template: '', last_sync_at: null, last_error: '' };
}
export async function saveAdSettings(scope, input) {
  const v = normalizeAdSettings(input, await one('SELECT * FROM crm_ad_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]));
  await q(`INSERT INTO crm_ad_settings (workspace_id, project_id, google_customer_id, meta_account_id, utm_template) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE google_customer_id=VALUES(google_customer_id), meta_account_id=VALUES(meta_account_id), utm_template=VALUES(utm_template)`, [scope.workspaceId, scope.projectId, v.google_customer_id, v.meta_account_id, v.utm_template]);
  return v;
}
// Reads the last `days` days (default 30) from the provider and upserts them. A refused sync changes no numbers.
export async function syncAds(scope, input, { now = Date.now(), http } = {}) {
  const provider = PROVIDERS.includes(input.provider) ? input.provider : fail(400, 'Choose Google Ads or Meta Ads');
  const s = await adSettings(scope);
  const account = provider === 'google' ? s.google_customer_id : s.meta_account_id;
  if (!account) fail(409, `Enter the ${PROVIDER_LABEL[provider]} account id in Settings first.`);
  const span = Math.min(Math.max(Number(input.days) || 30, 1), 90);
  let rows;
  try { rows = await makeAds(provider, http ? { http } : undefined).days({ account, from: day(now - (span - 1) * 86400000), to: day(now) }); }
  catch (e) {
    if (!(e instanceof AdsError)) throw e;
    await q('UPDATE crm_ad_settings SET last_error=? WHERE workspace_id=? AND project_id=?', [e.message.slice(0, 300), scope.workspaceId, scope.projectId]);
    fail(e.kind === 'needs_key' ? 409 : 502, e.message);
  }
  await tx(async (db) => {
    for (const r of rows.slice(0, 20000)) {
      await db.run(`INSERT INTO crm_ad_stats (workspace_id, project_id, provider, campaign_id, campaign, day, spend_cents, impressions, clicks, conversions) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE campaign=VALUES(campaign), spend_cents=VALUES(spend_cents), impressions=VALUES(impressions), clicks=VALUES(clicks), conversions=VALUES(conversions), synced_at=CURRENT_TIMESTAMP(3)`,
      [scope.workspaceId, scope.projectId, provider, r.campaign_id, r.campaign, r.day, r.spend_cents, r.impressions, r.clicks, r.conversions]);
    }
    await db.run("UPDATE crm_ad_settings SET last_sync_at=CURRENT_TIMESTAMP, last_error='' WHERE workspace_id=? AND project_id=?", [scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'ads.synced', null, `${PROVIDER_LABEL[provider]}: ${rows.length} campaign-days`);
  });
  return { provider, rows: rows.length };
}
async function leadsByCampaign(scope, fromDay) {
  // Counted here, not by GROUP BY: the match is by lower-cased name whatever the database collation is, and a contact counts once per campaign.
  const rows = await q("SELECT DISTINCT utm_campaign, contact_id FROM crm_submissions WHERE workspace_id=? AND project_id=? AND utm_campaign<>'' AND contact_id IS NOT NULL AND created_at>=? LIMIT 20000", [scope.workspaceId, scope.projectId, fromDay]);
  const sets = new Map();
  for (const r of rows) { const k = String(r.utm_campaign).toLowerCase(); if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(Number(r.contact_id)); }
  return new Map([...sets].map(([k, v]) => [k, v.size]));
}
export async function adReport(scope, { provider, range = '30d', page = 1, now = Date.now() } = {}) {
  if (!PROVIDERS.includes(provider)) fail(400, 'Choose Google Ads or Meta Ads');
  const r = rangeOf(range); const from = day(now - (RANGES[r] - 1) * 86400000);
  const rows = await q('SELECT campaign_id, campaign, spend_cents, impressions, clicks, conversions FROM crm_ad_stats WHERE workspace_id=? AND project_id=? AND provider=? AND day>=? AND day<=?', [scope.workspaceId, scope.projectId, provider, from, day(now)]);
  const agg = aggregate(rows.map((x) => ({ ...x, spend_cents: Number(x.spend_cents), impressions: Number(x.impressions), clicks: Number(x.clicks), conversions: Number(x.conversions) })), await leadsByCampaign(scope, new Date(`${from}T00:00:00Z`)));
  return { provider, range: r, from, ...agg, ...paginate(agg.rows, page) };
}
// A Dashboard widget section (kpis + tables) for one provider; money is hidden from roles without money.view.
export async function adSection(scope, provider, { hide = false, range = '30d' } = {}) {
  const rep = await adReport(scope, { provider, range });
  const money = (c) => (hide ? 'Hidden' : c == null ? '—' : `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  if (!rep.total) return { kpis: [], tables: [], note: `${PROVIDER_LABEL[provider]} has no synced numbers in this window. Open Reporting > Ad reports and sync once the account is connected.` };
  const t = rep.totals;
  return {
    kpis: [{ label: 'Ad spend', value: money(t.spend_cents) }, { label: 'Clicks', value: t.clicks }, { label: 'CTR', value: t.ctr == null ? '—' : `${t.ctr}%` }, { label: 'Conversions', value: t.conversions }, { label: 'Cost per lead', value: t.cpl_cents == null ? '—' : money(t.cpl_cents) }],
    tables: [{ title: `${PROVIDER_LABEL[provider]} campaigns`, columns: [{ key: 'campaign', label: 'Campaign' }, ...(hide ? [] : [{ key: 'spend', label: 'Spend', align: 'right' }]), { key: 'clicks', label: 'Clicks', kind: 'int' }, { key: 'conversions', label: 'Conversions', align: 'right' }], rows: rep.rows.slice(0, 10).map((r) => ({ campaign: r.campaign, spend: money(r.spend_cents), clicks: r.clicks, conversions: r.conversions })) }],
  };
}

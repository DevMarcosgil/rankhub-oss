// Attribution report (GHL parity lane 8, 2026-10-19): first-touch and latest-touch channel per contact side by side, a
// campaign table, and forms, from the UTM source/medium/campaign and referring site the public forms stored on
// crm_submissions, falling back to how the contact was created. Same channel rule as src/crm/reporting.js (channelOf),
// with a custom date window and a pipeline filter on the deals. Pure aggregation is separate from the loader.
import { contactOwnSql, dealOwnSql } from '../field/job-access.js'; // W1.7 D-A1-129
import { deniedStageSql } from './pipeline-access.js'; // W1.3
import { q } from '../db.js';
import { channelOf } from './reporting.js';
import { intakeAsTouches, sortTouches } from './intake-display.js';

const n = (v) => Number(v || 0);
const pct1 = (num, den) => (den ? `${Math.round((num / den) * 1000) / 10}%` : '—');
const campaignOf = (s) => (s.utm_campaign ? String(s.utm_campaign) : '');

// contacts: [{ id, source }]; subs: [{ contact_id, id, created_at, utm_source, utm_medium, utm_campaign, referrer_host }] in time order;
// deals: [{ contact_id, status, cents }].
export function attributionDetail(contacts, subs, deals) {
  const ordered = sortTouches(subs);
  const first = new Map(); const latest = new Map(); const firstCampaign = new Map();
  for (const s of ordered) {
    if (!first.has(s.contact_id)) { first.set(s.contact_id, channelOf(s)); firstCampaign.set(s.contact_id, campaignOf(s)); }
    latest.set(s.contact_id, channelOf(s));
  }
  const fallback = new Map(contacts.map((c) => [c.id, `${c.source} (no form)`]));
  const byContact = new Map(); for (const d of deals) { if (!byContact.has(d.contact_id)) byContact.set(d.contact_id, []); byContact.get(d.contact_id).push(d); }
  const rollup = (touchOf) => {
    const agg = new Map(); const row = (ch) => { if (!agg.has(ch)) agg.set(ch, { channel: ch, leads: 0, opportunities: 0, won: 0, wonCents: 0 }); return agg.get(ch); };
    for (const c of contacts) {
      const r = row(touchOf.get(c.id) || fallback.get(c.id)); r.leads++;
      for (const d of byContact.get(c.id) || []) { r.opportunities++; if (d.status === 'won') { r.won++; r.wonCents += n(d.cents); } }
    }
    return [...agg.values()].sort((a, b) => b.leads - a.leads || a.channel.localeCompare(b.channel));
  };
  const firstRows = rollup(first); const latestRows = rollup(latest);
  // First vs latest: per channel, leads that started there and leads whose most recent visit was there.
  const cmp = new Map(); const crow = (ch) => { if (!cmp.has(ch)) cmp.set(ch, { channel: ch, first: 0, latest: 0 }); return cmp.get(ch); };
  let changed = 0; let multi = 0;
  for (const c of contacts) {
    const f = first.get(c.id) || fallback.get(c.id); const l = latest.get(c.id) || fallback.get(c.id);
    crow(f).first++; crow(l).latest++;
    if (first.has(c.id)) { multi++; if (f !== l) changed++; }
  }
  const campaigns = new Map();
  for (const c of contacts) {
    const camp = firstCampaign.get(c.id); if (!camp) continue;
    if (!campaigns.has(camp)) campaigns.set(camp, { campaign: camp, leads: 0, opportunities: 0, won: 0, wonCents: 0 });
    const r = campaigns.get(camp); r.leads++;
    for (const d of byContact.get(c.id) || []) { r.opportunities++; if (d.status === 'won') { r.won++; r.wonCents += n(d.cents); } }
  }
  return {
    first: firstRows, latest: latestRows,
    compare: [...cmp.values()].map((r) => ({ ...r, shift: r.latest - r.first })).sort((a, b) => b.first - a.first || a.channel.localeCompare(b.channel)),
    campaigns: [...campaigns.values()].map((r) => ({ ...r, conversion: pct1(r.won, r.leads) })).sort((a, b) => b.leads - a.leads || a.campaign.localeCompare(b.campaign)),
    withForm: multi, changed,
  };
}

export async function loadAttribution(scope, win, pipelineId = null) {
  const W = scope.workspaceId; const P = scope.projectId;
  const cargs = [W, P, win.from]; let upper = '';
  if (win.to) { upper = ' AND created_at<=?'; cargs.push(win.to); }
  const mine = await contactOwnSql(scope, 'c'); const dealMine = await dealOwnSql(scope, 'o'); // W1.7 D-A1-129: only-my-records logins
  const contacts = (await q(`SELECT c.id, c.source FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND c.created_at>=?${upper.replace('created_at', 'c.created_at')}${mine.sql} LIMIT 50000`, [...cargs, ...mine.args])).map((c) => ({ id: Number(c.id), source: c.source }));
  const forms = mine.sql ? [] : await q(`SELECT f.title, f.form_type, COUNT(s.id) AS submissions, SUM(CASE WHEN o.status='won' THEN 1 ELSE 0 END) AS won
    FROM crm_forms f LEFT JOIN crm_submissions s ON s.form_id=f.id AND s.workspace_id=f.workspace_id AND s.created_at>=?${win.to ? ' AND s.created_at<=?' : ''}
    LEFT JOIN crm_opportunities o ON o.id=s.opportunity_id AND o.workspace_id=s.workspace_id
    WHERE f.workspace_id=? AND f.project_id=? GROUP BY f.id, f.title, f.form_type ORDER BY submissions DESC`, win.to ? [win.from, win.to, W, P] : [win.from, W, P]);
  const formRows = forms.map((f) => ({ title: f.title, type: f.form_type || 'form', submissions: n(f.submissions), won: n(f.won) }));
  if (!contacts.length) return { contacts, subs: [], deals: [], forms: formRows };
  const ids = contacts.map((c) => c.id); const ph = ids.map(() => '?').join(',');
  const subs = sortTouches([
    ...(await q(`SELECT contact_id, id, created_at, utm_source, utm_medium, utm_campaign, referrer_host FROM crm_submissions WHERE workspace_id=? AND project_id=? AND contact_id IN (${ph})`, [W, P, ...ids])).map((row) => ({ ...row, touch_source: 'native' })),
    ...intakeAsTouches(await q(`SELECT contact_id, id, created_at, attribution FROM public_intake_leads WHERE workspace_id=? AND project_id=? AND dry_run=0 AND contact_id IN (${ph})`, [W, P, ...ids])),
  ]);
  const dsql = await deniedStageSql(scope, 'o.stage_id'); // W1.3 GHL-103
  const dargs = [W, P, ...ids]; let pipe = '';
  if (pipelineId) { pipe = ' AND s.pipeline_id=?'; dargs.push(pipelineId); }
  const deals = await q(`SELECT o.contact_id, o.status, o.amount_cents FROM crm_opportunities o LEFT JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.contact_id IN (${ph})${pipe}${dsql.sql}${dealMine.sql}`, [...dargs, ...dsql.args, ...dealMine.args]);
  return { contacts, subs, deals: deals.map((d) => ({ contact_id: Number(d.contact_id), status: d.status, cents: n(d.amount_cents) })), forms: formRows };
}

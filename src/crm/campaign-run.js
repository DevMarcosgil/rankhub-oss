// GHL parity lane 12 (2026-10-19, migration 294), Email campaign sending depth, all on RankHub's own send path:
//   schedule     send now, at a date and time, or at the Smart Send hour (the busiest open hour of the last 60 days)
//   batches      N messages every M minutes instead of everything at once
//   A/B          2-3 subject lines on a share of the audience; after the wait the best opens or clicks wins and goes to the rest
//   pause, resume, cancel; resend to unopened; UTM tags and spintax (drafts are prepared with them in messaging/email-templates)
//   RSS          a feed that turns new items into a campaign draft (sent only when auto send is on AND the send gate is open)
//   stats        counts from RankHub's own send log (sent, delivered, failed, skipped, opened, clicked, bounced, unsubscribed)
//   AI draft     email copy from a short brief, through the existing Anthropic client, only when someone presses Draft
// Nothing here opens a second way out. A release only queues the same crm_email_send job the Send button queues; deliver() in
// email-out.js still re-checks consent, the Outbound email switch, the bounce pause, quiet hours and the daily limit per message.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { SEND_JOB, emailSettings, canSend, sendCampaign } from './email-out.js';
import { emailGate, localParts, validZone, zonedAt, DEFAULTS } from './comm-rules.js';
import * as R from './email-rules.js';
import * as msg from './messaging.js';
import * as et from './email-templates.js';
import { parseFeed, fetchFeed, blocksFromItems } from './rss.js';
import { readVoice, voicePrompt } from './brand-boards.js';
import { readSmartList } from './depth.js';

export const CAMPAIGN_JOB = 'crm_campaign_tick';
const TICK_MINUTES = 5;
const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const DAY = 86400000;

async function lockCampaign(db, scope, id) {
  const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  return k;
}

// ---------------------------------------------------------------- draft options (before the audience is frozen)
export async function saveCampaignOptions(scope, input) {
  const utm = R.parseUtm({ source: input.utm_source, medium: input.utm_medium, campaign: input.utm_campaign, term: input.utm_term, content: input.utm_content });
  const spintax = flag(input.spintax);
  return tx(async (db) => {
    const k = await lockCampaign(db, scope, input.campaign_id);
    if (k.status !== 'draft') fail(409, 'These options are used when drafts are prepared, so set them before freezing the audience');
    if (k.channel !== 'email') fail(409, 'UTM tags and text variations are for email campaigns');
    await db.run('UPDATE crm_campaigns SET utm_json=?, spintax=? WHERE id=? AND workspace_id=?', [Object.keys(utm).length ? JSON.stringify(utm) : '', spintax, k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.options', k.id, `${Object.keys(utm).length ? 'UTM tags' : 'no UTM'}${spintax ? ', text variations' : ''}`);
    return { id: Number(k.id), utm, spintax: !!spintax };
  });
}

// ---------------------------------------------------------------- schedule
// The wall time a person typed (datetime-local, no zone) in the workspace's quiet-hours zone, as an instant.
export function parseWhen(raw, tz) {
  const v = String(raw || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v);
  if (!m) fail(400, 'Enter the date and time');
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(v)) { const d = new Date(v); if (Number.isNaN(d.getTime())) fail(400, 'Enter the date and time'); return d; }
  const [y, mo, d, hh, mi] = m.slice(1).map(Number);
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d || hh > 23 || mi > 59) fail(400, 'That date does not exist');
  const zone = validZone(tz) ? tz : DEFAULTS.quiet_tz;
  const guess = new Date(Date.UTC(y, mo - 1, d, hh, mi));
  const p = localParts(guess, zone);
  const days = Math.round((Date.UTC(y, mo - 1, d) - Date.UTC(p.y, p.mo - 1, p.d)) / DAY);
  return zonedAt(guess, zone, days, hh * 60 + mi);
}
async function openStamps(scope, campaignId, now) {
  const rows = await q(`SELECT m.opened_at FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.channel='email' AND m.opened_at>=?
      AND v.contact_id IN (SELECT r.contact_id FROM crm_campaign_recipients r WHERE r.campaign_id=? AND r.workspace_id=? AND r.eligibility='eligible') LIMIT 20000`,
  [scope.workspaceId, scope.projectId, toMysql(new Date(now.getTime() - 60 * DAY)), campaignId, scope.workspaceId]);
  return rows.map((r) => r.opened_at);
}
export async function smartSendPlan(scope, campaignId, { now = new Date() } = {}) {
  const s = await emailSettings(scope.workspaceId);
  const stamps = await openStamps(scope, idOf(campaignId, 'Campaign'), now);
  const best = R.bestSendHour(stamps, { tz: s.quiet_tz, quiet_start: s.quiet_start, quiet_end: s.quiet_end });
  return { ...best, tz: s.quiet_tz, at: R.nextAtHour(now, best.hour, s.quiet_tz) };
}

export async function scheduleCampaign(scope, input, { now = new Date() } = {}) {
  if (!flag(input.confirm)) fail(400, 'Confirm the send');
  const mode = ['now', 'schedule', 'smart'].includes(input.mode) ? input.mode : 'now';
  const batch = R.batchSettings(input);
  const ab = R.parseAb({ variants: input.ab_variants, test_pct: input.ab_test_pct, wait_hours: input.ab_wait_hours, winner_by: input.ab_winner_by });
  const k0 = await one('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k0) fail(404, 'Campaign not found');
  if (k0.channel !== 'email') fail(409, 'Only email campaigns can be sent; SMS has no provider');
  if (k0.status !== 'snapshotted') fail(409, 'Freeze the audience (prepare drafts) before sending');
  if (k0.run_status) fail(409, `This campaign is already ${k0.run_status === 'done' ? 'sent' : k0.run_status}`);
  const settings = await emailSettings(scope.workspaceId);
  const gate = emailGate(settings, await canSend(scope.workspaceId));
  if (!gate.on) fail(409, gate.reason);
  let at = now; let smart = null;
  if (mode === 'schedule') {
    at = parseWhen(input.scheduled_at, settings.quiet_tz);
    if (at.getTime() < now.getTime() - 60000) fail(400, 'Choose a time in the future');
    if (at.getTime() > now.getTime() + 180 * DAY) fail(400, 'Choose a time within the next 180 days');
  } else if (mode === 'smart') {
    smart = await smartSendPlan(scope, k0.id, { now });
    at = smart.at;
  }
  const out = await tx(async (db) => {
    const k = await lockCampaign(db, scope, k0.id);
    if (k.run_status || k.status !== 'snapshotted') fail(409, 'This campaign changed. Refresh before sending.');
    const ids = (await db.all("SELECT id FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND channel='email' AND direction='outbound' AND status='draft' ORDER BY id", [k.id, scope.workspaceId])).map((r) => Number(r.id));
    if (!ids.length) fail(409, 'There are no prepared drafts to send');
    let testCount = 0;
    if (ab) {
      const plan = R.assignAb(ids, ab);
      testCount = plan.test.size;
      for (const [id, variant] of plan.test) {
        const subject = Number(k.spintax) ? R.spin(ab.variants[variant], `c${k.id}:ab:${id}`) : ab.variants[variant];
        await db.run('UPDATE crm_messages SET subject=?, ab_variant=? WHERE id=? AND workspace_id=? AND campaign_id=?', [subject.slice(0, 200), variant, id, scope.workspaceId, k.id]);
      }
    }
    await db.run("UPDATE crm_campaigns SET send_mode=?, run_status='scheduled', scheduled_at=?, next_release_at=?, batch_size=?, batch_gap_min=?, released_count=0, ab_json=?, ab_state=?, ab_decide_at=NULL, ab_winner=NULL WHERE id=? AND workspace_id=?",
      [mode, toMysql(at), toMysql(at), batch.size, batch.gap, ab && testCount ? JSON.stringify(ab) : '', ab && testCount ? 'testing' : '', k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.scheduled', k.id, `${mode === 'now' ? 'send now' : `${mode} ${toMysql(at)} UTC`}${batch.size ? `, ${batch.size} every ${batch.gap} min` : ''}${testCount ? `, A/B ${ab.variants.length} subjects on ${testCount}` : ''}`);
    return { id: Number(k.id), messages: ids.length, test_count: testCount };
  });
  await ensureTickJob();
  // A campaign due now goes out in this request (the job would do it within minutes).
  if (at.getTime() <= now.getTime() + 1000) await releaseCampaign(scope.workspaceId, out.id, { now: new Date(Math.max(now.getTime(), at.getTime())) });
  const k = await one('SELECT run_status, scheduled_at, next_release_at, ab_state FROM crm_campaigns WHERE id=? AND workspace_id=?', [out.id, scope.workspaceId]);
  return { ...out, mode, run_status: k.run_status, scheduled_at: at.toISOString(), smart: smart ? { hour: smart.hour, basis: smart.basis, samples: smart.samples, tz: smart.tz } : null, ab_state: k.ab_state };
}

// ---------------------------------------------------------------- the release step
// One pass over one campaign. Returns { released, state }. Safe to call twice: a message is released once (it leaves 'draft').
export async function releaseCampaign(workspaceId, campaignId, { now = new Date() } = {}) {
  let toSend = [];
  const result = await tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? FOR UPDATE', [campaignId, workspaceId]);
    if (!k || !['scheduled', 'sending'].includes(k.run_status)) return { released: 0, state: k?.run_status || 'missing' };
    if (k.next_release_at && new Date(k.next_release_at).getTime() > now.getTime()) return { released: 0, state: k.run_status, waiting: true };
    const scope = { workspaceId, projectId: k.project_id, userId: null };
    const ab = k.ab_json ? (() => { try { return JSON.parse(k.ab_json); } catch { return null; } })() : null;
    let ids;
    if (k.ab_state === 'testing' && ab) {
      if (!k.ab_decide_at) { // phase 1: only the test group goes out now
        ids = (await db.all("SELECT id FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND status='draft' AND ab_variant IS NOT NULL ORDER BY id", [k.id, workspaceId])).map((r) => Number(r.id));
        const decideAt = new Date(now.getTime() + ab.wait_hours * 3600000);
        await markReleased(db, workspaceId, k.id, ids, now);
        await db.run("UPDATE crm_campaigns SET run_status='sending', ab_decide_at=?, next_release_at=?, released_count=released_count+? WHERE id=? AND workspace_id=?", [toMysql(decideAt), toMysql(decideAt), ids.length, k.id, workspaceId]);
        await activity(db, scope, 'campaign.ab_started', k.id, `${ids.length} test email(s); winner picked ${toMysql(decideAt)} UTC by ${ab.winner_by}`);
        toSend = ids;
        return { released: ids.length, state: 'sending', ab: 'testing' };
      }
      // phase 2: the wait is over. Test emails still waiting for quiet hours or the daily limit are given up to a day more.
      const pending = Number((await db.get("SELECT COUNT(*) AS n FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND ab_variant IS NOT NULL AND status IN ('draft','queued')", [k.id, workspaceId])).n);
      if (pending > 0 && now.getTime() < new Date(k.ab_decide_at).getTime() + DAY) {
        await db.run('UPDATE crm_campaigns SET next_release_at=? WHERE id=? AND workspace_id=?', [toMysql(new Date(now.getTime() + 3600000)), k.id, workspaceId]);
        return { released: 0, state: k.run_status, waiting: true, ab: 'waiting for test emails to go out' };
      }
      // pick the winner and give the rest its subject
      const rows = await db.all(`SELECT ab_variant AS variant, SUM(status IN ('sent','sending')) AS sent, SUM(open_count>0) AS opens, SUM(click_count>0) AS clicks
        FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND ab_variant IS NOT NULL GROUP BY ab_variant`, [k.id, workspaceId]);
      const stats = ab.variants.map((_, i) => { const r = rows.find((x) => Number(x.variant) === i); return { variant: i, sent: Number(r?.sent || 0), opens: Number(r?.opens || 0), clicks: Number(r?.clicks || 0) }; });
      const w = R.pickWinner(stats, ab.winner_by);
      await db.run("UPDATE crm_messages SET subject=?, ab_variant=? WHERE campaign_id=? AND workspace_id=? AND status='draft' AND ab_variant IS NULL", [ab.variants[w.winner].slice(0, 200), w.winner, k.id, workspaceId]);
      await db.run("UPDATE crm_campaigns SET ab_state='decided', ab_winner=?, next_release_at=? WHERE id=? AND workspace_id=?", [w.winner, toMysql(now), k.id, workspaceId]);
      await activity(db, scope, 'campaign.ab_decided', k.id, `Winner: subject ${w.winner + 1} (${w.rates.map((r) => `${r.count}/${r.sent}`).join(' vs ')} ${ab.winner_by})${w.note ? `. ${w.note}` : ''}`);
      k.ab_state = 'decided';
    }
    // normal release: everything, or one batch
    const limit = Number(k.batch_size) > 0 ? Number(k.batch_size) : 100000;
    ids = (await db.all("SELECT id FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND status='draft' ORDER BY id LIMIT ?", [k.id, workspaceId, limit])).map((r) => Number(r.id));
    await markReleased(db, workspaceId, k.id, ids, now);
    const left = Number((await db.get("SELECT COUNT(*) AS n FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND status='draft'", [k.id, workspaceId])).n);
    const done = left === 0;
    const next = done ? null : new Date(now.getTime() + Math.max(1, Number(k.batch_gap_min) || 1) * 60000);
    await db.run('UPDATE crm_campaigns SET run_status=?, next_release_at=?, released_count=released_count+? WHERE id=? AND workspace_id=?', [done ? 'done' : 'sending', next ? toMysql(next) : null, ids.length, k.id, workspaceId]);
    await activity(db, scope, 'campaign.released', k.id, `${ids.length} email(s) queued${done ? ', all released' : `, ${left} left`}`);
    toSend = ids;
    return { released: ids.length, state: done ? 'done' : 'sending', left };
  });
  for (const id of toSend) await enqueue(SEND_JOB, { key: `email:${id}`, messageId: id }, { workspaceId, dedupe: true });
  return result;
}
async function markReleased(db, workspaceId, campaignId, ids, now) {
  if (!ids.length) return;
  await db.run(`UPDATE crm_messages SET status='queued', blocked_reason='Released to send', queued_until=?, updated_at=CURRENT_TIMESTAMP(3) WHERE campaign_id=? AND workspace_id=? AND status='draft' AND id IN (${ids.map(() => '?').join(',')})`, [toMysql(now), campaignId, workspaceId, ...ids]);
}
// Every campaign whose release time has come, across workspaces (the worker's tick).
export async function releaseDue({ now = new Date(), log = () => {} } = {}) {
  const rows = await q("SELECT id, workspace_id FROM crm_campaigns WHERE run_status IN ('scheduled','sending') AND next_release_at<=? ORDER BY next_release_at, id LIMIT 200", [toMysql(now)]);
  let released = 0; let errors = 0;
  for (const r of rows) {
    try { released += (await releaseCampaign(r.workspace_id, r.id, { now })).released; } catch (e) { errors++; log('error', `campaign ${r.id}: ${e.message}`); }
  }
  return { campaigns: rows.length, released, errors };
}

// ---------------------------------------------------------------- pause, resume, cancel
export async function pauseCampaign(scope, input) {
  return tx(async (db) => {
    const k = await lockCampaign(db, scope, input.campaign_id);
    if (!['scheduled', 'sending'].includes(k.run_status)) fail(409, 'Only a scheduled or sending campaign can be paused');
    await db.run("UPDATE crm_campaigns SET run_status='paused' WHERE id=? AND workspace_id=?", [k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.paused', k.id, k.name);
    return { id: Number(k.id), run_status: 'paused' };
  });
}
export async function resumeCampaign(scope, input, { now = new Date() } = {}) {
  const out = await tx(async (db) => {
    const k = await lockCampaign(db, scope, input.campaign_id);
    if (k.run_status !== 'paused') fail(409, 'This campaign is not paused');
    const back = Number(k.released_count) > 0 || k.ab_decide_at ? 'sending' : 'scheduled';
    await db.run('UPDATE crm_campaigns SET run_status=? WHERE id=? AND workspace_id=?', [back, k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.resumed', k.id, k.name);
    return { id: Number(k.id), run_status: back };
  });
  await ensureTickJob();
  await releaseCampaign(scope.workspaceId, out.id, { now }); // a release that came due while paused goes out now
  return { ...out, run_status: (await one('SELECT run_status FROM crm_campaigns WHERE id=? AND workspace_id=?', [out.id, scope.workspaceId])).run_status };
}
export async function cancelCampaign(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the cancel');
  return tx(async (db) => {
    const k = await lockCampaign(db, scope, input.campaign_id);
    if (!['scheduled', 'sending', 'paused'].includes(k.run_status)) fail(409, 'Only a scheduled, sending or paused campaign can be cancelled');
    await db.run("UPDATE crm_campaigns SET run_status='cancelled', next_release_at=NULL WHERE id=? AND workspace_id=?", [k.id, scope.workspaceId]);
    const r = await db.run("UPDATE crm_messages SET status='discarded', blocked_reason='Campaign cancelled', queued_until=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE campaign_id=? AND workspace_id=? AND direction='outbound' AND status IN ('draft','queued','blocked')", [k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.cancelled', k.id, `${k.name}: ${r.affectedRows} email(s) not sent`);
    return { id: Number(k.id), run_status: 'cancelled', discarded: r.affectedRows };
  });
}

// ---------------------------------------------------------------- resend to unopened
export async function resendUnopened(scope, input) {
  const k = await et.readCampaign(scope, input.campaign_id);
  if (k.channel !== 'email' || k.status !== 'snapshotted') fail(409, 'Only a sent email campaign can be resent');
  const t = await one("SELECT COUNT(*) AS sent, COALESCE(SUM(open_token IS NOT NULL),0) AS tracked FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND project_id=? AND status='sent'", [k.id, scope.workspaceId, scope.projectId]);
  if (!Number(t.sent)) fail(409, 'Nothing from this campaign has been sent yet');
  if (!Number(t.tracked)) fail(409, 'Open tracking was off when this was sent, so there is no way to tell who did not open it. Turn on "Track opens" in Email settings before the next send.');
  const subject = str(input.subject, { max: 200, label: 'Subject' }) || k.subject;
  const r = await q('INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, blocks, list_id, resend_of_id, utm_json, spintax, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, `Resend: ${k.name}`.slice(0, 120), 'email', subject, k.body, k.blocks_json || null, k.list_id, k.id, k.utm_json || '', k.spintax, scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'campaign.resend',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, `Unopened part of campaign ${k.id}`]);
  const unopened = Number((await one("SELECT COUNT(DISTINCT v.contact_id) AS n FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.campaign_id=? AND m.workspace_id=? AND m.status='sent' AND m.open_count=0 AND m.bounce_type=''", [k.id, scope.workspaceId])).n);
  return { id: Number(r.insertId), unopened };
}

// ---------------------------------------------------------------- results from our own send log
export async function campaignReport(scope, campaignId) {
  const k = await et.readCampaign(scope, campaignId);
  const r = await one(`SELECT COUNT(*) AS total, COALESCE(SUM(status='sent'),0) AS sent, COALESCE(SUM(status='failed'),0) AS failed,
      COALESCE(SUM(status IN ('draft','queued')),0) AS waiting, COALESCE(SUM(status='blocked'),0) AS blocked, COALESCE(SUM(status='discarded'),0) AS discarded,
      COALESCE(SUM(bounce_type IN ('hard','soft')),0) AS bounced, COALESCE(SUM(bounce_type='hard'),0) AS hard_bounced, COALESCE(SUM(bounce_type='soft'),0) AS soft_bounced, COALESCE(SUM(bounce_type='complaint'),0) AS complained, COALESCE(SUM(open_count>0),0) AS opened, COALESCE(SUM(click_count>0),0) AS clickers, COALESCE(SUM(click_count),0) AS clicks
    FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND project_id=? AND direction='outbound'`, [k.id, scope.workspaceId, scope.projectId]);
  const replied = Number((await one("SELECT COUNT(*) AS n FROM crm_messages m WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.sent_at IS NOT NULL AND EXISTS (SELECT 1 FROM crm_messages rp WHERE rp.conversation_id=m.conversation_id AND rp.workspace_id=m.workspace_id AND rp.direction='inbound' AND COALESCE(rp.source_type,'')<>'api' AND rp.created_at>m.sent_at)", [k.id, scope.workspaceId, scope.projectId])).n);
  const skipped = Number((await one("SELECT COUNT(*) AS n FROM crm_campaign_recipients WHERE campaign_id=? AND workspace_id=? AND project_id=? AND eligibility='excluded'", [k.id, scope.workspaceId, scope.projectId])).n);
  const unsub = k.snapshot_at ? Number((await one("SELECT COUNT(DISTINCT s.contact_id) AS n FROM crm_consent s JOIN crm_campaign_recipients r ON r.contact_id=s.contact_id AND r.workspace_id=s.workspace_id WHERE r.campaign_id=? AND s.workspace_id=? AND s.channel='email' AND s.source='Unsubscribe link' AND s.updated_at>=?", [k.id, scope.workspaceId, k.snapshot_at])).n) : 0;
  const n = (v) => Number(v || 0);
  const sent = n(r.sent); const bounced = n(r.bounced);
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  const out = {
    id: Number(k.id), name: k.name, channel: k.channel, run_status: k.run_status || '', total: n(r.total), sent, failed: n(r.failed), waiting: n(r.waiting), blocked: n(r.blocked), discarded: n(r.discarded), skipped,
    // Email: delivered = accepted by the receiving server (sent minus bounced). SMS has no provider in RankHub, so nothing is sent and delivered is not known.
    delivered: k.channel === 'email' ? Math.max(0, sent - bounced) : null, bounced, unsubscribed: unsub,
    // W2.2 D-A2-115: the stat tiles GHL shows beside delivered, opened and clicked.
    replied, complained: n(r.complained), hard_bounced: n(r.hard_bounced), soft_bounced: n(r.soft_bounced),
    opened: n(r.opened), clickers: n(r.clickers), clicks: n(r.clicks),
  };
  out.open_rate = k.channel === 'email' ? pct(out.opened, out.delivered) : null;
  out.click_rate = k.channel === 'email' ? pct(out.clickers, out.delivered) : null;
  out.bounce_rate = pct(bounced, sent);
  out.reply_rate = k.channel === 'email' ? pct(out.replied, out.delivered) : null;
  out.complaint_rate = k.channel === 'email' ? pct(out.complained, out.delivered) : null;
  out.ab = null;
  if (k.ab_json) {
    const ab = (() => { try { return JSON.parse(k.ab_json); } catch { return null; } })();
    if (ab) {
      const rows = await q(`SELECT ab_variant AS variant, SUM(status IN ('sent','sending')) AS sent, SUM(open_count>0) AS opens, SUM(click_count>0) AS clicks
        FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND ab_variant IS NOT NULL GROUP BY ab_variant`, [k.id, scope.workspaceId]);
      out.ab = { state: k.ab_state, winner: k.ab_winner == null ? null : Number(k.ab_winner), decide_at: k.ab_decide_at, winner_by: ab.winner_by,
        variants: ab.variants.map((subject, i) => { const x = rows.find((y) => Number(y.variant) === i); return { variant: i, subject, sent: n(x?.sent), opens: n(x?.opens), clicks: n(x?.clicks) }; }) };
    }
  }
  return out;
}
export async function statistics(scope, { limit = 30 } = {}) {
  const ks = await q('SELECT id, name, channel, status, run_status, snapshot_at, created_at FROM crm_campaigns WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT ?', [scope.workspaceId, scope.projectId, Math.min(100, Math.max(1, Number(limit) || 30))]);
  const rows = [];
  for (const k of ks) rows.push({ ...(await campaignReport(scope, k.id)), snapshot_at: k.snapshot_at });
  const sum = (key) => rows.reduce((a, r) => a + (r[key] || 0), 0);
  return { campaigns: rows, totals: { campaigns: rows.length, sent: sum('sent'), delivered: sum('delivered'), failed: sum('failed'), skipped: sum('skipped'), opened: sum('opened'), clickers: sum('clickers'), bounced: sum('bounced'), unsubscribed: sum('unsubscribed') } };
}

// ---------------------------------------------------------------- RSS campaigns
const rssIn = (input) => {
  const url = str(input.feed_url, { max: 500, min: 1, label: 'Feed address' });
  if (!/^https?:\/\/[^\s]+$/i.test(url)) fail(400, 'The feed address must start with https:// or http://');
  const max = Number(input.max_items ?? 5); const every = Number(input.every_hours ?? 24);
  if (!Number.isInteger(max) || max < 1 || max > 10) fail(400, 'Use 1 to 10 items per email');
  if (!Number.isInteger(every) || every < 1 || every > 720) fail(400, 'Check the feed every 1 to 720 hours');
  return { name: str(input.name, { max: 120, min: 1, label: 'Name' }), feed_url: url, subject: str(input.subject, { max: 200, min: 1, label: 'Subject' }), max_items: max, every_hours: every, auto_send: flag(input.auto_send) };
};
export async function listRss(scope) {
  return q('SELECT id, name, feed_url, subject, list_id, max_items, every_hours, auto_send, status, last_checked_at, last_error, last_campaign_id, created_at FROM crm_rss_campaigns WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}
export async function saveRss(scope, input) {
  const v = rssIn(input);
  const listId = input.list_id ? (await readSmartList(scope, input.list_id)).id : null;
  if (input.rss_id) {
    const r = await q('UPDATE crm_rss_campaigns SET name=?, feed_url=?, subject=?, list_id=?, max_items=?, every_hours=?, auto_send=? WHERE id=? AND workspace_id=? AND project_id=?', [v.name, v.feed_url, v.subject, listId, v.max_items, v.every_hours, v.auto_send, idOf(input.rss_id, 'Feed'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Feed campaign not found');
    return { id: Number(input.rss_id) };
  }
  const r = await q('INSERT INTO crm_rss_campaigns (workspace_id, project_id, name, feed_url, subject, list_id, max_items, every_hours, auto_send, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.name, v.feed_url, v.subject, listId, v.max_items, v.every_hours, v.auto_send, scope.userId ?? null]);
  await ensureTickJob();
  return { id: Number(r.insertId) };
}
export async function setRssStatus(scope, input) {
  const status = input.status === 'paused' ? 'paused' : 'active';
  const r = await q('UPDATE crm_rss_campaigns SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.rss_id, 'Feed'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Feed campaign not found');
  return { status };
}
export async function deleteRss(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the delete');
  const r = await q('DELETE FROM crm_rss_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.rss_id, 'Feed'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Feed campaign not found');
  return { deleted: true };
}
// One check of one feed. The first check only remembers what is already there (old posts are never mailed). Later checks make a
// campaign DRAFT from the new items; with auto send on it is also prepared and sent, and the send gate still decides.
export async function runRss(scope, rssId, { now = new Date(), fetchImpl = fetchFeed } = {}) {
  const f = await one('SELECT * FROM crm_rss_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(rssId, 'Feed'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'Feed campaign not found');
  const mark = (extra, args) => q(`UPDATE crm_rss_campaigns SET last_checked_at=?, ${extra} WHERE id=? AND workspace_id=?`, [toMysql(now), ...args, f.id, scope.workspaceId]);
  let feed;
  try { feed = parseFeed(await fetchImpl(f.feed_url)); } catch (e) { await mark("last_error=?", [String(e.message).slice(0, 255)]); return { checked: true, error: e.message, created: 0 }; }
  if (!feed.items.length) { await mark("last_error='The feed has no readable items'", []); return { checked: true, error: 'The feed has no readable items', created: 0 }; }
  const seen = f.last_guids ? JSON.parse(f.last_guids) : null;
  const guids = feed.items.map((i) => i.guid);
  const keep = JSON.stringify([...new Set([...guids, ...(seen || [])])].slice(0, 200));
  if (!seen) { await mark("last_error='', last_guids=?", [keep]); return { checked: true, baseline: true, created: 0, items: feed.items.length }; }
  const fresh = feed.items.filter((i) => !seen.includes(i.guid)).slice(0, f.max_items);
  if (!fresh.length) { await mark("last_error=''", []); return { checked: true, created: 0 }; }
  const name = `${f.name} ${now.toISOString().slice(0, 10)}`.slice(0, 120);
  const subject = f.subject.replace(/\{title\}/g, fresh[0].title).slice(0, 200);
  const made = await et.saveCampaignContent(scope, { name, subject, list_id: f.list_id || '', blocks: JSON.stringify(blocksFromItems(f.name, fresh)) });
  let sent = null; let note = '';
  if (Number(f.auto_send)) {
    const gate = emailGate(await emailSettings(scope.workspaceId), await canSend(scope.workspaceId));
    if (!gate.on) note = `Left as a draft: ${gate.reason}`;
    else {
      try {
        await msg.snapshotCampaign(scope, { campaign_id: made.id, confirm: '1' });
        await et.attachRendered(scope, made.id);
        sent = await sendCampaign(scope, { campaign_id: made.id, confirm: '1' });
      } catch (e) { note = `Left as a draft: ${e.message}`; }
    }
  }
  await mark("last_error=?, last_guids=?, last_campaign_id=?", [note.slice(0, 255), keep, made.id]);
  return { checked: true, created: 1, campaign_id: made.id, items: fresh.length, queued: sent ? sent.queued : 0, note };
}
export async function runDueRss({ now = new Date(), fetchImpl = fetchFeed, log = () => {} } = {}) {
  const rows = await q("SELECT id, workspace_id, project_id FROM crm_rss_campaigns WHERE status='active' AND (last_checked_at IS NULL OR last_checked_at<=DATE_SUB(?, INTERVAL every_hours HOUR)) ORDER BY id LIMIT 100", [toMysql(now)]);
  let created = 0;
  for (const r of rows) {
    try { created += (await runRss({ workspaceId: r.workspace_id, projectId: r.project_id, userId: null }, r.id, { now, fetchImpl })).created; } catch (e) { log('error', `rss ${r.id}: ${e.message}`); }
  }
  return { feeds: rows.length, created };
}

// ---------------------------------------------------------------- AI email draft (priced action; off until a key exists)
// Tests replace deps.call. Production goes through the metered Anthropic client in src/integrations/claude.js and only runs
// when someone presses Draft (confirm=1). Brand voice from the project's brand board page is part of the instructions.
export const aiDeps = {
  configured: async () => (await import('../integrations/claude.js')).isConfigured(),
  call: async ({ system, prompt, maxTokens }) => {
    const { config } = await import('../config.js');
    const { meteredAnthropicCall, BRAND_RULES } = await import('../integrations/claude.js');
    const body = { model: config.anthropicModel, max_tokens: maxTokens, system: `${system}\n\n${BRAND_RULES}`.trim(), messages: [{ role: 'user', content: prompt }] };
    const json = await meteredAnthropicCall({ body, endpoint: `ai/${config.anthropicModel}/email-draft`, estimatedInput: Buffer.byteLength(JSON.stringify(body), 'utf8') + 512 });
    return (json.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  },
};
export async function draftEmailCopy(scope, input) {
  const brief = str(input.brief, { max: 800, min: 8, label: 'What the email is about' });
  if (!flag(input.confirm)) fail(400, 'Press Draft to confirm: this asks the AI service and is metered');
  if (!(await aiDeps.configured())) fail(409, 'AI drafting is off: no Anthropic key is set on this server (ANTHROPIC_API_KEY).');
  const voice = voicePrompt(await readVoice(scope));
  const system = [
    'You write short marketing emails for a small Kentucky home-services business. Reply with ONE JSON object and nothing else:',
    '{"subject": "<under 60 characters>", "paragraphs": ["<paragraph>", "<paragraph>"], "button_label": "<2-4 words>"}',
    'Rules: plain, friendly, no hype. 2 to 4 short paragraphs. Do not state prices, percentages, dollar amounts, phone numbers, licence numbers, warranty lengths, dates or counts of jobs or reviews. Do not mention religion, politics or anything crude.',
    'You may use these merge fields exactly as written: {{contact.first_name}}, {{contact.company}}.',
    voice ? `Brand voice:\n${voice}` : '',
  ].filter(Boolean).join('\n');
  const text = await aiDeps.call({ system, prompt: brief, maxTokens: 700 });
  let j;
  try { j = JSON.parse(String(text).replace(/^[^{]*/, '').replace(/[^}]*$/, '')); } catch { fail(502, 'The AI service did not return a usable draft. Try again.'); }
  const paragraphs = (Array.isArray(j.paragraphs) ? j.paragraphs : []).map((p) => String(p).trim()).filter(Boolean).slice(0, 6);
  if (!paragraphs.length || !String(j.subject || '').trim()) fail(502, 'The AI service did not return a usable draft. Try again.');
  return { subject: String(j.subject).trim().slice(0, 200), text: paragraphs.join('\n\n').slice(0, 3000), button_label: String(j.button_label || '').trim().slice(0, 80), note: 'A draft for you to edit. Nothing was saved or sent.' };
}

// ---------------------------------------------------------------- the tick
export async function ensureTickJob() {
  try { return await enqueue(CAMPAIGN_JOB, { key: CAMPAIGN_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(CAMPAIGN_JOB, async (_job, { log = () => {} } = {}) => {
  const a = await releaseDue({ log });
  const b = await runDueRss({ log });
  return { done: false, next: new Date(Date.now() + TICK_MINUTES * 60000), payload: { key: CAMPAIGN_JOB, last: { ...a, rss: b } } };
});

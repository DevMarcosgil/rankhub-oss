// GHL parity lane 12 (2026-10-19), LC Email equivalents on RankHub's own email path (src/crm/email-out.js):
//   bounces        a refused recipient at send time, or a bounce notice read from the mailbox, is recorded; a hard bounce
//                  (or a complaint) turns on email do-not-disturb for the contact; repeated soft bounces turn hard
//   health         the bounce rate of the last 7 days warns at 3% and pauses sending at 5%, with longer pauses for repeats
//   suppression    the list of addresses that will not be mailed, and a way to add one
//   validation     syntax, mail-server (MX) and typo checks before sending (no paid verifier)
//   domains        sending domains: the DNS records to add, a check that reads DNS, the warmup ramp
// Nothing here sends mail. The send gate (outbound_email switch, SMTP, consent, quiet hours, the daily limit) stays in
// email-out.js and calls sendHold() and effectiveDailyCap() from here.
import dns from 'node:dns';
import tls from 'node:tls';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { emitDndChange, normalizeAddress, setConsent } from './messaging.js';
import { domainOf, localParts, validZone, DEFAULTS } from './comm-rules.js';
import { resolvePublic } from './webhooks.js';
import * as R from './email-rules.js';

const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const DAY = 86400000;

// ---------------------------------------------------------------- settings row
export async function healthRow(workspaceId, db = null) {
  const sql = 'SELECT * FROM crm_email_health WHERE workspace_id=?';
  const row = db ? await db.get(sql, [workspaceId]) : await one(sql, [workspaceId]);
  return { auto_dnd_on_bounce: 1, strikes: 0, last_strike_at: null, suspended_until: null, suspend_reason: '', warned_at: null, ...(row || {}) };
}
export async function saveHealthSettings(scope, input) {
  const auto = input.auto_dnd_on_bounce === undefined ? 1 : flag(input.auto_dnd_on_bounce);
  await q('INSERT INTO crm_email_health (workspace_id, auto_dnd_on_bounce) VALUES (?,?) ON DUPLICATE KEY UPDATE auto_dnd_on_bounce=VALUES(auto_dnd_on_bounce)', [scope.workspaceId, auto]);
  return { auto_dnd_on_bounce: auto };
}

// ---------------------------------------------------------------- bounces
// input: { workspaceId, address, messageId?, kind: hard|soft|complaint, statusCode?, reason?, source: smtp|dsn|manual }.
// A named message must belong to the workspace and carry the same address; otherwise contacts are found by address. Returns
// { recorded, suppressed, kind }.
export async function recordBounce(input, { now = new Date() } = {}) {
  const ws = Number(input.workspaceId);
  const address = String(input.address || '').trim().toLowerCase().slice(0, 254);
  if (!Number.isInteger(ws) || ws <= 0 || !address) return { recorded: 0, suppressed: 0, kind: '' };
  let kind = ['hard', 'soft', 'complaint'].includes(input.kind) ? input.kind : 'hard';
  const reason = String(input.reason || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const source = ['smtp', 'dsn', 'manual', 'webhook'].includes(input.source) ? input.source : 'smtp';
  let msg = null;
  if (input.messageId) {
    msg = await one("SELECT m.id, m.project_id, m.destination, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.workspace_id=? AND m.channel='email' AND m.direction='outbound'", [Number(input.messageId), ws]);
    if (msg && String(msg.destination || '').toLowerCase() !== address) msg = null;
  }
  const contacts = msg
    ? [{ id: msg.contact_id, project_id: msg.project_id }]
    : await q('SELECT id, project_id FROM crm_contacts WHERE workspace_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL', [ws, address]);
  if (!contacts.length) return { recorded: 0, suppressed: 0, kind };
  if (kind === 'soft') {
    const prior = await one("SELECT COUNT(*) AS n FROM crm_email_bounces WHERE workspace_id=? AND address=? AND kind='soft' AND created_at>=?", [ws, address, toMysql(new Date(now.getTime() - R.SOFT_TO_HARD.days * DAY))]);
    if (Number(prior.n) + 1 >= R.SOFT_TO_HARD.count) kind = 'hard';
  }
  const health = await healthRow(ws);
  const suppress = kind === 'complaint' || (kind === 'hard' && Number(health.auto_dnd_on_bounce) === 1);
  let suppressed = 0;
  for (const c of contacts) {
    await tx(async (db) => {
      await db.run('INSERT INTO crm_email_bounces (workspace_id, project_id, contact_id, message_id, address, kind, status_code, reason, source) VALUES (?,?,?,?,?,?,?,?,?)',
        [ws, c.project_id, c.id, msg ? msg.id : null, address, kind, String(input.statusCode || '').slice(0, 12), reason, source]);
      if (msg) await db.run("UPDATE crm_messages SET bounce_type=?, bounced_at=?, bounce_reason=? WHERE id=? AND workspace_id=? AND bounce_type=''", [kind, toMysql(now), reason.slice(0, 255), msg.id, ws]);
      if (suppress) {
        const was = await db.get("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=? FOR UPDATE", [c.id, ws]);
        await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'revoked',1,?)
          ON DUPLICATE KEY UPDATE suppressed=1, status='revoked', source=VALUES(source), updated_at=CURRENT_TIMESTAMP(3)`, [c.id, ws, c.project_id, address, kind === 'complaint' ? 'Spam complaint' : 'Bounced (hard)']);
        await activity(db, { workspaceId: ws, projectId: c.project_id, userId: null }, kind === 'complaint' ? 'consent.complaint' : 'consent.bounced', c.id, `${address}: email do-not-disturb turned on (${kind}${reason ? `: ${reason.slice(0, 120)}` : ''})`);
        await emitDndChange(db, { workspaceId: ws, projectId: c.project_id, userId: null }, c.id, 'email', was?.suppressed, 1, 'bounce');
        suppressed++;
      } else {
        await activity(db, { workspaceId: ws, projectId: c.project_id, userId: null }, 'email.bounce', c.id, `${address}: ${kind} bounce${reason ? `: ${reason.slice(0, 120)}` : ''}`);
      }
    });
  }
  await evaluateHealth(ws, { now });
  return { recorded: contacts.length, suppressed, kind };
}

// A bounce notice read from the mailbox (email-in.js). It counts only when it quotes the FULL provider message id of an email we
// sent (rh.<id>.<12 random hex>@domain) and the failed recipient is that message's own address, so a forged notice cannot
// suppress anyone. Returns { applied, reason }.
export async function applyBounceNotice(dsn, { now = new Date() } = {}) {
  if (!dsn?.providerMessageId) return { applied: false, reason: 'The notice does not quote one of our message ids' };
  const m = await one("SELECT id, workspace_id, destination FROM crm_messages WHERE provider_message_id=? AND channel='email' AND direction='outbound'", [dsn.providerMessageId]);
  if (!m) return { applied: false, reason: 'No sent email has that message id' };
  if (String(m.destination || '').toLowerCase() !== dsn.recipient) return { applied: false, reason: 'The failed address is not the address that email went to' };
  const r = await recordBounce({ workspaceId: m.workspace_id, address: dsn.recipient, messageId: m.id, kind: dsn.kind, statusCode: dsn.status, reason: dsn.reason, source: 'dsn' }, { now });
  return { applied: r.recorded > 0, reason: '', kind: r.kind };
}

export async function listBounces(scope, { limit = 100 } = {}) {
  return q(`SELECT b.id, b.address, b.kind, b.status_code, b.reason, b.source, b.created_at, b.contact_id, c.name AS contact_name
    FROM crm_email_bounces b LEFT JOIN crm_contacts c ON c.id=b.contact_id AND c.workspace_id=b.workspace_id
    WHERE b.workspace_id=? AND b.project_id=? ORDER BY b.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.min(500, Math.max(1, Number(limit) || 100))]);
}

// ---------------------------------------------------------------- bounce rate, warning and pause
export async function bounceStats(workspaceId, { now = new Date() } = {}) {
  const since = toMysql(new Date(now.getTime() - R.HEALTH.windowDays * DAY));
  const a = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel='email' AND direction='outbound' AND sent_at>=? AND (status IN ('sent','sending') OR (status='failed' AND bounce_type<>''))", [workspaceId, since]);
  const h = await one("SELECT COUNT(*) AS n FROM crm_email_bounces WHERE workspace_id=? AND kind IN ('hard','complaint') AND created_at>=?", [workspaceId, since]);
  return R.bounceHealth({ attempts: Number(a.n), hard: Number(h.n) });
}
// Re-reads the rates and, when they are over the limit and sending is not already paused, starts the next pause.
export async function evaluateHealth(workspaceId, { now = new Date() } = {}) {
  const stats = await bounceStats(workspaceId, { now });
  const row = await healthRow(workspaceId);
  const paused = row.suspended_until && new Date(row.suspended_until).getTime() > now.getTime();
  if (stats.level === 'suspend' && !paused) {
    let strikes = Number(row.strikes) || 0;
    if (row.last_strike_at && now.getTime() - new Date(row.last_strike_at).getTime() > R.HEALTH.strikeResetDays * DAY) strikes = 0;
    strikes += 1;
    const hours = R.penaltyHours(strikes);
    const until = new Date(now.getTime() + hours * 3600000);
    const why = `Bounces were ${stats.rate}% of the last ${R.HEALTH.windowDays} days of sends (limit ${R.HEALTH.suspendPct}%). Sending is paused for ${hours} hours (strike ${strikes}).`;
    await q(`INSERT INTO crm_email_health (workspace_id, strikes, last_strike_at, suspended_until, suspend_reason) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE strikes=VALUES(strikes), last_strike_at=VALUES(last_strike_at), suspended_until=VALUES(suspended_until), suspend_reason=VALUES(suspend_reason)`, [workspaceId, strikes, toMysql(now), toMysql(until), why.slice(0, 200)]);
    return { ...stats, suspended_until: until, strikes, suspended: true };
  }
  if (stats.level === 'warn' && !row.warned_at) await q('INSERT INTO crm_email_health (workspace_id, warned_at) VALUES (?,?) ON DUPLICATE KEY UPDATE warned_at=VALUES(warned_at)', [workspaceId, toMysql(now)]);
  return { ...stats, suspended_until: paused ? row.suspended_until : null, strikes: Number(row.strikes) || 0, suspended: !!paused };
}
// The send path asks this inside its transaction: a non-empty answer blocks the message with that reason.
export async function sendHold(db, workspaceId, now = new Date()) {
  const row = await db.get('SELECT suspended_until, suspend_reason FROM crm_email_health WHERE workspace_id=?', [workspaceId]);
  if (row?.suspended_until && new Date(row.suspended_until).getTime() > now.getTime()) {
    return `Sending is paused until ${new Date(row.suspended_until).toISOString().slice(0, 16).replace('T', ' ')} UTC because of the bounce rate. ${String(row.suspend_reason || '').slice(0, 120)}`.trim();
  }
  return '';
}
export async function clearPause(scope) {
  await q("UPDATE crm_email_health SET suspended_until=NULL, suspend_reason='' WHERE workspace_id=?", [scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email.pause_cleared',NULL,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, 'Sending pause cleared by hand']);
  return { cleared: true };
}

// ---------------------------------------------------------------- warmup (daily limit of a new domain)
const todayIn = (tz, now) => { const p = localParts(now, validZone(tz) ? tz : DEFAULTS.quiet_tz); return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
// min(the workspace daily limit, the warmup ceiling of the sending domain). warmup is null when no ramp applies.
export async function effectiveDailyCap(db, workspaceId, fromAddress, baseCap, { now = new Date(), tz = DEFAULTS.quiet_tz } = {}) {
  const host = domainOf(fromAddress);
  if (!host) return { cap: baseCap, warmup: null };
  const rows = await db.all('SELECT domain, warmup_plan, warmup_started_on FROM crm_sending_domains WHERE workspace_id=? AND warmup_started_on IS NOT NULL', [workspaceId]);
  const row = rows.find((r) => host === r.domain || host.endsWith(`.${r.domain}`));
  if (!row) return { cap: baseCap, warmup: null };
  const w = R.warmupLimit(row.warmup_plan, row.warmup_started_on instanceof Date ? row.warmup_started_on.toISOString().slice(0, 10) : String(row.warmup_started_on).slice(0, 10), todayIn(tz, now));
  if (!w || w.limit == null) return { cap: baseCap, warmup: w };
  return { cap: Math.min(baseCap, w.limit), warmup: { ...w, domain: row.domain } };
}

// ---------------------------------------------------------------- suppression list
export async function listSuppressed(scope, { limit = 300 } = {}) {
  return q(`SELECT s.contact_id, ct.name, s.address, s.source, s.updated_at,
      (SELECT COUNT(*) FROM crm_email_bounces b WHERE b.workspace_id=s.workspace_id AND b.address=s.address) AS bounces
    FROM crm_consent s JOIN crm_contacts ct ON ct.id=s.contact_id AND ct.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.channel='email' AND s.suppressed=1 ORDER BY s.updated_at DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.min(1000, Math.max(1, Number(limit) || 300))]);
}
export async function addSuppression(scope, input) {
  const email = normalizeAddress('email', input.email);
  if (!email) fail(400, 'Enter a valid email address');
  const c = await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL', [scope.workspaceId, scope.projectId, email]);
  if (!c) fail(404, 'No contact in this project has that email address');
  await setConsent(scope, { contact_id: c.id, channel: 'email', status: 'revoked', suppressed: '1', source: str(input.reason, { max: 100 }) || 'Added to the suppression list' });
  return { contact_id: Number(c.id), address: email };
}
export async function recordComplaint(scope, input) {
  const email = normalizeAddress('email', input.email);
  if (!email) fail(400, 'Enter a valid email address');
  const out = await recordBounce({ workspaceId: scope.workspaceId, address: email, kind: 'complaint', reason: str(input.reason, { max: 200 }) || 'Marked as spam by the recipient', source: 'manual' });
  if (!out.recorded) fail(404, 'No contact has that email address');
  return out;
}

// ---------------------------------------------------------------- address validation
const withTimeout = (p, ms = 5000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms).unref())]);
export const defaultResolveMx = (domain) => withTimeout(dns.promises.resolveMx(domain));
export async function validateContacts(scope, input = {}, { resolveMx = defaultResolveMx } = {}) {
  const limit = Math.min(500, Math.max(1, Number(input.limit) || 200));
  const force = flag(input.force) === 1;
  const rows = await q(`SELECT c.id, c.email FROM crm_contacts c LEFT JOIN crm_email_validations v ON v.workspace_id=c.workspace_id AND v.address=LOWER(c.email)
    WHERE c.workspace_id=? AND c.project_id=? AND c.email IS NOT NULL AND c.email<>'' AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
      ${force ? '' : 'AND (v.id IS NULL OR v.checked_at < ?)'} ORDER BY c.id LIMIT ?`,
  force ? [scope.workspaceId, scope.projectId, limit] : [scope.workspaceId, scope.projectId, toMysql(new Date(Date.now() - Math.min(365, Math.max(1, Number(input.stale_days) || 30)) * DAY)), limit]);
  const cache = new Map(); // one DNS answer (or failure) per domain per run
  const mx = (d) => { if (!cache.has(d)) cache.set(d, Promise.resolve().then(() => resolveMx(d))); return cache.get(d); };
  const tally = { checked: 0, valid: 0, risky: 0, invalid: 0, unknown: 0 };
  for (const r of rows) {
    const out = await R.validateAddress(r.email, { resolveMx: mx });
    await q(`INSERT INTO crm_email_validations (workspace_id, project_id, address, result, reason, suggestion) VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE result=VALUES(result), reason=VALUES(reason), suggestion=VALUES(suggestion), checked_at=CURRENT_TIMESTAMP(3), project_id=VALUES(project_id)`,
    [scope.workspaceId, scope.projectId, out.address.slice(0, 254), out.result, out.reason.slice(0, 160), out.suggestion.slice(0, 254)]);
    tally.checked++; tally[out.result]++;
  }
  return tally;
}
export async function validationSummary(scope) {
  const rows = await q('SELECT result, COUNT(*) AS n FROM crm_email_validations WHERE workspace_id=? AND project_id=? GROUP BY result', [scope.workspaceId, scope.projectId]);
  const out = { valid: 0, risky: 0, invalid: 0, unknown: 0 }; for (const r of rows) out[r.result] = Number(r.n);
  const pending = await one("SELECT COUNT(*) AS n FROM crm_contacts c LEFT JOIN crm_email_validations v ON v.workspace_id=c.workspace_id AND v.address=LOWER(c.email) WHERE c.workspace_id=? AND c.project_id=? AND c.email IS NOT NULL AND c.email<>'' AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL AND v.id IS NULL", [scope.workspaceId, scope.projectId]);
  return { ...out, unchecked: Number(pending.n) };
}
export async function listValidations(scope, { result = '', limit = 200 } = {}) {
  const ok = ['valid', 'risky', 'invalid', 'unknown'].includes(result);
  return q(`SELECT address, result, reason, suggestion, checked_at FROM crm_email_validations WHERE workspace_id=? AND project_id=?${ok ? ' AND result=?' : ''} ORDER BY checked_at DESC LIMIT ?`,
    ok ? [scope.workspaceId, scope.projectId, result, Math.min(500, limit)] : [scope.workspaceId, scope.projectId, Math.min(500, limit)]);
}
// Used by messaging.eligibility(): an address that failed a check is not mailed.
export async function failedValidation(db, workspaceId, address) {
  const v = await db.get("SELECT reason FROM crm_email_validations WHERE workspace_id=? AND address=? AND result='invalid'", [workspaceId, String(address || '').toLowerCase()]);
  return v ? `Address failed the email check: ${v.reason || 'cannot receive email'}` : '';
}

// ---------------------------------------------------------------- sending domains
const DKIM_SEL = /^[A-Za-z0-9_-]{1,60}$/;
export async function saveDomain(scope, input) {
  const domain = R.cleanHost(input.domain);
  const tracking = input.tracking_host ? R.cleanHost(input.tracking_host, 'Tracking host') : '';
  if (tracking && tracking !== domain && !tracking.endsWith(`.${domain}`)) fail(400, 'The tracking host must be the domain itself or a name under it (track.example.com)');
  const selector = String(input.dkim_selector || '').trim();
  if (selector && !DKIM_SEL.test(selector)) fail(400, 'The DKIM selector can use letters, numbers, - and _');
  const kind = input.dkim_kind === 'cname' ? 'cname' : 'txt';
  const value = str(input.dkim_value, { max: 1000, label: 'DKIM value' });
  const spf = input.spf_include ? R.cleanHost(input.spf_include, 'SPF include') : '';
  try {
    if (input.domain_id) {
      const r = await q('UPDATE crm_sending_domains SET domain=?, tracking_host=?, dkim_selector=?, dkim_value=?, dkim_kind=?, spf_include=?, status=\'pending\' WHERE id=? AND workspace_id=?', [domain, tracking, selector, value, kind, spf, idOf(input.domain_id, 'Domain'), scope.workspaceId]);
      if (!r.affectedRows) fail(404, 'Domain not found');
      return { id: Number(input.domain_id) };
    }
    const r = await q('INSERT INTO crm_sending_domains (workspace_id, project_id, domain, tracking_host, dkim_selector, dkim_value, dkim_kind, spf_include, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, domain, tracking, selector, value, kind, spf, scope.userId ?? null]);
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email.domain_added',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, domain]);
    return { id: Number(r.insertId) };
  } catch (e) { if (e.errno === 1062) fail(409, 'That domain is already in the list'); throw e; }
}
export function appHost() { try { return new URL(config.appUrl).hostname; } catch { return ''; } }
function viewOf(d, now) {
  const checks = (() => { try { return d.check_json ? JSON.parse(d.check_json) : null; } catch { return null; } })();
  const started = d.warmup_started_on ? (d.warmup_started_on instanceof Date ? d.warmup_started_on.toISOString().slice(0, 10) : String(d.warmup_started_on).slice(0, 10)) : '';
  return {
    ...d, check_json: undefined, checks, warmup: started ? R.warmupLimit(d.warmup_plan, started, todayIn(DEFAULTS.quiet_tz, now)) : null, warmup_started_on: started,
    records: R.domainRecords({ domain: d.domain, trackingHost: d.tracking_host, dkimSelector: d.dkim_selector, dkimValue: d.dkim_value, dkimKind: d.dkim_kind, spfInclude: d.spf_include, appHost: appHost() }),
  };
}
export async function listDomains(scope, { now = new Date() } = {}) {
  const rows = await q('SELECT * FROM crm_sending_domains WHERE workspace_id=? ORDER BY domain', [scope.workspaceId]);
  return rows.map((d) => viewOf(d, now));
}
export const defaultResolver = {
  txt: (n) => withTimeout(dns.promises.resolveTxt(n)),
  cname: (n) => withTimeout(dns.promises.resolveCname(n)),
  mx: (n) => withTimeout(dns.promises.resolveMx(n)),
};
// Is the tracking host answering with a valid certificate? Connects only to public addresses.
export async function defaultTlsCheck(host) {
  try {
    const { address, family } = await resolvePublic(`https://${host}/`);
    return await new Promise((resolve) => {
      const s = tls.connect({ host: address, port: 443, servername: host, family, timeout: 6000 }, () => { const ok = s.authorized; s.end(); resolve(ok ? 'valid' : 'invalid'); });
      s.on('error', () => resolve('invalid')); s.on('timeout', () => { s.destroy(); resolve('invalid'); });
    });
  } catch { return 'invalid'; }
}
const SOFT_LOOKUP = new Set(['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'ETIMEOUT', 'ENOTIMP', 'EREFUSED', 'ETIMEDOUT']);
export async function verifyDomain(scope, id, { resolver = defaultResolver, tlsCheck = defaultTlsCheck, now = new Date() } = {}) {
  const d = await one('SELECT * FROM crm_sending_domains WHERE id=? AND workspace_id=?', [idOf(id, 'Domain'), scope.workspaceId]);
  if (!d) fail(404, 'Domain not found');
  const look = async (fn) => { try { return (await fn()) || []; } catch (e) { if (SOFT_LOOKUP.has(e.code)) return []; throw e; } };
  const lookups = {
    spf: await look(() => resolver.txt(d.domain)),
    dmarc: await look(() => resolver.txt(`_dmarc.${d.domain}`)),
    mx: await look(() => resolver.mx(d.domain)),
  };
  if (d.dkim_selector) {
    if (d.dkim_kind === 'cname') lookups.dkimCname = await look(() => resolver.cname(`${d.dkim_selector}._domainkey.${d.domain}`));
    else lookups.dkim = await look(() => resolver.txt(`${d.dkim_selector}._domainkey.${d.domain}`));
  }
  if (d.tracking_host) lookups.tracking = await look(() => resolver.cname(d.tracking_host));
  const result = R.evaluateDomainDns({ spfInclude: d.spf_include, dkimKind: d.dkim_kind, dkimValue: d.dkim_value, trackingHost: d.tracking_host, appHost: appHost() }, lookups);
  if (!d.dkim_selector) result.dkim = { ok: false, found: '', detail: 'Save the DKIM selector from your email provider so it can be checked' };
  result.status = [result.spf, result.dkim, result.dmarc, ...(result.tracking ? [result.tracking] : [])].every((c) => c.ok) ? 'verified' : 'failed';
  let tlsState = '';
  if (d.tracking_host && result.tracking?.ok) tlsState = await tlsCheck(d.tracking_host);
  const json = JSON.stringify({ spf: result.spf, dkim: result.dkim, dmarc: result.dmarc, tracking: result.tracking, mx: result.mx });
  await q('UPDATE crm_sending_domains SET status=?, check_json=?, tracking_tls=?, checked_at=?, verified_at=IF(?=\'verified\', COALESCE(verified_at, ?), verified_at) WHERE id=? AND workspace_id=?',
    [result.status, json.slice(0, 3000), tlsState, toMysql(now), result.status, toMysql(now), d.id, scope.workspaceId]);
  return { ...result, tracking_tls: tlsState };
}
export async function startWarmup(scope, input, { now = new Date() } = {}) {
  const plan = R.WARMUP_PLANS[input.plan] ? input.plan : 'standard';
  const settings = await one('SELECT quiet_tz FROM crm_workspace_settings WHERE workspace_id=?', [scope.workspaceId]);
  const day = todayIn(settings?.quiet_tz || DEFAULTS.quiet_tz, now);
  const r = await q('UPDATE crm_sending_domains SET warmup_plan=?, warmup_started_on=? WHERE id=? AND workspace_id=?', [plan, day, idOf(input.domain_id, 'Domain'), scope.workspaceId]);
  if (!r.affectedRows) fail(404, 'Domain not found');
  return { plan, started_on: day, first_day_limit: R.WARMUP_PLANS[plan][0] };
}
export async function stopWarmup(scope, input) {
  const r = await q('UPDATE crm_sending_domains SET warmup_started_on=NULL WHERE id=? AND workspace_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId]);
  if (!r.affectedRows) fail(404, 'Domain not found');
  return { stopped: true };
}
export async function deleteDomain(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the delete');
  const r = await q('DELETE FROM crm_sending_domains WHERE id=? AND workspace_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId]);
  if (!r.affectedRows) fail(404, 'Domain not found');
  return { deleted: true };
}

// ---------------------------------------------------------------- the page's summary
export async function deliverability(scope, { now = new Date() } = {}) {
  const stats = await bounceStats(scope.workspaceId, { now });
  const row = await healthRow(scope.workspaceId);
  const paused = !!(row.suspended_until && new Date(row.suspended_until).getTime() > now.getTime());
  const domains = await listDomains(scope, { now });
  const first = domains.find((d) => d.checks) || null;
  const auth = first ? { spf: first.checks.spf?.ok ?? null, dkim: first.checks.dkim?.ok ?? null, dmarc: first.checks.dmarc?.ok ?? null } : {};
  const warm = domains.find((d) => d.warmup && !d.warmup.done)?.warmup || null;
  const sent = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel='email' AND direction='outbound' AND campaign_id IS NOT NULL AND sent_at>=? AND status='sent'", [scope.workspaceId, toMysql(new Date(now.getTime() - 30 * DAY))]);
  const unsub = await one("SELECT COUNT(*) AS n FROM crm_consent WHERE workspace_id=? AND channel='email' AND source='Unsubscribe link' AND updated_at>=?", [scope.workspaceId, toMysql(new Date(now.getTime() - 30 * DAY))]);
  const unsubRate = Number(sent.n) >= 30 ? Math.round((Number(unsub.n) / Number(sent.n)) * 1000) / 10 : null;
  return {
    stats, rules: R.HEALTH, paused, suspended_until: paused ? row.suspended_until : null, suspend_reason: paused ? row.suspend_reason : '', strikes: Number(row.strikes) || 0,
    auto_dnd_on_bounce: Number(row.auto_dnd_on_bounce), domains, advice: R.reputationAdvice({ health: stats, auth, suspended: paused, unsubscribeRate: unsubRate, warmup: warm }),
    headers: [
      { name: 'Message-ID', value: 'rh.<message id>.<random>@<your sending domain>', note: 'Lets bounce notices and replies be matched to the message.' },
      { name: 'List-Unsubscribe', value: '<https://.../u/<signed token>>', note: 'Added to every campaign email.' },
      { name: 'Reply-To', value: 'the address on Email settings, or the mailbox that RankHub reads', note: 'Only when set.' },
    ],
  };
}

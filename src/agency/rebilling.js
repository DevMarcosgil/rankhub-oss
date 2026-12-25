// Rebilling and wallets (GHL-816 to 819, 825, 827; migration 305). Records what each sub-account's usage cost the agency and
// what the agency bills it (cost plus markup, or a flat price per unit). Everything is RECORDED. Taking money from a card goes
// through the provider seam in src/agency/providers.js; with no provider registered, chargeLedger reports needs-key and the
// rows stay 'recorded'. A wallet is a running balance the agency keeps per account; settling a ledger row from a wallet moves
// no card money, it only draws down the balance the agency already holds.
import { q, one, getPool } from '../db.js';
import { ownSub } from './core.js';
import { chargeProvider, NEEDS_KEY } from './providers.js';
import { fail, cleanText, cents, pct, periodOf, validPeriod, periodBounds } from './util.js';

export const CATEGORIES = ['sms', 'email', 'voice', 'ai', 'data', 'other'];
export const CATEGORY_LABELS = { sms: 'Text messages', email: 'Email', voice: 'Calls', ai: 'AI Employee', data: 'SEO data', other: 'Other' };

// Use the ledger's scales (three places for units, two for percent).
// Multiply before rounding, with one half-up decision at the cent boundary.
function scaled(value, places, label) {
  const match = /^(\d{1,12})(?:\.(\d+))?$/.exec(String(value));
  if (!match || (match[2]?.length || 0) > places) fail(400, 'Invalid ' + label + ' precision.');
  return BigInt(match[1] + (match[2] || '').padEnd(places,'0'));
}

function roundedCents(n, scale) {
  return cents(Number((n + scale / 2n) / scale), {max: 2147483647});
}

export function priceUsage({ costCents, units = 0, rule = null }) {
  const cost = cents(costCents, {max: 1000000000});
  if (!rule || !Number(rule.enabled ?? 1)) return { chargeCents: cost, markupPct: 0, basis: 'cost' };
  if (rule.fixed_unit_cents != null) {
    const price = scaled(units, 3, 'usage') * BigInt(cents(rule.fixed_unit_cents));
    return {chargeCents: roundedCents(price,1000n), markupPct:0, basis:'fixed'};
  }
  const rate = scaled(rule.markup_pct ?? 0, 2, 'markup');
  return {chargeCents: roundedCents(BigInt(cost)*(10000n+rate),10000n), markupPct:Number(rule.markup_pct ?? 0), basis:'markup'};
}

/** Pure: the account's own rule for a category beats the agency default; none means billed at cost. */
export function pickRule(rules, subId, category) {
  const own = rules.find((r) => Number(r.sub_workspace_id) === Number(subId) && r.category === category);
  return own || rules.find((r) => r.sub_workspace_id == null && r.category === category) || null;
}

export async function listRules(agencyId) {
  return q('SELECT r.id, r.sub_workspace_id, w.name AS sub_name, r.category, r.markup_pct, r.fixed_unit_cents, r.enabled FROM rebill_rules r LEFT JOIN workspaces w ON w.id = r.sub_workspace_id WHERE r.workspace_id = ? ORDER BY r.category, r.sub_workspace_id LIMIT 500', [Number(agencyId)]);
}

export async function saveRule(agencyId, { sub_workspace_id = null, category, markup_pct = 0, fixed_unit_cents = null, enabled = true }) {
  if (!CATEGORIES.includes(category)) fail(400, `Category must be one of ${CATEGORIES.join(', ')}.`);
  const sub = sub_workspace_id ? (await ownSub(agencyId, sub_workspace_id)).id : null;
  const markup = pct(markup_pct, { label: 'Markup', min: 0, max: 1000 });
  const fixed = fixed_unit_cents === null || fixed_unit_cents === undefined || fixed_unit_cents === '' ? null : cents(fixed_unit_cents, { label: 'Price per unit', max: 10_000_000 });
  const on = enabled === false || enabled === '0' || enabled === 0 ? 0 : 1;
  const found = await one(`SELECT id FROM rebill_rules WHERE workspace_id = ? AND category = ? AND ${sub ? 'sub_workspace_id = ?' : 'sub_workspace_id IS NULL'}`, sub ? [Number(agencyId), category, sub] : [Number(agencyId), category]);
  if (found) { await q('UPDATE rebill_rules SET markup_pct = ?, fixed_unit_cents = ?, enabled = ? WHERE id = ? AND workspace_id = ?', [markup, fixed, on, found.id, Number(agencyId)]); return { id: found.id }; }
  const r = await q('INSERT INTO rebill_rules (workspace_id, sub_workspace_id, category, markup_pct, fixed_unit_cents, enabled) VALUES (?,?,?,?,?,?)', [Number(agencyId), sub, category, markup, fixed, on]);
  return { id: r.insertId };
}

/** GHL-817: one rule for many accounts. Each id is checked against this agency. */
export async function bulkRules(agencyId, subIds, rule) {
  const ids = [...new Set((Array.isArray(subIds) ? subIds : String(subIds || '').split(',')).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) fail(400, 'Pick at least one account.');
  if (ids.length > 200) fail(400, 'Pick 200 accounts or fewer at a time.');
  const out = [];
  for (const id of ids) {
    try { await saveRule(agencyId, { ...rule, sub_workspace_id: id }); out.push({ id, ok: true }); }
    catch (e) { out.push({ id, ok: false, error: e.message }); }
  }
  return { results: out, done: out.filter((r) => r.ok).length, failed: out.filter((r) => !r.ok).length };
}

/** Records (or refreshes) one usage line. Idempotent on (agency, sourceRef). A line already invoiced or charged is not rewritten. */
export async function recordUsage(agencyId, { subWorkspaceId, category, period = periodOf(), units = 0, costCents, sourceRef, note = '' }) {
  if (!CATEGORIES.includes(category)) fail(400, `Category must be one of ${CATEGORIES.join(', ')}.`);
  const sub = await ownSub(agencyId, subWorkspaceId);
  const per = validPeriod(period);
  const cost = cents(costCents, { label: 'Cost', max: 1_000_000_000 });
  const ref = cleanText(sourceRef, 120, { required: true, label: 'Source reference' });
  if (/^overage:/i.test(ref.normalize('NFKC'))) fail(400, 'This reference is reserved for measured usage.');
  const u = Number(units);
  if (!Number.isFinite(u) || u < 0) fail(400, 'Units must be zero or more.');
  const rules = await q('SELECT sub_workspace_id, category, markup_pct, fixed_unit_cents, enabled FROM rebill_rules WHERE workspace_id = ? AND category = ?', [Number(agencyId), category]);
  scaled(u, 3, 'usage');
  const price = priceUsage({ costCents: cost, units: u, rule: pickRule(rules, sub.id, category) });
  const mutable = `status='recorded' AND sub_workspace_id=VALUES(sub_workspace_id) AND category=VALUES(category)
    AND period=VALUES(period) AND BINARY source_ref=BINARY VALUES(source_ref)`;
  await q(`INSERT INTO rebill_ledger (workspace_id, sub_workspace_id, category, period, units, cost_cents, markup_pct, charge_cents, source_ref, note) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE units = IF(${mutable}, VALUES(units), units), cost_cents = IF(${mutable}, VALUES(cost_cents), cost_cents), markup_pct = IF(${mutable}, VALUES(markup_pct), markup_pct), charge_cents = IF(${mutable}, VALUES(charge_cents), charge_cents), note = IF(${mutable}, VALUES(note), note)`,
  [Number(agencyId), sub.id, category, per, u, cost, price.markupPct, price.chargeCents, ref, cleanText(note, 200)]);
  const stored = await one(`SELECT status,units,cost_cents,charge_cents FROM rebill_ledger WHERE workspace_id=?
    AND sub_workspace_id=? AND category=? AND period=? AND BINARY source_ref=BINARY ?`, [agencyId,sub.id,category,per,ref]);
  if (!stored || stored.cost_cents !== cost || stored.charge_cents !== price.chargeCents ||
      Number(stored.units) !== u) fail(409, 'This reference already belongs to a different usage line. Review the ledger.');
  return {cost_cents:stored.cost_cents, charge_cents:stored.charge_cents, basis:price.basis};
}

/** Rolls each sub-account's SEO-data spend (usage_ledger.cost_usd, what RankHub paid the data vendor) into the ledger for a month. */
export async function syncDataUsage(agencyId, period = periodOf()) {
  const per = validPeriod(period);
  const { start, end } = periodBounds(per);
  const subs = await q('SELECT id FROM workspaces WHERE parent_workspace_id = ? LIMIT 500', [Number(agencyId)]);
  let rows = 0;
  for (const s of subs) {
    // The shared spend ledger also holds model calls. Leave those to the
    // AI meter. Older data rows predate usage_provenance.
    const u = await one(`SELECT ROUND(COALESCE(SUM(l.cost_usd),0)*100) AS cents, COUNT(*) AS calls FROM usage_ledger l
      LEFT JOIN usage_provenance p ON p.ledger_id=l.id
      WHERE l.workspace_id=? AND l.ts>=? AND l.ts<? AND (p.provider='dataforseo' OR p.provider IS NULL)`, [s.id, start, end]);
    const costCents = Number(u.cents);
    if (!costCents && !Number(u.calls)) continue;
    await recordUsage(agencyId, { subWorkspaceId: s.id, category: 'data', period: per, units: Number(u.calls), costCents, sourceRef: `data:${s.id}:${per}`, note: 'SEO data calls' });
    rows++;
  }
  return { period: per, accounts: rows };
}

// Completed calendar month, one agency-approved allowance per client and meter.
// Never invent a plan allowance. Only an explicit fixed unit price can turn excess
// units into a charge. Provider cost reflects the entire month for margin reporting.
export async function syncOverage(agencyId, { subWorkspaceId, category, period, included }) {
  const sub = await ownSub(agencyId, subWorkspaceId);
  const per = validPeriod(period);
  const { start, end } = periodBounds(per);
  if (per >= periodOf() || start.getUTCFullYear() < 2000) fail(400, 'Choose a completed calendar month.');
  if (!['sms','voice','ai'].includes(category)) fail(400, 'Select a usage meter.');
  if (!/^\d{1,9}$/.test(String(included))) fail(400, 'Enter the whole number of included units agreed with this client.');
  const rules = await q('SELECT sub_workspace_id, category, enabled, fixed_unit_cents FROM rebill_rules WHERE workspace_id=? AND category=?', [agencyId, category]);
  const rule = pickRule(rules, sub.id, category);
  if (!Number(rule?.enabled) || !(rule.fixed_unit_cents > 0)) fail(409, 'Set an enabled, fixed price in cents for this meter first.');

  // Read aggregate quantities only. No message bodies, callers or AI inputs leave
  // their project. Compute costs with SQL decimal arithmetic and round once.
  const values = [sub.id, start, end];
  let meter;
  if (category === 'sms') {
    meter = await one(`SELECT SUM(m.segments) AS units, ROUND(SUM(m.segments*r.sms_segment_rate)*100) AS cents,
      SUM(m.segments<=0 OR r.sms_segment_rate IS NULL OR r.currency<>'USD') AS missing
      FROM crm_messages m JOIN projects p ON p.workspace_id=m.workspace_id AND p.id=m.project_id
      LEFT JOIN crm_phone_rates r ON r.workspace_id=m.workspace_id AND r.project_id=m.project_id
      WHERE m.workspace_id=? AND m.created_at>=? AND m.created_at<? AND m.channel='sms' AND m.direction='outbound' AND m.status IN ('sent','delivered')`, values);
  } else if (category === 'voice') {
    meter = await one(`SELECT SUM(CEIL(c.duration_sec/60)) AS units, ROUND(SUM(CEIL(c.duration_sec/60)*r.voice_minute_rate)*100) AS cents,
      SUM(r.voice_minute_rate IS NULL OR r.currency<>'USD') AS missing
      FROM crm_call_sessions c JOIN projects p ON p.workspace_id=c.workspace_id AND p.id=c.project_id
      LEFT JOIN crm_phone_rates r ON r.workspace_id=c.workspace_id AND r.project_id=c.project_id
      WHERE c.workspace_id=? AND c.started_at>=? AND c.started_at<? AND c.status='completed' AND c.duration_sec>0`, values);
  } else {
    meter = await one(`SELECT COUNT(*) AS units, ROUND(SUM(u.cost_micro)/10000) AS cents
      FROM crm_ai_usage u JOIN projects p ON p.workspace_id=u.workspace_id AND p.id=u.project_id
      WHERE u.workspace_id=? AND u.created_at>=? AND u.created_at<? AND u.status='ok'`, values);
  }
  if (Number(meter.missing)) fail(409, 'Missing segment counts or USD project rates. Review phone usage before recording this month.');
  const measured = Number(meter.units || 0);
  const units = Math.max(0, measured - Number(included));
  const costCents = cents(Number(meter.cents || 0), { max: 1_000_000_000 });
  const charge = cents(Number(BigInt(units) * BigInt(rule.fixed_unit_cents)), { max: 99_999_999 });
  const ref = 'overage:' + sub.id + ':' + per + ':' + category;
  const note = measured + ' measured, ' + included + ' included, ' + units + ' extra at ' + rule.fixed_unit_cents + ' cents each';
  await q(`INSERT INTO rebill_ledger(workspace_id, sub_workspace_id, category, period, units, cost_cents, markup_pct, charge_cents, source_ref, note)
    VALUES (?,?,?,?,?,?,0,?,?,?) ON DUPLICATE KEY UPDATE
    units=IF(status='recorded',VALUES(units),units),cost_cents=IF(status='recorded',VALUES(cost_cents),cost_cents),
    charge_cents=IF(status='recorded',VALUES(charge_cents),charge_cents),note=IF(status='recorded',VALUES(note),note)`,
    [agencyId, sub.id, category, per, units, costCents, charge, ref, note]);
  const saved = await one('SELECT status,units,cost_cents,charge_cents,note FROM rebill_ledger WHERE workspace_id=? AND sub_workspace_id=? AND source_ref=?', [agencyId,sub.id,ref]);
  if (saved?.status === 'recorded' && (Number(saved.units) !== units || saved.cost_cents !== costCents ||
      saved.charge_cents !== charge || saved.note !== note)) fail(409, 'Usage changed during calculation. Reload and review the line.');
  if (saved?.status !== 'recorded') fail(409, 'This usage line has already been requested or settled.');
  return saved;
}

/** GHL-825 / 827: per account and category, cost, billed and margin for a month. */
export async function ledgerSummary(agencyId, period = periodOf()) {
  const per = validPeriod(period);
  const rows = await q('SELECT l.sub_workspace_id, w.name AS sub_name, l.category, SUM(l.units) AS units, SUM(l.cost_cents) AS cost_cents, SUM(l.charge_cents) AS charge_cents, SUM(l.status = \'recorded\') AS open_rows FROM rebill_ledger l JOIN workspaces w ON w.id = l.sub_workspace_id AND w.parent_workspace_id = l.workspace_id WHERE l.workspace_id = ? AND l.period = ? AND l.status <> \'void\' GROUP BY l.sub_workspace_id, w.name, l.category ORDER BY w.name, l.category', [Number(agencyId), per]);
  const byAccount = new Map(); const totals = { cost_cents: 0, charge_cents: 0 };
  for (const r of rows) {
    const a = byAccount.get(r.sub_workspace_id) || { sub_workspace_id: r.sub_workspace_id, name: r.sub_name, cost_cents: 0, charge_cents: 0, categories: {} };
    a.categories[r.category] = { units: Number(r.units), cost_cents: Number(r.cost_cents), charge_cents: Number(r.charge_cents), open_rows: Number(r.open_rows) };
    a.cost_cents += Number(r.cost_cents); a.charge_cents += Number(r.charge_cents);
    byAccount.set(r.sub_workspace_id, a);
    totals.cost_cents += Number(r.cost_cents); totals.charge_cents += Number(r.charge_cents);
  }
  return { period: per, accounts: [...byAccount.values()], totals: { ...totals, margin_cents: totals.charge_cents - totals.cost_cents } };
}

// ---------------------------------------------------------------------------------------------------------------- wallets
export async function walletBalances(agencyId) {
  return q("SELECT w.id AS sub_workspace_id, w.name, COALESCE(SUM(CASE WHEN e.status IN ('recorded','charged') THEN e.amount_cents ELSE 0 END), 0) AS balance_cents, COUNT(e.id) AS entries FROM workspaces w LEFT JOIN wallet_entries e ON e.sub_workspace_id = w.id AND e.workspace_id = ? WHERE w.parent_workspace_id = ? GROUP BY w.id, w.name ORDER BY w.name LIMIT 500", [Number(agencyId), Number(agencyId)]);
}
export async function walletEntries(agencyId, subId) {
  const sub = await ownSub(agencyId, subId);
  return q('SELECT id, kind, amount_cents, status, ref, note, created_at FROM wallet_entries WHERE workspace_id = ? AND sub_workspace_id = ? ORDER BY id DESC LIMIT 200', [Number(agencyId), sub.id]);
}

const MANUAL_KINDS = { topup: 1, adjust: 0, refund: -1 };
/** A manual entry by the agency: money it already holds for the account (topup), a correction (adjust, either sign) or a refund. */
export async function addWalletEntry(agency, actor, subId, { kind, amount_cents, note }) {
  const sub = await ownSub(agency.id, subId);
  if (!(kind in MANUAL_KINDS)) fail(400, 'Kind must be topup, adjust or refund.');
  let amount = Number(amount_cents);
  if (!Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > 100_000_000) fail(400, 'Amount must be a whole number of cents, not zero.');
  if (kind === 'topup') amount = Math.abs(amount);
  if (kind === 'refund') amount = -Math.abs(amount);
  const r = await q("INSERT INTO wallet_entries (workspace_id, sub_workspace_id, kind, amount_cents, status, note, created_by) VALUES (?,?,?,?, 'recorded', ?, ?)", [agency.id, sub.id, kind, amount, cleanText(note, 200), actor.id]);
  return { id: r.insertId };
}

/** A card top-up needs the provider. Without one nothing is recorded. */
export async function requestTopup(agency, actor, subId, amountCents) {
  const sub = await ownSub(agency.id, subId);
  const amount = cents(amountCents, { label: 'Amount', min: 1 });
  const p = chargeProvider();
  if (!p) return NEEDS_KEY;
  const ref = `topup:${sub.id}:${Date.now()}`;
  const res = await p.charge({ agencyWorkspaceId: agency.id, subWorkspaceId: sub.id, amountCents: amount, ref, note: 'Wallet top-up' });
  if (!res?.ok) return { ok: false, error: res?.error || 'The charge did not go through.' };
  await q("INSERT INTO wallet_entries (workspace_id, sub_workspace_id, kind, amount_cents, status, ref, note, created_by) VALUES (?,?,'topup',?,'charged',?, 'Card top-up', ?)", [agency.id, sub.id, amount, res.providerRef || ref, actor.id]);
  return { ok: true };
}

/** Draws billed usage for a month down from the account's wallet, oldest first, a row only when the whole row fits. */
export async function settleFromWallet(agency, actor, subId, period = periodOf()) {
  const sub = await ownSub(agency.id, subId);
  const per = validPeriod(period);
  const conn = await getPool().getConnection();
  const settled = []; let left = 0;
  try {
    await conn.beginTransaction();
    await conn.query('SELECT id FROM workspaces WHERE id = ? FOR UPDATE', [sub.id]); // one settle at a time per account
    const [bal] = await conn.query("SELECT COALESCE(SUM(amount_cents), 0) AS b FROM wallet_entries WHERE workspace_id = ? AND sub_workspace_id = ? AND status IN ('recorded','charged')", [agency.id, sub.id]);
    left = Number(bal[0].b);
    const [rows] = await conn.query("SELECT id, charge_cents, category FROM rebill_ledger WHERE workspace_id = ? AND sub_workspace_id = ? AND period = ? AND status = 'recorded' AND charge_cents > 0 ORDER BY id FOR UPDATE", [agency.id, sub.id, per]);
    for (const row of rows) {
      if (row.charge_cents > left) continue;
      left -= row.charge_cents;
      await conn.query("INSERT INTO wallet_entries (workspace_id, sub_workspace_id, kind, amount_cents, status, ref, note, created_by) VALUES (?,?,'usage',?,'recorded',?,?,?)", [agency.id, sub.id, -row.charge_cents, `ledger:${row.id}`, `${CATEGORY_LABELS[row.category] || row.category} ${per}`, actor.id]);
      await conn.query("UPDATE rebill_ledger SET status = 'charged', provider_ref = 'wallet' WHERE id = ? AND workspace_id = ? AND status = 'recorded'", [row.id, agency.id]);
      settled.push(row.id);
    }
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  return { settled: settled.length, balance_cents: left };
}

/** Charges recorded rows through the provider, one idempotent reference per row. Without a provider: needs-key, nothing changes. */
export async function chargeLedger(agency, actor, period = periodOf(), subId = null) {
  const p = chargeProvider();
  if (!p) return NEEDS_KEY;
  const per = validPeriod(period);
  const sub = subId ? (await ownSub(agency.id, subId)).id : null;
  const rows = await q(`SELECT id, sub_workspace_id, charge_cents, category FROM rebill_ledger WHERE workspace_id = ? AND period = ? AND status = 'recorded' AND charge_cents > 0${sub ? ' AND sub_workspace_id = ?' : ''} ORDER BY id LIMIT 500`, sub ? [agency.id, per, sub] : [agency.id, per]);
  let charged = 0; let requested = 0; const errors = [];
  for (const row of rows) {
    const res = await p.charge({ agencyWorkspaceId: agency.id, subWorkspaceId: row.sub_workspace_id, amountCents: row.charge_cents, ref: `rebill:${row.id}`, note: `${CATEGORY_LABELS[row.category] || row.category} ${per}` }).catch((e) => ({ ok: false, error: e.message }));
    if (res?.requested) requested++;
    else if (res?.ok) { await q("UPDATE rebill_ledger SET status = 'charged', provider_ref = ? WHERE id = ? AND workspace_id = ? AND status = 'recorded'", [String(res.providerRef || `rebill:${row.id}`).slice(0, 120), row.id, agency.id]); charged++; }
    else errors.push({ id: row.id, error: res?.error || 'declined' });
  }
  return { ok: true, charged, requested, failed: errors.length, errors: errors.slice(0, 20), by: actor.id };
}


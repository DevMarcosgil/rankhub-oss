// GA4 measurement health (open-seo gap audit 2026-11-12, item 7). Pure functions: the caller reads GA4 and passes the numbers in.
//
// Ported logic:
//  - open-seo src/server/features/ga4/services/Ga4MeasurementHealthService.ts: the Admin-API issue codes
//    no_web_stream, enhanced_measurement_disabled, site_search_measurement_disabled, no_key_events_configured.
//  - open-seo src/server/features/ga4/services/Ga4ReportEnhancements.ts (buildAttributionDiagnostics): the
//    (not set) source/medium share (warning at 5% or more), internal or private-network referrers (warning above 0),
//    and source/medium values that differ only by letter case.
// Source: https://github.com/every-app/open-seo at commit 4fa42c879fd26657aec3472dcf44f08226816df3. MIT License,
// Copyright (c) 2026 Ben Senescu. Notice: THIRD_PARTY_NOTICES.md.
//
// RankHub additions: the 3-day arrival check (GA4 can lag up to 48 hours, so no data is a warning, never a fail),
// the own-domain referral check, and "incomplete data, not judged" for the four source checks.
// Each check returns result pass | warn | fail and the measured value. A check that could not be read, or whose
// source data is incomplete, is warn with the reason. It is never shown as a pass.

export const NOT_SET_SHARE_WARN = 0.05; // open-seo: attribution_not_set_share_high threshold
export const ARRIVAL_WINDOW_DAYS = 3;

export const CHECK_IDS = Object.freeze([
  'data_arriving', 'web_stream', 'enhanced_measurement', 'site_search', 'key_events', 'self_referral', 'internal_referral', 'not_set_share', 'source_medium_case',
]);
const SOURCE_CHECKS = new Set(['self_referral', 'internal_referral', 'not_set_share', 'source_medium_case']);

// open-seo isInternalHost: localhost, 127.x, ::1 and RFC 1918 private IPv4 ranges.
export function isInternalHost(sourceMedium) {
  const source = String(sourceMedium ?? '').split(' / ')[0].toLowerCase();
  const noProto = source.replace(/^https?:\/\//, '');
  if (noProto === '::1' || noProto.startsWith('[::1]')) return true;
  const host = noProto.split(':')[0] ?? '';
  if (host === 'localhost' || host.startsWith('127.')) return true;
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p))) return false;
  return parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168);
}

// Host without scheme, port or leading "www." for comparison with the project domain.
export function bareHost(value) {
  let h = String(value ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  h = h.replace(/^www\./, '');
  return h;
}

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

// Inputs:
//  streams:      [{ name, displayName, measurementId, enhanced: { streamEnabled, siteSearchEnabled } | null }] web streams only, or null (not read)
//  keyEvents:    [{ eventName }] or null (not read)
//  arrival:      { last3: number } or null (not read)
//  sourceRows:   [{ sessionSourceMedium, sessions }] over the report window, or null (not read)
//  sourcesIncomplete: null, or the reason the source rows cannot be judged (truncated, sampled, limited, read failed)
//  ownDomain:    string (project domain)
//  errors:       { streams?, enhanced?, keyEvents?, arrival? } fixed short reasons when a read failed
export function evaluateGa4Health({ streams = null, keyEvents = null, arrival = null, sourceRows = null, sourcesIncomplete = null, ownDomain = '', errors = {} } = {}) {
  const checks = [];
  const add = (id, label, result, value, rule) => checks.push({ id, label, result, value, rule });

  // 1. Data arriving in the last 3 days. Zero is a warning: GA4 can lag up to 48 hours.
  const arriveRule = `Pass: sessions in the last ${ARRIVAL_WINDOW_DAYS} days. Warn: none (GA4 can lag up to 48 hours, so this is not a fail).`;
  if (!arrival) {
    add('data_arriving', 'Data arriving (last 3 days)', 'warn', `could not read: ${errors.arrival || 'unknown'}`, arriveRule);
  } else if (arrival.last3 > 0) {
    add('data_arriving', 'Data arriving (last 3 days)', 'pass', `${arrival.last3} sessions in the last ${ARRIVAL_WINDOW_DAYS} days`, arriveRule);
  } else {
    add('data_arriving', 'Data arriving (last 3 days)', 'warn', `0 sessions in the last ${ARRIVAL_WINDOW_DAYS} days. GA4 can lag up to 48 hours, so this is a warning, not a failure.`, arriveRule);
  }

  // 2. Web data stream exists (open-seo: no_web_stream).
  if (!streams) {
    add('web_stream', 'Web data stream', 'warn', `could not read: ${errors.streams || 'unknown'}`, 'Pass: at least one web data stream. Fail: none.');
  } else if (streams.length === 0) {
    add('web_stream', 'Web data stream', 'fail', 'no web data stream on this property', 'Pass: at least one web data stream. Fail: none.');
  } else {
    add('web_stream', 'Web data stream', 'pass', `${streams.length} web stream(s): ${streams.map((s) => s.measurementId || s.displayName).join(', ')}`, 'Pass: at least one web data stream. Fail: none.');
  }

  const withSettings = (streams || []).filter((s) => s.enhanced);
  const settingsOk = streams && withSettings.length > 0;

  // 3. Enhanced measurement on (open-seo: enhanced_measurement_disabled).
  if (!streams) {
    add('enhanced_measurement', 'Enhanced measurement', 'warn', 'not read', 'Pass: enabled on a web stream. Warn: off on every web stream.');
  } else if (!settingsOk) {
    add('enhanced_measurement', 'Enhanced measurement', 'warn', streams.length ? `could not read settings: ${errors.enhanced || 'unknown'}` : 'no web stream to check', 'Pass: enabled on a web stream. Warn: off on every web stream.');
  } else {
    const on = withSettings.filter((s) => s.enhanced.streamEnabled).length;
    add('enhanced_measurement', 'Enhanced measurement', on > 0 ? 'pass' : 'warn', `on for ${on} of ${withSettings.length} web stream(s)`, 'Pass: enabled on a web stream. Warn: off on every web stream.');
  }

  // 4. Site search measurement (open-seo: site_search_measurement_disabled).
  if (!streams || !settingsOk) {
    add('site_search', 'Site search measurement', 'warn', 'not read', 'Pass: enhanced measurement on with site search. Warn: not on any web stream.');
  } else {
    const on = withSettings.filter((s) => s.enhanced.streamEnabled && s.enhanced.siteSearchEnabled).length;
    add('site_search', 'Site search measurement', on > 0 ? 'pass' : 'warn', `on for ${on} of ${withSettings.length} web stream(s)`, 'Pass: enhanced measurement on with site search. Warn: not on any web stream.');
  }

  // 5. Key events configured (open-seo: no_key_events_configured). Fail: a lead form or call that is not a key event is not counted.
  if (!keyEvents) {
    add('key_events', 'Key events configured', 'warn', `could not read: ${errors.keyEvents || 'unknown'}`, 'Pass: at least one key event. Fail: none, so leads are not counted.');
  } else if (keyEvents.length === 0) {
    add('key_events', 'Key events configured', 'fail', '0 key events configured', 'Pass: at least one key event. Fail: none, so leads are not counted.');
  } else {
    add('key_events', 'Key events configured', 'pass', `${keyEvents.length} key event(s): ${keyEvents.slice(0, 8).map((k) => k.eventName).join(', ')}`, 'Pass: at least one key event. Fail: none, so leads are not counted.');
  }

  // Source checks 6 to 9. Incomplete source data is never judged: all four show warn.
  const incompleteValue = (reason) => `incomplete data, not judged (${reason})`;
  const rows = sourcesIncomplete ? null : sourceRows;
  const total = rows ? rows.reduce((s, r) => s + (r.sessions || 0), 0) : 0;
  const own = bareHost(ownDomain);
  const isOwn = (sm) => {
    const [src = '', medium = ''] = String(sm ?? '').split(' / ');
    if (medium.trim().toLowerCase() !== 'referral' || !own) return false;
    const h = bareHost(src);
    return h === own || h.endsWith(`.${own}`);
  };
  const incompleteFor = (id, label, rule) => add(id, label, 'warn', incompleteValue(sourcesIncomplete || 'read failed'), rule);

  // 6. Self-referral from the project's own domain (RankHub addition).
  const selfRule = 'Pass: no session arrives from the project domain as a referral. Warn: any does.';
  if (!rows) {
    incompleteFor('self_referral', 'Self-referrals (own domain)', selfRule);
  } else {
    const ownRows = rows.filter((r) => isOwn(r.sessionSourceMedium));
    const ownSessions = ownRows.reduce((s, r) => s + (r.sessions || 0), 0);
    add('self_referral', 'Self-referrals (own domain)', ownSessions > 0 ? 'warn' : 'pass', `${ownSessions} sessions (${pct(ownSessions, total)}% of ${total})${ownRows.length ? `: ${ownRows.map((r) => r.sessionSourceMedium).slice(0, 5).join(', ')}` : ''}`, selfRule);
  }

  // 7. Local or private-network referrers (open-seo: internal_referral_traffic_detected).
  const internalRule = 'Pass: none. Warn: any session from localhost or a private address.';
  if (!rows) {
    incompleteFor('internal_referral', 'Local or private referrers', internalRule);
  } else {
    const internal = rows.filter((r) => isInternalHost(r.sessionSourceMedium));
    const n = internal.reduce((s, r) => s + (r.sessions || 0), 0);
    add('internal_referral', 'Local or private referrers', n > 0 ? 'warn' : 'pass', n > 0 ? `${n} sessions from ${internal.map((r) => r.sessionSourceMedium).slice(0, 5).join(', ')}` : 'none', internalRule);
  }

  // 8. (not set) share of sessions (open-seo: attribution_not_set_share_high at 5%).
  const notSetRule = 'Pass: under 5% of sessions. Warn: 5% or more.';
  if (!rows) {
    incompleteFor('not_set_share', '(not set) source share', notSetRule);
  } else {
    const notSet = rows.filter((r) => r.sessionSourceMedium === '(not set)').reduce((s, r) => s + (r.sessions || 0), 0);
    const share = total > 0 ? notSet / total : 0;
    add('not_set_share', '(not set) source share', share >= NOT_SET_SHARE_WARN ? 'warn' : 'pass', `${notSet} of ${total} sessions (${pct(notSet, total)}%)`, notSetRule);
  }

  // 9. Source/medium spelled with different letter case (open-seo: info; RankHub shows warn only when present).
  const caseRule = 'Pass: no value differs only by case. Warn: some do.';
  if (!rows) {
    incompleteFor('source_medium_case', 'Source/medium case variants', caseRule);
  } else {
    const groups = new Map();
    for (const r of rows) {
      if (typeof r.sessionSourceMedium !== 'string') continue;
      const k = r.sessionSourceMedium.toLowerCase();
      if (!groups.has(k)) groups.set(k, new Set());
      groups.get(k).add(r.sessionSourceMedium);
    }
    const variants = [...groups.values()].filter((s) => s.size > 1).map((s) => [...s]);
    add('source_medium_case', 'Source/medium case variants', variants.length ? 'warn' : 'pass', variants.length ? `${variants.length} group(s): ${variants.slice(0, 3).map((v) => v.join(' vs ')).join('; ')}` : 'none', caseRule);
  }

  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.result] += 1;
  const verdict = counts.fail > 0 ? 'fail' : counts.warn > 0 ? 'warn' : 'pass';
  return { checks, counts, verdict, sourceSessions: total, sourcesJudged: !sourcesIncomplete && !!sourceRows, sourceCheckIds: [...SOURCE_CHECKS] };
}

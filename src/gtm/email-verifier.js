// MillionVerifier client for the GTM waterfall's email tier — the
// verifier the GTM playbook names for the DIY email finder (generate
// format permutations, validate in popularity order, stop at the first
// valid; ~/workspace/go-to-market-harness/playbook.md §5). Same shape
// as the Firecrawl client (src/backlinks/firecrawl.js): env-keyed,
// injectable http, never throws — failures come back as a verdict the
// caller records, so a sick verifier can never fail an enrichment run.
//
// Env: MILLIONVERIFIER_API_KEY (secrets.env). No key -> not configured
// -> the email tier runs dark-honest: it reports needs_config per
// contact, charges nothing, and never marks a contact outreach-ready.
const API = 'https://api.millionverifier.com/api/v3/';

export function millionverifierConfigured(env = process.env) { return !!env.MILLIONVERIFIER_API_KEY; }

// Pure: MillionVerifier v3 response -> a normalized verdict. Only
// 'ok' means deliverable-verified. 'catch_all' means the domain
// accepts everything, so the address can neither be confirmed nor
// denied — it is a candidate, never a verification.
export function parseVerifyResponse(json) {
  const raw = String(json?.result || '').toLowerCase().replace(/[\s-]+/g, '_');
  if (!raw) return null;
  if (raw === 'ok') return { result: 'ok' };
  if (raw === 'invalid') return { result: 'invalid' };
  if (raw === 'catch_all' || raw === 'catchall') return { result: 'catchall' };
  return { result: 'unknown' };
}

// One verification. Never throws: { ok: true, result } on a verdict,
// { ok: false, result: 'error', error } on transport/API failure.
export async function verifyEmail(address, { http = fetch, env = process.env, timeoutMs = 15000 } = {}) {
  if (!millionverifierConfigured(env)) return { ok: false, result: 'error', error: 'MILLIONVERIFIER_API_KEY is not set' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = `${API}?api=${encodeURIComponent(env.MILLIONVERIFIER_API_KEY)}&email=${encodeURIComponent(address)}&timeout=10`;
    const res = await http(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, result: 'error', error: `MillionVerifier ${res.status || ''}: ${String(json?.error || 'error').slice(0, 160)}` };
    const verdict = parseVerifyResponse(json);
    if (!verdict) return { ok: false, result: 'error', error: 'MillionVerifier returned no verdict' };
    return { ok: true, result: verdict.result };
  } catch (e) {
    return { ok: false, result: 'error', error: e.name === 'AbortError' ? `MillionVerifier timeout after ${timeoutMs} ms` : String(e.message || e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

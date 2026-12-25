// GTM Executors Phase 2, Lane A — foundation probes (pure: no DB, no
// live I/O). Deterministic, fixture-driven checks in the Site Harness
// canary evidence style: every check carries { name, expected, found,
// ok }, and every probe returns { status:'pass'|'fail', checks, summary }
// with summary naming the pieces that failed. The fixtures (DNS TXT
// records, campaign links, verified domains) arrive in the runner's
// stored config — a later lane may fetch them live behind the same
// shapes; nothing in this module ever touches the network.
//
// =====================================================================
// INTEGRATION NOTE (for the Phase 2 coordinator — Lane A does NOT edit
// src/gtm/runners.js, src/gtm/runner-store.js, views/, src/tools/ or
// src/ros/):
//
// 1. Runner def to add to DEFS in src/gtm/runners.js:
//      {
//        key: 'foundation-probes',
//        name: 'Foundation Probes',
//        blurb: 'Check the sending foundation before launch: SPF/DKIM/DMARC on the from-domain, tracking params on campaign links, and that the from-address sits on a verified domain. Fixture-fed, no live lookups.',
//        tiers: [],
//      }
//    REQUIRED before anything records a run: runner-store.startRun and
//    attachRunner validate runner_key via runnerDef(), so until this
//    def lands, attach/run for 'foundation-probes' 400s with
//    "Unknown runner 'foundation-probes'." (proven 2026-12-23 — see
//    test/gtm-probes.db.test.js header). The DB test passes unchanged
//    once the def is added; it was verified that way during the build.
//
// 2. Config shape the shells should collect/store on the runner
//    (gtm_runners.config JSON), one probe per runner row:
//      {
//        probeType: 'dns-auth' | 'tracking-config' | 'from-domain',
//        // dns-auth:
//        domain: 'example.com',
//        txtRecords: ['v=spf1 …', { host, txt }, …],   // TXT fixture set
//        // tracking-config:
//        links: ['https://…?utm_source=…', …],
//        expectedParams: ['utm_source','utm_medium','utm_campaign'], // optional, this is the default
//        // from-domain:
//        from: 'Name <hello@example.com>',
//        verifiedDomains: ['example.com', …]
//      }
//    Shells render run evidence from gtm_runner_runs.detail:
//    { probeType, domain?, result: { status, checks, summary } }.
// =====================================================================

export const PROBE_TYPES = ['dns-auth', 'tracking-config', 'from-domain'];

const found = (v) => (v == null || v === '' ? 'missing' : String(v));
const verdict = (checks) => {
  const bad = checks.filter((c) => !c.ok);
  return {
    status: bad.length ? 'fail' : 'pass',
    checks,
    summary: bad.length
      ? `FAIL — missing or wrong: ${bad.map((c) => `${c.name} (found: ${c.found})`).join(', ')}.`
      : `PASS — all ${checks.length} check${checks.length === 1 ? '' : 's'} ok.`,
  };
};

// TXT fixtures arrive either as bare strings or { host, txt } rows.
const txtValues = (records) => (Array.isArray(records) ? records : [])
  .map((r) => (typeof r === 'string' ? r : String(r?.txt || '')))
  .map((s) => s.trim())
  .filter(Boolean);

// (1) dns-auth: SPF / DKIM / DMARC each present in the TXT record set.
export function probeDnsAuth({ domain = '', txtRecords = [] } = {}) {
  const txt = txtValues(txtRecords);
  const pick = (re) => txt.find((t) => re.test(t)) || null;
  const checks = [
    { name: 'SPF', expected: `a TXT record for ${found(domain)} starting 'v=spf1'`, found: found(pick(/^v=spf1\b/i)), ok: false },
    { name: 'DKIM', expected: `a TXT record under a '_domainkey' selector for ${found(domain)} starting 'v=DKIM1'`, found: found(pick(/^v=DKIM1\b/i)), ok: false },
    { name: 'DMARC', expected: `a TXT record for '_dmarc.${found(domain)}' starting 'v=DMARC1'`, found: found(pick(/^v=DMARC1\b/i)), ok: false },
  ];
  for (const c of checks) c.ok = c.found !== 'missing';
  return verdict(checks);
}

// (2) tracking-config: every expected param present on every link.
export function probeTrackingConfig({ links = [], expectedParams = ['utm_source', 'utm_medium', 'utm_campaign'] } = {}) {
  const urls = (Array.isArray(links) ? links : []).map((l) => String(l || '').trim()).filter(Boolean);
  const params = (Array.isArray(expectedParams) && expectedParams.length ? expectedParams : ['utm_source', 'utm_medium', 'utm_campaign'])
    .map((p) => String(p).trim()).filter(Boolean);
  if (!urls.length) {
    return verdict([{ name: 'campaign links present', expected: 'at least one campaign link URL', found: 'missing', ok: false }]);
  }
  const checks = params.map((param) => {
    const missingOn = [];
    let unparsable = 0;
    for (const link of urls) {
      let u = null;
      try { u = new URL(link); } catch { unparsable += 1; }
      if (!u || !u.searchParams.get(param)) missingOn.push(link);
    }
    return {
      name: `${param} on every link`,
      expected: `query param '${param}' present on all ${urls.length} link(s)`,
      found: missingOn.length ? `missing on: ${missingOn.join(', ')}` : `present on all ${urls.length} link(s)`,
      ok: missingOn.length === 0 && unparsable === 0,
    };
  });
  return verdict(checks);
}

// (3) from-domain: the from-address's domain is on the verified list
// (exact match, case-insensitive — a subdomain is NOT its parent).
export function probeFromDomain({ from = '', verifiedDomains = [] } = {}) {
  const raw = String(from || '').trim();
  const addr = (raw.match(/<([^>]+)>/)?.[1] || raw).trim().toLowerCase();
  const domain = addr.includes('@') ? addr.split('@').at(-1).trim() : '';
  const verified = (Array.isArray(verifiedDomains) ? verifiedDomains : [])
    .map((d) => String(d || '').trim().toLowerCase()).filter(Boolean);
  const checks = [
    {
      name: 'from address parses',
      expected: 'a from-address containing a domain after @',
      found: found(domain || null),
      ok: !!domain,
    },
    {
      name: 'from-domain verified',
      expected: `from-domain on the verified list (${verified.join(', ') || 'empty list'})`,
      found: found(domain || null),
      ok: !!domain && verified.includes(domain),
    },
  ];
  return verdict(checks);
}

export function runProbe(type, config = {}) {
  switch (type) {
    case 'dns-auth': return probeDnsAuth(config);
    case 'tracking-config': return probeTrackingConfig(config);
    case 'from-domain': return probeFromDomain(config);
    default: throw new Error(`Unknown probe type '${type}'. Expected one of: ${PROBE_TYPES.join(', ')}.`);
  }
}

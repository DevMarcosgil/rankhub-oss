// Check IDs are durable Grow action identifiers. All wording comes from the
// server. Only dates, validated HTTP codes and numeric timings enter copy.
const day = 86400000;
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim().length > 0;
const validTime = value => value && Number.isFinite(new Date(value).getTime());
const iso = value => validTime(value) ? new Date(value).toISOString() : null;
const fresh = (value, now) => validTime(value) && new Date(value) <= now && now - new Date(value) <= 30 * day;

export function parseWebAddress(value, bare = false) {
  if (!text(value) || /[\s\\]/.test(value.trim())) return null;
  const input = value.trim();
  try {
    const url = new URL(bare && !input.includes('://') ? 'https://' + input : input);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return null;
    if (url.hostname.length > 253 || !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/.test(url.hostname)) return null;
    if (url.hostname.split('.').some(part => part.length > 63 || part.startsWith('-') || part.endsWith('-'))) return null;
    return url;
  } catch { return null; }
}

function check(id, label, action, source, at, status, detail) {
  return {id, label, status, detail, action, source, observedAt:iso(at)};
}

function auditCheck(audit, now, id, label, action, status, detail) {
  const observed = fresh(audit?.fetched_at, now);
  const reason = audit && !observed
    ? 'This observation is over 30 days old or has an invalid date.'
    : 'No usable homepage observation yet.';
  return check(id, label, observed && status ? action : 'Run a fresh homepage audit.', 'Site audit',
    audit?.fetched_at, observed && status || 'unknown', observed && status ? detail : reason);
}

function availability({audit:a}, now, reachable, sameSite) {
  const code = a?.status;
  const action = 'Open the homepage on mobile, check hosting and redirects, then rerun the audit.';
  const result = (status, detail) => auditCheck(a, now, 'uptime', 'Homepage reachability', action, status, detail);
  if (!a || (!code && !a.failed)) return result();
  if (a.failed) return result('review', 'The last request failed. Check whether visitors are affected.');
  if (code >= 400 && code <= 599) return result([401,403,429].includes(code) ? 'review' : 'urgent',
    'Homepage request returned HTTP ' + code + '.');
  if (!sameSite) return result('review', 'The homepage led to another host or an invalid destination.');
  if (!reachable) return result('review', 'The request did not return a usable homepage.');
  return result('pass', 'HTTP ' + code + ' at the last check. Continuous uptime is unmeasured.');
}

function https({audit:a, native:n}, now, reachable) {
  const action = 'Check certificate validity, redirect HTTP to HTTPS and remove insecure resources.';
  const result = (status, detail) => auditCheck(a, now, 'https', 'HTTPS', action, status, detail);
  if (n?.dns_status === 'verified' && fresh(n.last_check_at, now) && (!a || n.last_check_at > a.fetched_at)) {
    const active = n.ssl_status === 'active';
    return check('https', 'HTTPS', action, 'Domain verification', n.last_check_at, active ? 'pass' : 'review',
      active ? 'The verified domain passed its HTTPS probe.' : 'The verified domain is waiting for a successful HTTPS check.');
  }
  if (reachable && a.final.protocol === 'http:') return result('urgent', 'The homepage was served over HTTP.');
  const tls = a?.tls;
  if (tls?.ok === false) return result(tls.authorized === false || tls.weakProtocol ? 'urgent' : 'review',
    'The certificate or secure connection check failed.');
  if (tls?.ok && validTime(tls.validTo) && new Date(tls.validTo) < now + 14 * day) {
    return result('urgent', 'The recorded certificate has expired or expires within 14 days. Confirm renewal.');
  }
  if (reachable && a.mixed_content > 0) return result('review', 'The HTTPS page referenced insecure resources.');
  if (tls?.ok === true) return result('pass', 'The secure connection passed the certificate check.');
  if (reachable && a.final.protocol === 'https:') return result('pass', 'The homepage responded over HTTPS.');
  return result();
}

function speed(a, now, html) {
  const action = 'Check mobile PageSpeed, compress the hero image and review slow server responses.';
  if (html && fresh(a.fetched_at, now) && fresh(a.psi_at, now) && Number.isFinite(a.lcp) && a.lcp > 0) {
    return check('speed', 'Load speed', action, 'PageSpeed Insights', a.psi_at, a.lcp > 2500 ? 'review' : 'pass',
      'Mobile Largest Contentful Paint was ' + Math.round(a.lcp) + ' ms. Aim for 2500 ms or less.');
  }
  const full = Number.isFinite(a?.load_ms) && a.load_ms >= 0;
  const ms = full ? a.load_ms : a?.ttfb_ms;
  const known = html && Number.isFinite(ms) && ms >= 0;
  const slow = (full && ms > 3000) || a?.ttfb_ms > 1500;
  return auditCheck(a, now, 'speed', 'Load speed', action, known && (slow ? 'review' : 'pass'),
    (full ? 'HTML fetch' : 'First byte') + ' took ' + ms + ' ms. Browser rendering is unmeasured.');
}

function metaChecks({audit:a}, now, html, live) {
  const useLive = live && (!html || !fresh(a.fetched_at, now) || live.published_at > a.fetched_at);
  const seo = live?.pageSeo;
  const hasTitle = useLive ? text(seo?.title) || live.has_title : a?.has_title;
  const hasDescription = useLive ? text(seo?.description) || text(live.siteSeo?.description) : a?.has_description;
  const blocked = useLive ? seo?.noindex || live.siteSeo?.noindex : a?.noindex;
  const result = (id, label, action, status, detail) => useLive
    ? check(id, label, action, 'Published homepage', live.published_at, status, detail)
    : auditCheck(a, now, id, label, action, html && status, detail);
  return [
    result('title', 'Page title', 'Name your main service and location in the homepage title.',
      hasTitle ? 'pass' : 'review', hasTitle ? 'The homepage has a title.' : 'The homepage title is missing.'),
    result('description', 'Meta description', 'Summarize the offer and give customers a reason to call.',
      hasDescription ? 'pass' : 'review', hasDescription ? 'A meta description is present.' : 'The meta description is missing.'),
    result('indexability', 'Indexing directive', 'Remove noindex if the homepage should appear in search.',
      blocked ? 'urgent' : 'pass', blocked ? 'The homepage requests no indexing.' : 'No noindex directive was detected.'),
  ];
}

function discovery(a, now) {
  const found = a?.robots === 'present';
  const checked = found || a?.robots === 'missing' || /^http [1-5]\d\d$/.test(a?.robots);
  const block = list(a?.rules?.disallow).includes('/') && !list(a?.rules?.allow).includes('/');
  const mapped = a?.sitemap === 'present' && a?.sitemapCount > 0;
  return [
    auditCheck(a, now, 'robots', 'Robots.txt', 'Check crawler access to the homepage and public service pages.',
      checked && (!found ? 'review' : block ? 'urgent' : 'pass'),
      !found ? 'The audit could not read robots.txt.' : block ? 'A wildcard rule blocks the root path.' : 'The audit found robots.txt.'),
    auditCheck(a, now, 'sitemap', 'XML sitemap', 'Publish a sitemap with public pages and submit it in Search Console.',
      (a?.sitemap === 'present' || a?.sitemap === 'missing') && (mapped ? 'pass' : 'review'),
      mapped ? 'The sitemap included URLs.' : 'The audit found no sitemap URLs.'),
  ];
}

function searchMatch(target, host, protocol) {
  if (!host || !text(target)) return false;
  if (target.startsWith('sc-domain:')) {
    const domain = target.slice(10).toLowerCase();
    return host === domain || host.endsWith('.' + domain);
  }
  const prefix = parseWebAddress(target);
  return prefix?.hostname === host && prefix.protocol === protocol && prefix.pathname === '/' && !prefix.search;
}

function connections({host, primary, audit, wp}, project, now) {
  const connected = project.google_status === 'connected';
  const matched = searchMatch(project.search_target, host, audit?.url.protocol || 'https:');
  const configured = connected && matched;
  const analytics = connected && Boolean(project.analytics_target);
  const at = project.target_at || project.connector_at;
  const wpError = wp?.last_status === 'error' && fresh(wp.last_tested_at, now);
  return [
    check('search-console', 'Search Console', 'Connect Google and select a Search Console property covering the homepage.',
      'Google settings', at, configured ? 'pass' : host ? 'review' : 'unknown',
      configured ? 'A connected Google account has a matching property selected.' :
        !host ? 'No domain to match yet.' : !connected ? 'Google is disconnected.' : 'The selected property does not cover this homepage.'),
    check('analytics', 'Google Analytics', 'Select the GA4 property and confirm a visit in Realtime.',
      'Google settings', at, !primary ? 'unknown' : analytics ? 'pass' : 'review',
      !primary ? 'The business setting cannot confirm tracking on this site.' : analytics
        ? 'A GA4 property is selected for the business. Live tracking is unverified.' : 'Connect Google and select a GA4 property.'),
    check('wordpress', 'WordPress updates', 'If using WordPress, back up first and review core, theme and plugin updates in the dashboard.',
      wp ? 'WordPress connection' : 'Manual check', wp?.last_tested_at, wpError ? 'review' : 'unknown',
      wpError ? 'The latest connection test failed. Update status is unknown.' : 'Installed versions and available updates need manual confirmation.'),
  ];
}

function trust(live, audit) {
  const elements = list(live?.sections).filter(s => s && !s.hide_mobile)
    .flatMap(s => list(s.columns)).flatMap(c => list(c?.elements)).filter(e => e && !e.hide_mobile);
  const contact = elements.some(e => (e.type === 'button' && (!e.action || e.action === 'link')
    && /^(tel:|sms:|mailto:)\S+/i.test(e.href)) || (e.type === 'form' && /^[a-f0-9]{64}$/.test(e.form_token)));
  const proof = elements.some(e => e.type === 'testimonial' && list(e.items).some(i => text(i?.quote) && text(i?.name)));
  let area = false;
  try {
    const schema = JSON.parse(live?.pageSeo?.schema || '[]');
    const named = item => text(item) || text(item?.name);
    area = [schema].flat().some(s => [s?.areaServed].flat().some(named));
  } catch { /* malformed schema is never positive evidence */ }
  // The audit records the names of populated schema fields. It cannot
  // confirm that a customer can see them or that a form reaches the team.
  const keys = new Set(list(audit?.markup).flatMap(node => list(node?.keys)));
  const result = (id, label, action, ok, detail, fields, hint) => {
    if (id === 'contact' && audit?.insecureForms > 0) {
      return check(id, label, 'Change form destinations to HTTPS and test a submission.', 'Site audit', audit.fetched_at,
        'urgent', 'A homepage form sends visitor details to an HTTP address.');
    }
    if (ok) return check(id, label, action, 'Published homepage', live.published_at, 'pass', detail);
    if (fields.some(field => keys.has(field))) return check(id, label, action, 'Homepage markup', audit.fetched_at, 'review', hint);
    return check(id, label, action, 'Manual check', null, 'unknown', 'Confirm this on the live mobile homepage.');
  };
  return [
    result('contact', 'Contact options', 'Test tap-to-call and submit a quote request. Confirm the team receives it.',
      contact, 'The mobile layout includes a contact link or form. Test delivery.',
      ['telephone','email'], 'Contact details appear in structured data. Check that customers can find and use them.'),
    result('proof', 'Customer trust', 'Show genuine reviews, completed work and current licensing or insurance where applicable.',
      proof, 'The mobile layout includes an attributed testimonial. Confirm permission to publish.',
      ['review','aggregateRating'], 'Review markup was found. Verify that matching reviews are visible.'),
    result('service-area', 'Service area', 'Name the towns served and confirm local availability, hours and contact details.',
      area, 'The homepage schema names a service area. Verify the visible coverage information.',
      ['areaServed','serviceArea'], 'Coverage appears in structured data. Check that visitors can see the towns served.'),
  ];
}

export function healthChecks(site, project, now) {
  const {audit:a, native:n} = site;
  const same = a?.final && a.final.hostname.replace(/^www\./,'') === site.host.replace(/^www\./,'');
  const reachable = same && !a.failed && a.status >= 200 && a.status < 300 && a.status !== 204;
  const html = reachable && !a.too_large && /^(text\/html|application\/xhtml\+xml)(;|$)/i.test(a.content_type);
  const live = n?.status === 'published' && (!n.domain || n.dns_status === 'verified')
    && Array.isArray(n.sections) && n.published_at ? n : null;
  return [
    availability(site, now, reachable, same), https(site, now, reachable), speed(a, now, html),
    ...metaChecks(site, now, html, live), ...discovery(a, now), ...connections(site, project, now),
    ...trust(live, html && fresh(a.fetched_at, now) && (!live || a.fetched_at >= live.published_at) ? a : null),
  ];
}

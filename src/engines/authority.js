// RankHub Authority + toxicity heuristic.
//
// Authority = DataForSEO Backlinks `rank` (0-1000 by default, `rank_scale`
// one_thousand) normalised to 0-100. bulk_ranks / summary / referring_domains all
// carry it. We never invent one: no rank -> null.
//
// Toxicity is our own heuristic over the fields of one backlink item
// (backlinks/backlinks/live) or one referring-domain item. Every point is listed in
// `reasons` so the audit table can show WHY a link was flagged.
export const TOXIC_THRESHOLD = 60;
export const SUSPECT_THRESHOLD = 30;

export const SPAM_TLDS = new Set(['xyz', 'top', 'club', 'work', 'buzz', 'icu', 'pw', 'cf', 'ga', 'gq', 'ml', 'tk', 'loan', 'win', 'bid', 'stream', 'download', 'racing', 'faith', 'review', 'cricket', 'party', 'science', 'date', 'trade', 'accountant', 'men', 'gdn', 'kim', 'wang', 'zip', 'mov', 'cyou', 'monster', 'rest', 'fit', 'quest', 'sbs', 'cfd', 'lol', 'boats', 'surf', 'cam', 'link', 'click', 'host', 'site', 'online', 'live', 'space', 'website']);

const SPAM_ANCHOR = /\b(viagra|cialis|casino|poker|betting|slots?|porn|xxx|sex|escort|payday|loans?|essay writing|replica|cheap (?:pills|meds)|crypto giveaway|forex signals|weight loss pills)\b/i;

export const POINTS = Object.freeze({
  lowAuthority: 30,     // domain rank < 50 / 1000
  weakAuthority: 15,    // domain rank < 200 / 1000
  spamTld: 20,
  anchorSpam: 25,
  linkFarmPage: 15,     // 100+ external links on the linking page
  sharedIp: 15,         // 3+ referring domains in the set share one IP
  sharedSubnet: 10,     // 5+ referring domains in the set share one /24
  dfsSpamScore: 20,     // DataForSEO backlink_spam_score >= 50
  sitewide: 5,          // links_count >= 100 from the same domain (sitewide footer/sidebar)
});

export function authority(rank, scale = 'one_thousand') {
  if (rank == null || Number.isNaN(Number(rank))) return null;
  const r = Number(rank);
  if (scale === 'one_hundred') return Math.round(Math.max(0, Math.min(100, r)));
  return Math.round(Math.max(0, Math.min(100, r / 10)));
}

export function subnetOf(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const m = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(ip.trim());
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

// Pre-pass over the whole set: how many distinct referring domains sit on each IP / subnet.
export function networkCounts(items) {
  const ip = new Map();
  const subnet = new Map();
  for (const it of items) {
    const d = it.domain_from || it.domain || null;
    const a = it.domain_from_ip || it.ip || it.info?.ip_address || null;
    if (!d || !a) continue;
    if (!ip.has(a)) ip.set(a, new Set());
    ip.get(a).add(d);
    const s = subnetOf(a);
    if (s) {
      if (!subnet.has(s)) subnet.set(s, new Set());
      subnet.get(s).add(d);
    }
  }
  return { ip, subnet };
}

/**
 * score(item, net) -> { score, level: 'toxic'|'suspect'|'clean', reasons[] }
 * item: a backlinks/backlinks item (domain_from, tld_from, domain_from_rank, anchor,
 * page_from_external_links, domain_from_ip, backlink_spam_score, links_count) or a
 * referring_domains item (domain, rank, backlinks_spam_score) — field names differ so
 * both are read.
 */
export function score(item, net = null) {
  const reasons = [];
  let s = 0;
  const rank = item.domain_from_rank ?? item.rank ?? null;
  if (rank != null) {
    if (rank < 50) { s += POINTS.lowAuthority; reasons.push(`low authority (${authority(rank)}/100)`); }
    else if (rank < 200) { s += POINTS.weakAuthority; reasons.push(`weak authority (${authority(rank)}/100)`); }
  }
  const dom = item.domain_from || item.domain || '';
  const tld = (item.tld_from || dom.split('.').pop() || '').toLowerCase();
  if (tld && SPAM_TLDS.has(tld)) { s += POINTS.spamTld; reasons.push(`.${tld} TLD`); }
  if (item.anchor && SPAM_ANCHOR.test(item.anchor)) { s += POINTS.anchorSpam; reasons.push('spam anchor text'); }
  if ((item.page_from_external_links ?? 0) >= 100) { s += POINTS.linkFarmPage; reasons.push(`${item.page_from_external_links} external links on the page`); }
  const ip = item.domain_from_ip || item.ip || null;
  if (net && ip) {
    const n = net.ip.get(ip)?.size || 0;
    if (n >= 3) { s += POINTS.sharedIp; reasons.push(`${n} referring domains on one IP`); }
    else {
      const sn = subnetOf(ip);
      const m = sn ? net.subnet.get(sn)?.size || 0 : 0;
      if (m >= 5) { s += POINTS.sharedSubnet; reasons.push(`${m} referring domains on one /24 subnet`); }
    }
  }
  const spam = item.backlink_spam_score ?? item.backlinks_spam_score ?? null;
  if (spam != null && spam >= 50) { s += POINTS.dfsSpamScore; reasons.push(`DataForSEO spam score ${spam}`); }
  if ((item.links_count ?? 0) >= 100) { s += POINTS.sitewide; reasons.push(`sitewide (${item.links_count} links)`); }
  s = Math.min(100, s);
  return { score: s, level: s >= TOXIC_THRESHOLD ? 'toxic' : s >= SUSPECT_THRESHOLD ? 'suspect' : 'clean', reasons };
}

export function audit(items) {
  const net = networkCounts(items);
  const scored = items.map((it) => ({ item: it, ...score(it, net) }));
  const counts = { toxic: 0, suspect: 0, clean: 0 };
  for (const s of scored) counts[s.level]++;
  return { scored, counts, net };
}

export function explain() {
  return `RankHub Authority = DataForSEO Backlinks rank (0-1000) ÷ 10, rounded. Toxicity adds points per signal and caps at 100: low authority (rank < 50) ${POINTS.lowAuthority}, weak authority (rank < 200) ${POINTS.weakAuthority}, spam TLD ${POINTS.spamTld}, spam anchor text ${POINTS.anchorSpam}, linking page with 100+ external links ${POINTS.linkFarmPage}, 3+ referring domains on one IP ${POINTS.sharedIp}, 5+ on one /24 subnet ${POINTS.sharedSubnet}, DataForSEO spam score ≥ 50 ${POINTS.dfsSpamScore}, sitewide (100+ links from one domain) ${POINTS.sitewide}. ≥ ${TOXIC_THRESHOLD} = toxic, ≥ ${SUSPECT_THRESHOLD} = suspect. The IP/subnet signals are counted inside the fetched set only, so they understate on small pulls.`;
}

// BUG-033: ONE verdict and ONE authority per linking domain, shared by Referring Domains and Backlink Audit.
// Input: backlink items (domain_from, domain_from_rank, backlink_spam_score, tld_from, domain_from_ip, anchor, ...) and/or
// referring-domain items (domain, rank, backlinks_spam_score), mixed freely. Signals are folded per root domain (highest
// rank, highest spam score, any spam anchor, the worst linking page) and scored once, so two pages that pass the same
// items get the same level, score and authority. The tools pass the union of both pages' cached lists.
export function domainVerdicts(items, { rootOf = (d) => String(d || '').toLowerCase().replace(/^www\./, '') } = {}) {
  const net = networkCounts(items || []);
  const agg = new Map();
  for (const it of items || []) {
    const root = rootOf(it.domain_from || it.domain || '');
    if (!root) continue;
    const a = agg.get(root) || { root, rank: null, spam: null, tld: null, ip: null, anchor: null, ext: 0, links: 0 };
    const rank = it.domain_from_rank ?? it.rank ?? null;
    if (rank != null && !Number.isNaN(Number(rank))) a.rank = a.rank == null ? Number(rank) : Math.max(a.rank, Number(rank));
    const spam = it.backlink_spam_score ?? it.backlinks_spam_score ?? null;
    if (spam != null && !Number.isNaN(Number(spam))) a.spam = a.spam == null ? Number(spam) : Math.max(a.spam, Number(spam));
    a.tld = a.tld || (it.tld_from || root.split('.').pop() || '').toLowerCase();
    a.ip = a.ip || it.domain_from_ip || it.ip || null;
    if (!a.anchor && it.anchor && SPAM_ANCHOR.test(it.anchor)) a.anchor = it.anchor;
    a.ext = Math.max(a.ext, Number(it.page_from_external_links) || 0);
    a.links = Math.max(a.links, Number(it.links_count) || 0);
    agg.set(root, a);
  }
  const out = new Map();
  for (const a of agg.values()) {
    const v = score({ domain: a.root, rank: a.rank, tld_from: a.tld, backlinks_spam_score: a.spam, ip: a.ip, anchor: a.anchor, page_from_external_links: a.ext, links_count: a.links }, net);
    out.set(a.root, { ...v, authority: authority(a.rank), rank: a.rank });
  }
  return out;
}

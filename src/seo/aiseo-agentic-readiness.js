// src/seo/aiseo-agentic-readiness.js — Parity #4 + claude-seo handoff port:
// 1. Deterministic `robots.txt` AI crawler matrix separating live search/citation
//    bots (OAI-SearchBot, PerplexityBot, Claude-SearchBot, Bingbot) from training
//    crawlers (GPTBot, ClaudeBot, Google-Extended, Applebot-Extended, CCBot).
// 2. `/llms.txt` validator and stored-facts-only `/llms.txt` generator (zero invented claims).

export const AI_BOT_CATALOG = Object.freeze([
  { token: 'OAI-SearchBot', owner: 'OpenAI', role: 'search_citation', recommended: 'allow' },
  { token: 'ChatGPT-User', owner: 'OpenAI', role: 'user_browse', recommended: 'allow' },
  { token: 'GPTBot', owner: 'OpenAI', role: 'training', recommended: 'optional' },
  { token: 'PerplexityBot', owner: 'Perplexity', role: 'search_citation', recommended: 'allow' },
  { token: 'Perplexity-User', owner: 'Perplexity', role: 'user_browse', recommended: 'allow' },
  { token: 'Claude-SearchBot', owner: 'Anthropic', role: 'search_citation', recommended: 'allow' },
  { token: 'ClaudeBot', owner: 'Anthropic', role: 'training', recommended: 'optional' },
  { token: 'Google-Extended', owner: 'Google', role: 'training', recommended: 'optional' },
  { token: 'Googlebot', owner: 'Google', role: 'search_citation', recommended: 'allow' },
  { token: 'Bingbot', owner: 'Microsoft', role: 'search_citation', recommended: 'allow' },
  { token: 'Applebot-Extended', owner: 'Apple', role: 'training', recommended: 'optional' },
  { token: 'CCBot', owner: 'Common Crawl', role: 'training', recommended: 'optional' },
]);

/**
 * Parses robots.txt into user-agent groups and evaluates root ('/') access
 * for each bot in AI_BOT_CATALOG. Flags any blocked `search_citation` bot as critical.
 */
export function auditRobotsForAiBots(robotsText = '') {
  const lines = String(robotsText || '').split(/\r?\n/);
  const groups = new Map();
  let currentAgents = [];
  let sawRule = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();

    if (key === 'user-agent') {
      if (sawRule) {
        currentAgents = [];
        sawRule = false;
      }
      const agent = val.toLowerCase();
      if (agent) {
        currentAgents.push(agent);
        if (!groups.has(agent)) groups.set(agent, []);
      }
    } else if ((key === 'disallow' || key === 'allow') && currentAgents.length) {
      sawRule = true;
      for (const agent of currentAgents) {
        groups.get(agent).push({ directive: key, path: val });
      }
    }
  }

  const evalRoot = (rules = []) => {
    // Longest matching rule for '/' wins; Allow wins ties over Disallow.
    let matched = null;
    for (const r of rules) {
      if (r.path === '' && r.directive === 'disallow') continue; // empty Disallow = allow all
      if (r.path === '/' || r.path === '/*') {
        if (!matched || r.path.length > matched.path.length || (r.path.length === matched.path.length && r.directive === 'allow')) {
          matched = r;
        }
      }
    }
    if (!matched) return 'allowed';
    return matched.directive === 'disallow' ? 'blocked' : 'allowed';
  };

  const wildcardRules = groups.get('*') || [];
  const bots = AI_BOT_CATALOG.map((b) => {
    const specific = groups.get(b.token.toLowerCase());
    const status = specific ? evalRoot(specific) : evalRoot(wildcardRules);
    const source = specific ? b.token : (wildcardRules.length ? '*' : 'default');
    const severity = b.recommended === 'allow' && status === 'blocked' ? 'critical' : 'ok';
    return { ...b, status, matched_rule: source, severity };
  });

  const criticalBlocks = bots.filter((b) => b.severity === 'critical');
  return {
    present: String(robotsText || '').trim().length > 0,
    bots,
    critical_blocks: criticalBlocks,
    search_bots_ready: criticalBlocks.length === 0,
  };
}

/**
 * Validates an existing `/llms.txt` document against the llms.txt specification.
 */
export function auditLlmsTxt(llmsText = '') {
  const raw = String(llmsText || '').trim();
  if (!raw) {
    return {
      present: false,
      valid: false,
      has_h1: false,
      has_summary: false,
      section_count: 0,
      link_count: 0,
      issues: ['No /llms.txt file found on site.'],
    };
  }

  const lines = raw.split(/\r?\n/);
  const hasH1 = lines.some((l) => /^#\s+\S+/.test(l));
  const hasSummary = lines.some((l) => /^>\s+\S+/.test(l));
  const sectionCount = lines.filter((l) => /^##\s+\S+/.test(l)).length;
  const linkCount = (raw.match(/\[[^\]]+\]\(https?:\/\/[^)]+\)/g) || []).length;

  const issues = [];
  if (!hasH1) issues.push('Missing top-level # Business Name heading.');
  if (!hasSummary) issues.push('Missing > one-sentence summary blockquote.');
  if (sectionCount === 0) issues.push('Missing ## section headings (e.g. Services, Key Pages).');
  if (linkCount === 0) issues.push('No absolute Markdown links [Title](https://...) found.');

  return {
    present: true,
    valid: issues.length === 0,
    has_h1: hasH1,
    has_summary: hasSummary,
    section_count: sectionCount,
    link_count: linkCount,
    issues,
  };
}

/**
 * Generates a clean `/llms.txt` draft from STORED facts only.
 * Never invents prices, years, certifications, or service areas.
 */
export function generateLlmsTxtDraft({
  businessName = '',
  domain = '',
  summary = '',
  phone = '',
  address = '',
  license = '',
  services = [],
  areas = [],
  pages = [],
} = {}) {
  const name = String(businessName || domain || '').trim();
  const missing = [];
  if (!name) missing.push('businessName');
  if (!summary) missing.push('summary');

  const lines = [];
  lines.push(`# ${name || '[Business Name]'}`);
  lines.push('');
  if (summary) {
    lines.push(`> ${String(summary).trim()}`);
    lines.push('');
  }

  const facts = [];
  if (domain) facts.push(`- Website: https://${String(domain).replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`);
  if (phone) facts.push(`- Phone: ${String(phone).trim()}`);
  if (address) facts.push(`- Address: ${String(address).trim()}`);
  if (license) facts.push(`- License: ${String(license).trim()}`);
  if (areas && areas.length) facts.push(`- Service Areas: ${areas.map((a) => String(a).trim()).filter(Boolean).join(', ')}`);
  if (facts.length) {
    lines.push('## Verified Business Facts');
    lines.push(...facts);
    lines.push('');
  }

  const cleanServices = (services || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (cleanServices.length) {
    lines.push('## Services');
    for (const s of cleanServices) lines.push(`- ${s}`);
    lines.push('');
  }

  const cleanPages = (pages || []).filter((p) => p && p.url && /^https?:\/\//i.test(p.url));
  if (cleanPages.length) {
    lines.push('## Key Pages');
    for (const p of cleanPages.slice(0, 25)) {
      const label = String(p.title || p.url).trim();
      const note = p.description ? `: ${String(p.description).trim()}` : '';
      lines.push(`- [${label}](${p.url})${note}`);
    }
    lines.push('');
  }

  return {
    draft: `${lines.join('\n').trim()}\n`,
    unfinished: missing.length > 0 || cleanPages.length === 0,
    missing,
  };
}

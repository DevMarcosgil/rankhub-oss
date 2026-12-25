// AISEO-171: deterministic draft from the queue and matching saved evidence only.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

const DAY = 86_400_000;
export const ACTION_BRIEF_EVIDENCE_DAYS = 90;
const MAX_ROWS = 250;
const MAX_QUESTIONS = 6;
const MAX_CITATIONS = 8;

function str(value, max) {
  if (typeof value !== 'string' || value.length > max) return null;
  return value.trim() || null;
}

function normalized(value, max) {
  return str(value, max)?.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase() ?? null;
}

function naturalId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

function locale(value) {
  return naturalId(value) ?? normalized(value, 100);
}

function safeUrl(value) {
  const text = str(value, 2048);
  if (!text || !/^https?:\/\//i.test(text) || /[\\\s\u0000-\u001f\u007f]/u.test(text)) return null;
  try {
    const url = new URL(text);
    const host = url.hostname.toLowerCase().replace(/\.$/u, '');
    if (!['https:', 'http:'].includes(url.protocol) || !host.includes('.') || isIP(host) || /\.(?:localhost|local|internal)$/u.test(host) || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

function domainOf(value) {
  const text = str(value, 2048);
  const href = text && safeUrl(text.includes('://') ? text : `https://${text}`);
  return href ? new URL(href).hostname.toLowerCase().replace(/^www\./u, '').replace(/\.$/u, '') : null;
}

function timestamp(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const millis = new Date(value).getTime();
    return Number.isFinite(millis) ? millis : null;
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?)?$/u.test(value)) return null;
  const day = new Date(value.slice(0, 10));
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  const dateTime = value.replace(' ', 'T');
  const ms = Date.parse(value.length === 10 || /(?:Z|[+-]\d{2}:\d{2})$/u.test(dateTime) ? dateTime : `${dateTime}Z`);
  return Number.isFinite(ms) ? ms : null;
}

function parsed(value) {
  if (typeof value !== 'string') return value;
  if (value.length > 100_000) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function fresh(value, now) {
  const at = timestamp(value);
  return at != null && at <= now && now - at <= ACTION_BRIEF_EVIDENCE_DAYS * DAY ? at : null;
}

export function actionBriefKey(action) {
  if (!action || typeof action !== 'object') return null;
  const tuple = [
    str(action.source, 80), str(action.type, 100), str(action.page, 2048),
    str(action.query, 700), str(action.title, 500),
  ];
  if (!tuple[0] || !tuple[1] || !tuple[4]) return null;
  // Do not give oversized/malformed supplied targets the same key as genuinely absent ones.
  if ((action.page != null && !tuple[2]) || (action.query != null && !tuple[3])) return null;
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

function collectQuestions(savedBriefs, scope) {
  const out = { peopleAlsoAsk: [], relatedSearches: [] };
  if (!scope.proven || !Array.isArray(savedBriefs)) return out;
  const matches = [];
  for (const row of savedBriefs.slice(0, MAX_ROWS)) {
    if (naturalId(row?.project_id) !== scope.projectId) continue;
    const docId = naturalId(row.id);
    const at = fresh(row.created_at, scope.now);
    const meta = parsed(row.meta);
    if (!docId || at == null || normalized(meta?.keyword, 700) !== scope.query || locale(meta?.location) !== scope.location) continue;
    matches.push({ docId, at, serp: meta.serp });
  }
  matches.sort((a, b) => b.at - a.at || a.docId.localeCompare(b.docId));
  const categories = [
    ['peopleAlsoAsk', 'paa', 'Google People Also Ask'],
    ['relatedSearches', 'related', 'Google related searches'],
  ];
  for (const [key, field, source] of categories) {
    const seen = new Set();
    for (const { docId, at, serp } of matches) {
      if (out[key].length >= MAX_QUESTIONS) break;
      const values = Array.isArray(serp?.[field]) ? serp[field].slice(0, 50) : [];
      for (const value of values) {
        const text = str(value, 280);
        const term = normalized(text, 280);
        if (!term || seen.has(term)) continue;
        seen.add(term);
        out[key].push({ text, source, observedAt: new Date(at).toISOString(), briefId: docId });
        if (out[key].length >= MAX_QUESTIONS) break;
      }
    }
  }
  return out;
}

function collectCitations(citationRuns, scope, excludeDomains) {
  if (!scope.proven || !Array.isArray(citationRuns)) return [];
  const matches = [];
  for (const row of citationRuns.slice(0, MAX_ROWS)) {
    if (naturalId(row?.project_id) !== scope.projectId || row.engine !== 'chatgpt_ui' || row.via !== 'dataforseo' || row.error != null) continue;
    const runId = naturalId(row.id);
    const at = fresh(row.run_at, scope.now);
    if (!runId || at == null || normalized(row.prompt, 700) !== scope.query || locale(row.location) !== scope.location) continue;
    const values = parsed(row.cited_urls);
    if (Array.isArray(values)) matches.push({ runId, at, values });
  }
  matches.sort((a, b) => b.at - a.at || a.runId.localeCompare(b.runId));
  const out = [];
  const seen = new Set();
  for (const { runId, at, values } of matches) {
    for (const value of values.slice(0, 50)) {
      const url = safeUrl(value);
      const domain = url && domainOf(url);
      if (!domain || excludeDomains.some(own => domain === own || domain.endsWith(`.${own}`)) || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, domain, source: 'ChatGPT UI scraper · structured source link', observedAt: new Date(at).toISOString(), runId });
      if (out.length >= MAX_CITATIONS) return out;
    }
  }
  return out;
}

function strategy(source, type, projectId, page, query) {
  const inProject = path => projectId ? `${path}?project=${projectId}` : path;
  if (source === 'gbp') return {
    briefType: 'profile',
    facts: ['Verify the current Business Profile details and the exact field the audit flagged.'],
    steps: [{ label: 'Open GBP Optimizer', href: inProject('/local/gbp-optimizer'), detail: 'Compare the draft with the audit and confirm the exact edit before applying it manually.' }],
  };
  if (source === 'citations') return {
    briefType: 'directory',
    facts: ['Verify the public name, approved phone, canonical site, and whether the street address should be public.'],
    steps: [{ label: 'Open Listings', href: inProject('/local/listings'), detail: 'Check the existing listing and claim status. Decide whether a manual correction is necessary.' }],
  };
  if (source === 'backlinks') return {
    briefType: 'link',
    facts: ['Verify the source page, whether it already links, and its relationship to the business.'],
    steps: [{ label: 'Open Backlink Audit', href: inProject('/seo/backlink-audit'), detail: 'Confirm the referring page and link status before deciding what to do; nothing here contacts anyone or disavows links.' }],
  };
  if (!query || /audit|index|redirect|internal-link|crawl/i.test(type)) return {
    briefType: 'technical',
    facts: ['Confirm the affected URL and issue in the latest crawl, and verify the expected result after the fix.'],
    steps: [{ label: 'Open Site Audit', href: inProject('/seo/site-audit'), detail: 'Compare the action with the exact issue and page, then review the proposed change.' }],
  };
  return {
    briefType: 'content',
    facts: ['Verify the intended reader, service scope and location before writing.', 'Include only approved first-party examples, dates, measurements, or prices with a source.'],
    steps: [page ? { label: 'Open target page', href: page, detail: 'Compare its current answer and supporting evidence with this brief.' } : null,
      { label: 'Open SEO Optimizer', href: inProject('/seo/optimizer'), detail: 'Check the action’s measurement basis and decide what to draft. Keep unsupported claims as verification items.' }].filter(Boolean),
  };
}

function draftText(fix) {
  const titles = Array.isArray(fix?.draftTitles) ? fix.draftTitles.slice(0, 5).map(v => str(v, 500)).filter(Boolean) : [];
  return [
    str(fix?.draft, 6000),
    ...titles,
    str(fix?.draftMeta, 700),
    str(fix?.note, 1000),
  ].filter(Boolean).join('\n') || null;
}

export function buildActionBrief(action, { projectId, location, savedBriefs, citationRuns, now = new Date(), ownDomain } = {}) {
  const key = actionBriefKey(action);
  if (!key) return null;
  const type = str(action.type, 100);
  const source = str(action.source, 80);
  const title = str(action.title, 500);
  const query = str(action.query, 700);
  const page = safeUrl(action.page);
  const why = str(action.why, 2000);
  const gainBasis = str(action.gainBasis, 1200);
  const scope = { projectId: naturalId(projectId), query: normalized(query, 700), location: locale(location), now: timestamp(now) };
  scope.proven = Boolean(scope.projectId && scope.query && scope.location && scope.now != null);
  const { briefType, facts, steps: nextSteps } = strategy(source, type, scope.projectId, page, query);
  const questions = collectQuestions(savedBriefs, scope);
  const own = [domainOf(ownDomain), domainOf(page)].filter(Boolean);
  const competitorCitations = own.length ? collectCitations(citationRuns, scope, own) : [];
  const missing = [];
  const suggested = [];
  if (query && (!questions.peopleAlsoAsk.length || !questions.relatedSearches.length)) {
    missing.push('No complete set of matching recent saved Google questions and related searches. Missing rows are unknown, not zero.');
    if (!questions.peopleAlsoAsk.length) suggested.push({
      text: `What should a customer verify before acting on advice about “${query}”?`,
      source: 'Suggested question · not observed',
    });
  }
  if (query && !competitorCitations.length) missing.push('No matching recent structured ChatGPT UI source links were verified for this project, query and locale.');
  if (action.page && !page) missing.push('The queue target cannot be opened as a safe HTTP(S) link.');
  const dataToInclude = [
    why ? { status: 'queue_evidence', text: why } : null,
    gainBasis ? { status: 'estimate', text: gainBasis } : null,
    ...facts.map(text => ({ status: 'verify_before_use', text })),
  ].filter(Boolean);
  return {
    key, title, source, type, briefType,
    target: { page, query },
    why,
    draft: draftText(action.fix),
    estimatedGain: Number.isFinite(action.gain) && action.gain >= 0 ? action.gain : null,
    gainBasis,
    questions: { ...questions, suggested },
    competitorCitations,
    dataToInclude,
    missing,
    nextSteps,
    disclaimer: 'Draft only. Estimates are not observed gains. Saved Google questions are not model fan-outs; cited sites are observed source links, not proof of competitor status or an endorsement. No external call, publication, send, or submission.',
  };
}

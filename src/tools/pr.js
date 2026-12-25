import { priceHint, priceText, showPrices } from '../simple/prices.js';
// AI PR toolkit (phase E). Media monitoring = Google News SERP (DataForSEO) stored in
// `mentions` by the news_watch job; AI-cited media = domains the LLM engines cite in
// ai_runs; media lists are our own tables; outreach email is handed to GoHighLevel;
// contact search reads only the selected project's saved media lists.
import { can } from '../security.js';
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import * as mail from '../integrations/mail.js';
import { isConfigured as ghlConfigured } from '../integrations/ghl.js';
import fs from 'node:fs';
import path from 'node:path';
import { brandTerms, competitorTerms } from '../jobs/news_watch.js';
import { registerJob, enqueue } from '../jobs.js';
import { ENGINES, DEFAULT_ENGINE_KEYS, engineStatus, quoteEngine, runOne } from '../jobs/ai_run.js';
import { isConfigured as claudeReady, needsClaude, complete as claudeComplete } from '../integrations/claude.js';
import { htmlToText, fetchPage, tokenize } from '../engines/content-text.js';
import { licencesFor } from '../engines/brand-voice.js';
// ---- r12-seo ---- BUG-039 (PR #120 residual): grounding redirect hosts are never a cited domain on PR pages.
import { cleanCited } from '../integrations/llm-direct.js';
// ---- r13-seo ---- API backlog #10: in-app rank-move alerts (rank_alerts) and per-project thresholds.
import { ruleFor, saveRule, cleanRule, listRankAlerts } from '../engines/rank-alerts.js';
import { listFeatureAlerts } from '../engines/rank-feature-alerts.js';
import { FEATURE_ALERT_LABELS } from '../engines/serp-ownership.js';
const citedOf = (v) => cleanCited(parseJson(v));

// Injectable for tests: Claude, the homepage fetch and the facts file.
export const deps = {
  claude: (args) => claudeComplete(args),
  fetchPage: (url) => fetchPage(url),
  factsFile: () => path.join(config.root, 'data', 'facts.json'),
};

function noProject() {
  return { state: 'empty', message: 'Create a project first.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

function parseJson(v) { if (v == null) return []; if (Array.isArray(v)) return v; try { return JSON.parse(v) || []; } catch { return []; } }

// ---------- Dashboard ----------
registerTool('pr/dashboard', async ({ project, workspace }) => {
  if (!project) return noProject();
  const week = await one('SELECT COUNT(*) AS n FROM mentions WHERE project_id = ? AND found_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)', [project.id]);
  const total = await one('SELECT COUNT(*) AS n FROM mentions WHERE project_id = ?', [project.id]);
  const runs = await q('SELECT cited_domains FROM ai_runs WHERE project_id = ? AND error IS NULL AND run_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)', [project.id]);
  const cited = new Set();
  for (const r of runs) for (const d of citedOf(r.cited_domains)) cited.add(d);
  const alert = await one('SELECT * FROM alert_settings WHERE project_id = ?', [project.id]);
  const lists = await one('SELECT COUNT(*) AS n FROM media_lists WHERE workspace_id = ? AND project_id = ?', [workspace.id, project.id]);
  const job = await one('SELECT id, state, run_after, payload FROM jobs WHERE type = "news_watch" AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 1', [project.id]);
  const recent = await q('SELECT title, url, domain, published_at, found_at FROM mentions WHERE project_id = ? ORDER BY found_at DESC LIMIT 10', [project.id]);
  return {
    state: 'ok',
    kpis: [
      { label: 'Mentions this week', value: Number(week.n), sub: `${Number(total.n)} all time` },
      { label: 'AI-cited domains', value: cited.size, sub: 'last 90 days of AI runs' },
      { label: 'Alerts', value: alert?.email ? alert.frequency : 'off', sub: alert?.email ? alert.email : 'set on Alerts & Digests' },
      { label: 'Monitoring job', value: job ? job.state : 'not scheduled', sub: job ? `next ${new Date(job.run_after).toISOString().slice(0, 16).replace('T', ' ')}` : 'start on Media Monitoring' },
    ],
    tables: [{ title: 'Latest mentions', columns: [{ key: 'title', label: 'Title', link: 'url' }, { key: 'domain', label: 'Outlet' }, { key: 'published_at', label: 'Published', kind: 'date' }, { key: 'found_at', label: 'Found', kind: 'date' }], rows: recent, note: recent.length ? undefined : 'No mentions yet. Start monitoring on Media Monitoring.' }],
    source: { name: 'RankHub database (mentions, ai_runs, alert_settings, jobs)', fetchedAt: new Date() },
    computed: `Brand terms watched: ${brandTerms(project).join(', ')}. Media lists in project: ${Number(lists.n)}.`,
  };
});

// ---------- AI-Cited Media ----------
// AI authority (Semrush shows High / Medium per outlet): High = cited by 2+ engines or in a quarter of all answers,
// Medium = cited in 2+ answers, Low = cited once. Computed from our own runs only; it says nothing about the outlet elsewhere.
export function aiAuthority({ citations, engines, answers }) {
  if (engines >= 2 || (answers > 0 && citations / answers >= 0.25)) return 'High';
  return citations >= 2 ? 'Medium' : 'Low';
}

async function citedFromOwnRuns({ project }) {
  if (!project) return noProject();
  const runs = await q('SELECT engine, cited_domains, mentions_brand, run_at FROM ai_runs WHERE project_id = ? AND error IS NULL ORDER BY run_at DESC LIMIT 5000', [project.id]);
  if (!runs.length) return { state: 'empty', message: 'No AI runs yet. Track prompts on AI -> Prompt Tracking; cited domains come from those answers.', actions: [{ label: 'Open Prompt Tracking', href: `/ai/prompt-tracking?project=${project.id}` }], source: { name: 'RankHub database (ai_runs)' } };
  const m = {};
  for (const r of runs) for (const d of new Set(citedOf(r.cited_domains))) {
    const x = m[d] || (m[d] = { domain: d, citations: 0, brandAnswers: 0, engines: new Set(), first: r.run_at, last: r.run_at });
    x.citations++; if (r.mentions_brand) x.brandAnswers++; x.engines.add(r.engine);
    if (r.run_at < x.first) x.first = r.run_at; if (r.run_at > x.last) x.last = r.run_at;
  }
  const totalCitations = Object.values(m).reduce((n, x) => n + x.citations, 0);
  const rows = Object.values(m).map((x) => ({ ...x, trust: totalCitations ? Math.round((x.citations / totalCitations) * 1000) / 10 : 0, authority: aiAuthority({ citations: x.citations, engines: x.engines.size, answers: runs.length }), engines: [...x.engines].join(', '), ours: x.domain === project.domain ? 'yes' : '', addHref: `/pr/media-lists?project=${project.id}&action=add&outlet=${encodeURIComponent(x.domain)}&domain=${encodeURIComponent(x.domain)}` })).sort((a, b) => b.citations - a.citations);
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'Answers exist but carried no sources. Run engines with web search (ChatGPT, Gemini, Perplexity) to collect citations.',
    kpis: [{ label: 'Cited domains', value: rows.length }, { label: 'Answers analysed', value: runs.length }, { label: 'Own domain citations', value: rows.find((r) => r.ours)?.citations || 0 }],
    tables: [{ title: 'Domains the engines cite', columns: [{ key: 'domain', label: 'Domain' }, { key: 'citations', label: 'Citations', align: 'right' }, { key: 'trust', label: 'AI trust share %', align: 'right' }, { key: 'brandAnswers', label: 'In brand answers', align: 'right' }, { key: 'authority', label: 'AI authority' }, { key: 'engines', label: 'Engines' }, { key: 'first', label: 'First seen', kind: 'date' }, { key: 'last', label: 'Last seen', kind: 'date' }, { key: 'add', label: 'Media list', link: 'addHref' }], rows: rows.map((r) => ({ ...r, add: 'add' })) }],
    source: { name: 'RankHub database (ai_runs cited_domains)', fetchedAt: new Date() },
    computed: 'A domain counts once per answer in which the engine cited it (annotations or URLs in the text). AI authority: High = cited by 2+ engines or in 25% of answers, Medium = cited in 2+ answers, Low = once (own runs only). These are the outlets worth pitching: they already feed the machines. AI trust share % = the outlet\'s citations / all citations in the analysed answers (own runs only; small samples move it a lot).',
  };
}

// ---------- Contact Search ----------
registerTool('pr/contact-search', async ({ workspace, project, req, input = {} }) => {
  const auth = req?.auth, qs = req?.query || {};
  if (!auth?.user || !can(auth, 'read') || !workspace?.id || auth.workspace?.id !== workspace.id || qs.share_view === '1')
    return { state: 'empty', statusCode: 403, canExport: false, message: 'Sign in to this workspace to search saved contacts privately.' };
  if (!project) return noProject();
  if (qs.project && String(qs.project) !== String(project.id))
    return { state: 'empty', statusCode: 404, message: 'Choose a project in this workspace.' };
  const base = '/pr/contact-search?project=' + project.id;
  const clear = { label: 'Clear filters', href: base };
  const media = { label: 'Open Media Lists', href: '/pr/media-lists?project=' + project.id };
  const raw = [qs.keyword ?? qs.q ?? input.keyword ?? '', qs.topic ?? '', qs.list ?? '', qs.email ?? '', qs.page ?? '1'];
  const invalid = { state: 'error', statusCode: 400, message: 'Check the filters. Use up to ten words and 191 characters in the keyword search.', actions: [clear] };
  if (raw.some(v => typeof v !== 'string' || v.length > 191 || /[\x00-\x1f]/.test(v))) return invalid;
  const [keyword, topic, list, email, pageText] = raw.map(v => v.trim());
  const words = keyword.split(/\s+/).filter(Boolean);
  if (words.length > 10 || (list && !/^[1-9]\d{0,9}$/.test(list)) || !['', 'saved', 'missing'].includes(email)
      || !/^[1-9]\d{0,5}$/.test(pageText)) return invalid;

  // Scope every count, option and result on the parent list. No address or
  // free-form notes enter the results, search index, query links or exports.
  const from = `FROM media_list_items i JOIN media_lists l ON l.id = i.list_id
    JOIN projects p ON p.id = l.project_id AND p.workspace_id = l.workspace_id
    WHERE l.workspace_id = ? AND l.project_id = ?`;
  const ids = [workspace.id, project.id];
  const hasEmail = "NULLIF(TRIM(i.email), '') IS NOT NULL";
  const parts = [from], values = [...ids];
  for (const word of words) {
    // Literal substring matching. Percent and underscore are ordinary characters.
    parts.push("INSTR(LOWER(CONCAT_WS(' ', i.contact_name, i.outlet, i.domain, i.topic, l.name)), LOWER(?)) > 0");
    values.push(word);
  }
  if (list) { parts.push('l.id = ?'); values.push(Number(list)); }
  if (topic) { parts.push('TRIM(i.topic) = ?'); values.push(topic); }
  if (email) { parts.push('(' + hasEmail + ') = ?'); values.push(email === 'saved' ? 1 : 0); }
  const where = parts.join(' AND ');
  const [counts, lists, topics] = await Promise.all([
    one(`SELECT COUNT(*) AS n, COUNT(NULLIF(TRIM(i.contact_name), '')) AS named, SUM(${hasEmail}) AS saved ${where}`, values),
    q(`SELECT DISTINCT l.id, l.name ${from} ORDER BY l.name, l.id LIMIT 200`, ids),
    q(`SELECT DISTINCT TRIM(i.topic) AS topic ${from} AND TRIM(i.topic) <> '' ORDER BY topic LIMIT 200`, ids),
  ]);
  const total = Number(counts.n), size = 50;
  const pages = Math.ceil(total / size), page = Math.min(Number(pageText), pages || 1);
  const rows = total ? await q(`SELECT i.contact_name AS contact, i.outlet, i.domain, i.topic, l.name AS list,
    IF(${hasEmail}, 'On file', 'Missing') AS emailStatus ${where}
    ORDER BY i.outlet, i.contact_name, l.name, i.id LIMIT 50 OFFSET ?`, [...values, (page - 1) * size]) : [];
  const actions = [];
  const filters = new URLSearchParams();
  for (const [key,value] of Object.entries({ keyword, list, topic, email })) if (value) filters.set(key, value);
  const link = n => base + '&' + new URLSearchParams([...filters, ['page', String(n)]]).toString();
  if (page > 1) actions.push({ label: 'Previous page', href: link(page - 1) });
  if (page < pages) actions.push({ label: 'Next page', href: link(page + 1) });
  if (filters.size) actions.push(clear);
  actions.push(media);
  const computed = 'Only saved entries in this project’s Media Lists are searched. No third-party directory is connected. RankHub never guesses addresses or sends pitches here. Check contact details and permission before outreach.';
  return {
    state: total ? 'ok' : 'empty', actions, headMethod: 'get',
    heading: total ? undefined : !lists.length ? 'No saved outlets in this project.' : 'No matching contacts.',
    message: total ? undefined : !lists.length ? 'Add an outlet or journalist in Media Lists to start searching.' : 'Try fewer words or clear your filters.',
    flash: total ? 'Page ' + page + ' of ' + pages + ' · Each result is one saved list entry. Open Media Lists to review addresses.' : undefined,
    headFields: [
      { type: 'select', name: 'list', label: 'Media list', value: list, options: [{ value: '', label: 'All lists' }, ...lists.map(l => ({ value: l.id, label: l.name }))] },
      { type: 'select', name: 'topic', label: 'Topic', value: topic, options: [{ value: '', label: 'All topics' }, ...topics.map(t => ({ value: t.topic, label: t.topic }))] },
      { type: 'select', name: 'email', label: 'Email', value: email, options: [{ value: '', label: 'Any status' }, { value: 'saved', label: 'On file' }, { value: 'missing', label: 'Missing' }] },
    ],
    kpis: [{ label: 'Matching entries', value: total }, { label: 'Named contacts', value: Number(counts.named) }, { label: 'Email on file', value: Number(counts.saved || 0) }],
    tables: [{ title: 'Saved journalists and outlets', columns: [
      { key: 'contact', label: 'Contact' }, { key: 'outlet', label: 'Outlet' }, { key: 'domain', label: 'Domain' },
      { key: 'topic', label: 'Topic' }, { key: 'list', label: 'List' }, { key: 'emailStatus', label: 'Email' },
    ], rows, rowActions: false, note: total ? 'Counts include all matching pages. Exports cover this page.' : 'No entries to display.' }],
    source: { name: 'Project Media Lists', cost: 0, fetchedAt: new Date() }, computed,
  };
});

// ---------- Media Lists ----------
registerTool('pr/media-lists', async ({ workspace, project, req }) => {
  if (!project) return noProject();
  const qs = req?.query || {}, auth = req?.auth;
  const action = req?.method === 'POST' ? String(qs.action || '') : '';
  const canEdit = !!auth?.user && can(auth, 'write');
  if (!auth?.user || !can(auth, 'read') || auth.workspace?.id !== workspace.id || (action && !canEdit) || qs.share_view === '1')
    return { state: 'empty', statusCode: 403, canExport: false, message: 'You do not have access to this media list operation.' };
  const ids = [workspace.id, project.id];
  const unavailable = { state: 'empty', statusCode: 404, message: 'Choose a media list in this project.' };
  if ((qs.project && String(qs.project) !== String(project.id)) ||
      !await one('SELECT id FROM projects WHERE workspace_id = ? AND id = ?', ids)) return unavailable;
  const value = (key,max=191) => typeof qs[key] === 'string' ? qs[key].trim().slice(0,max) : '';
  const valid = id => /^[1-9]\d{0,9}$/.test(String(id)) && !Array.isArray(id);
  const create = name => q('INSERT INTO media_lists (workspace_id, project_id, name) VALUES (?, ?, ?)', [...ids, name]);
  let notice = value('msg',300);
  if (action === 'add' && value('outlet')) {
    let list = qs.list;
    if (!list) {
      const name = value('listName') || 'Default';
      const ex = await one('SELECT id FROM media_lists WHERE workspace_id = ? AND project_id = ? AND name = ? ORDER BY id LIMIT 1', [...ids, name]);
      list = ex ? ex.id : (await create(name)).insertId;
    }
    if (!valid(list)) return unavailable;
    const result = await q(`INSERT INTO media_list_items (list_id, outlet, domain, contact_name, email, notes, topic)
      SELECT id, ?, ?, ?, ?, ?, ? FROM media_lists WHERE workspace_id = ? AND project_id = ? AND id = ?`,
      [value('outlet'),value('domain')||null,value('contact')||null,value('email')||null,value('notes',500)||null,value('topic')||null,...ids,Number(list)]);
    if (!result.affectedRows) return unavailable;
    notice = 'Added the outlet.';
  } else if (action === 'remove' && valid(qs.item)) {
    const result = await q(`DELETE i FROM media_list_items i JOIN media_lists l ON l.id = i.list_id
      WHERE l.workspace_id = ? AND l.project_id = ? AND i.id = ?`, [...ids, Number(qs.item)]);
    if (!result.affectedRows) return unavailable;
    notice = 'Removed the entry.';
  } else if (action === 'newlist' && value('listName')) {
    await create(value('listName'));
    notice = 'Created the list.';
  } else if (action === 'removelist' && valid(qs.list)) {
    const result = await q(`DELETE l, i FROM media_lists l LEFT JOIN media_list_items i ON i.list_id = l.id
      WHERE l.workspace_id = ? AND l.project_id = ? AND l.id = ?`, [...ids, Number(qs.list)]);
    if (!result.affectedRows) return unavailable;
    notice = 'Removed the list.';
  } else if (action) {
    return { state:'error', statusCode:400, message:'Choose a valid list action, outlet or list name.' };
  }
  const lists = await q('SELECT id, name, project_id, created_at FROM media_lists WHERE workspace_id = ? AND project_id = ? ORDER BY name, id', ids);
  const items = lists.length ? await q(`SELECT i.id, i.outlet, i.domain, i.topic, i.contact_name, i.email, i.notes, l.name AS list_name
    FROM media_list_items i JOIN media_lists l ON l.id = i.list_id WHERE l.workspace_id = ? AND l.project_id = ? ORDER BY l.name, i.outlet`, ids) : [];
  const rows = items.map(i => ({
    list: i.list_name, outlet: i.outlet, domain: i.domain, topic: i.topic, contact: i.contact_name, email: i.email, notes: i.notes,
    ...(canEdit ? { actions: [{ label:'Remove', href:'/pr/media-lists', method:'post', body:{ project:project.id, action:'remove', item:i.id } }] } : {}),
  }));
  return {
    state: lists.length ? 'ok' : 'empty',
    ...(action && !req.api ? { redirect: '/pr/media-lists?project='+project.id+'&msg='+encodeURIComponent(notice) } : {}),
    message: notice || (lists.length ? undefined : 'No media lists yet. Create one and add outlets by hand or from AI-Cited Media.'),
    actions: [{label:'Search contacts',href:'/pr/contact-search?project='+project.id}],
    kpis: [{ label: 'Lists', value: lists.length }, { label: 'Contacts / outlets', value: items.length }, { label: 'With email', value: items.filter((i) => i.email).length }],
    tables: [{ title: 'Media list items', columns: [{ key: 'list', label: 'List' }, { key: 'outlet', label: 'Outlet' }, { key: 'domain', label: 'Domain' }, { key: 'topic', label: 'Topic' }, { key: 'contact', label: 'Contact' }, { key: 'email', label: 'Email' }, { key: 'notes', label: 'Notes' }, ...(canEdit ? [{ key: 'remove', label: '', kind: 'actions' }] : [])], rows, note: 'CSV export of this table is the import file for GoHighLevel (Contacts -> Import).' }],
    view: 'pr-media-lists',
    extra: { lists, canEdit },
    source: { name: 'RankHub database (media_lists, media_list_items)', fetchedAt: new Date() },
    computed: 'Saved project data only. Nothing is fetched from a vendor.',
  };
});

// ---------- Emails (hand-off to GoHighLevel) ----------
async function emailsHandoff({ workspace, project }) {
  if (!project) return noProject();
  const items = await one('SELECT COUNT(*) AS n, SUM(email IS NOT NULL) AS withEmail FROM media_list_items i JOIN media_lists l ON l.id = i.list_id WHERE l.workspace_id = ? AND l.project_id = ?', [workspace.id, project.id]);
  const ghl = ghlConfigured();
  const loc = config.ghl.locationId;
  const rows = [
    { step: '1', what: 'Export the media list', how: 'Media Lists -> CSV (columns: list, outlet, domain, contact, email, notes).', href: '/pr/media-lists?project=' + project.id },
    { step: '2', what: 'Import into GoHighLevel', how: 'Contacts -> Import -> map "email" and "contact", tag the batch (e.g. press-list).', href: ghl ? `https://app.gohighlevel.com/v2/location/${loc}/contacts/smart_list/All` : null },
    { step: '3', what: 'Send from a GHL workflow or campaign', how: 'Build the sequence in GHL (Automation -> Workflows). Sending stays in GHL so replies, unsubscribes and deliverability live in one place.', href: ghl ? `https://app.gohighlevel.com/v2/location/${loc}/automation/workflows` : null },
  ];
  return {
    state: ghl ? 'ok' : 'needs',
    message: ghl ? 'Outreach email is sent from GoHighLevel, not from RankHub. Follow the three steps.' : 'Outreach email is sent from GoHighLevel. Set the GHL connector to get direct links.',
    needs: ghl ? undefined : { what: 'the GoHighLevel connector', envVar: 'GHL_PIT, GHL_LOCATION_ID' },
    kpis: [{ label: 'Outlets in lists', value: Number(items?.n || 0) }, { label: 'With email', value: Number(items?.withEmail || 0) }, { label: 'Sender', value: 'GoHighLevel', sub: ghl ? `location ${loc}` : 'not connected' }],
    tables: [{ title: 'Hand-off', columns: [{ key: 'step', label: '#' }, { key: 'what', label: 'Step', link: 'href' }, { key: 'how', label: 'How' }], rows }],
    source: { name: 'GoHighLevel (link-out)', fetchedAt: new Date() },
    computed: 'RankHub never sends outreach email itself: no sender reputation to burn, and every send is logged in GHL. SMTP (when set) is used only for your own digests and reports.',
  };
}

// ---------- Media Monitoring ----------
async function mediaMonitoringBase({ req, project, dfs, workspace }) {
  if (!project) return noProject();
  const rows = await q('SELECT term, title, url, domain, snippet, published_at, found_at, source, sentiment FROM mentions WHERE project_id = ? ORDER BY COALESCE(published_at, found_at) DESC LIMIT 300', [project.id]);
  const job = await one('SELECT id, state, run_after, last_error, payload FROM jobs WHERE type = "news_watch" AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 1', [project.id]);
  const payload = job?.payload ? (typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload) : {};
  const byDomain = {};
  for (const r of rows) byDomain[r.domain || '?'] = (byDomain[r.domain || '?'] || 0) + 1;
  const outlets = Object.entries(byDomain).map(([domain, n]) => ({ domain, n })).sort((a, b) => b.n - a.n).slice(0, 15);
  return {
    state: rows.length ? 'ok' : job ? 'collecting' : dfs.isConfigured() ? 'empty' : 'needs',
    message: rows.length ? undefined : job ? `Monitoring is scheduled (job #${job.id}, ${job.state}); the first results arrive on the next tick.` : dfs.isConfigured() ? 'Not monitoring yet. Start the daily Google News check for your brand terms' + priceText(req.auth, ' ($0.003 per term per day)', '') + '.' : 'Media monitoring reads the Google News SERP through DataForSEO.',
    needs: dfs.isConfigured() ? undefined : { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' },
    actions: dfs.isConfigured() ? [{ label: job ? 'Check now' : 'Start daily monitoring', href: `/x/pr/news-watch?project=${project.id}`, method: 'post' }] : [],
    kpis: [
      { label: 'Mentions stored', value: rows.length },
      { label: 'Terms watched', value: brandTerms(project).length, sub: brandTerms(project).join(' · ') },
      { label: 'Last check', value: payload.lastRunAt ? payload.lastRunAt.slice(0, 10) : '—', sub: payload.lastFound != null ? `${payload.lastFound} new${priceText(req.auth, `, $${Number(payload.lastCost || 0).toFixed(3)}`)}` : '' },
      { label: 'Digest', value: payload.digest || 'none', sub: 'from Alerts & Digests settings' },
    ],
    charts: outlets.length ? [{ id: 'outlets', type: 'bar', title: 'Mentions by outlet', labels: outlets.map((o) => o.domain), datasets: [{ label: 'mentions', data: outlets.map((o) => o.n) }] }] : [],
    tables: [{ title: 'Mentions', columns: [{ key: 'title', label: 'Title', link: 'url' }, { key: 'domain', label: 'Outlet' }, { key: 'term', label: 'Term' }, { key: 'published_at', label: 'Published', kind: 'date' }, { key: 'found_at', label: 'Found', kind: 'date' }, { key: 'sourceLabel', label: 'Source' }, { key: 'sentiment', label: 'Sentiment', kind: 'chip' }], rows: rows.map((r) => ({ ...r, sourceLabel: r.source === 'content_analysis' ? 'Web (Content Analysis)' : 'Google News' })) }],
    source: { name: 'DataForSEO SERP google/news (via news_watch job) -> mentions', fetchedAt: new Date() },
    computed: `Daily job: one serp/google/news/live/advanced call (depth 10) per brand term (${brandTerms(project).join(', ')}) in ${project.location_name || 'the project location'}. New URLs are inserted once (unique per project + URL).`,
  };
}

// ---------- Alerts & Digests ----------
// BQ-34: the alert feed beyond mentions and rank moves, read from data RankHub already stores ($0, nothing fetched):
//   new crawl errors   = error-severity issues in the latest finished Site Audit crawl that the previous crawl did not have
//   new / lost links   = Link Scraper rows (backlinks table) that turned live / lost in the window, plus referring
//                        domains whose DataForSEO first_seen falls in the window (link_rows, cached by Backlink Analytics)
//   new keywords       = tracked keywords ranking in the latest Position Tracking run that had no position in the run before
export const ALERT_DAYS = 30;
export async function alertFeed(project, workspaceId, { days = ALERT_DAYS } = {}) {
  const domain = String(project.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  const out = { crawl: [], newLinks: [], lostLinks: [], keywords: [], crawlIds: null, days };
  const crawls = await q('SELECT id, finished_at FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 2', [project.id]).catch(() => []);
  if (crawls.length) {
    const [cur, prev] = crawls;
    const curIssues = await q('SELECT rule_id, url, detail FROM crawl_issues WHERE crawl_id = ? AND severity = "error"', [cur.id]);
    const prevKeys = prev ? new Set((await q('SELECT rule_id, url FROM crawl_issues WHERE crawl_id = ? AND severity = "error"', [prev.id])).map((r) => `${r.rule_id}|${r.url}`)) : null;
    out.crawlIds = { current: cur.id, previous: prev?.id || null };
    out.crawl = (prevKeys ? curIssues.filter((r) => !prevKeys.has(`${r.rule_id}|${r.url}`)) : []).map((r) => ({ issue: r.rule_id, url: r.url, detail: r.detail || '', crawl: `#${cur.id}`, href: `/seo/site-audit?project=${project.id}` }));
  }
  const since = `DATE_SUB(NOW(), INTERVAL ${Math.max(1, Math.min(365, Number(days) || ALERT_DAYS))} DAY)`;
  const scraped = await q(`SELECT source_url, source_domain, anchor, status, first_seen, last_seen, last_checked FROM backlinks WHERE workspace_id = ? AND target = ? AND ((status = 'live' AND first_seen >= ${since}) OR (status = 'lost' AND last_checked >= ${since})) ORDER BY COALESCE(last_checked, first_seen) DESC LIMIT 200`, [workspaceId, domain]).catch(() => []);
  for (const r of scraped) {
    const row = { domain: r.source_domain, url: r.source_url, anchor: r.anchor || '', when: dayOf(r.status === 'live' ? r.first_seen : r.last_checked), source: 'Link Scraper' };
    (r.status === 'live' ? out.newLinks : out.lostLinks).push(row);
  }
  // r12-seo BQ-11: lost-link monitor alerts (snapshot diffs after each verify pass); one row per domain not already listed.
  const seenLost = new Set(out.lostLinks.map((r) => String(r.domain || '').toLowerCase()));
  const monitored = await q(`SELECT linking_domain, sources, snapshot_before, snapshot_after, detected_at FROM link_alerts WHERE workspace_id = ? AND project_id = ? AND kind = 'lost' AND detected_at >= ${since} ORDER BY detected_at DESC, id DESC LIMIT 200`, [workspaceId, project.id]).catch(() => []);
  for (const r of monitored) {
    if (seenLost.has(String(r.linking_domain).toLowerCase())) continue;
    seenLost.add(String(r.linking_domain).toLowerCase());
    out.lostLinks.push({ domain: r.linking_domain, url: r.sources || null, anchor: '', when: dayOf(r.detected_at), source: `Lost-link monitor (snapshot #${r.snapshot_before} vs #${r.snapshot_after})` });
  }
  const seenNew = new Set(out.newLinks.map((r) => r.domain));
  const indexNew = await q(`SELECT root_domain, authority, first_seen, anchor_sample FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = 'dataforseo' AND first_seen >= ${since} ORDER BY first_seen DESC LIMIT 100`, [workspaceId, domain]).catch(() => []);
  for (const r of indexNew) if (!seenNew.has(r.root_domain)) out.newLinks.push({ domain: r.root_domain, url: null, anchor: r.anchor_sample || '', when: dayOf(r.first_seen), source: 'DataForSEO index (cached)' });
  const runs = await q('SELECT keyword_id, keyword, run_date, position FROM rank_runs WHERE project_id = ? AND run_date >= DATE_SUB(CURDATE(), INTERVAL 120 DAY) ORDER BY run_date, id', [project.id]).catch(() => []);
  const latest = new Map(); const previous = new Map();
  for (const r of runs) { if (latest.has(r.keyword_id)) previous.set(r.keyword_id, latest.get(r.keyword_id)); latest.set(r.keyword_id, r); }
  for (const [kid, r] of latest) {
    const p = previous.get(kid);
    if (r.position != null && p && p.position == null) out.keywords.push({ keyword: r.keyword, position: r.position, since: dayOf(r.run_date), was: 'not ranking', href: `/seo/position-tracking?project=${project.id}` });
    else if (r.position != null && r.position <= 10 && p && p.position != null && p.position > 10) out.keywords.push({ keyword: r.keyword, position: r.position, since: dayOf(r.run_date), was: `#${p.position}`, href: `/seo/position-tracking?project=${project.id}` });
  }
  out.keywords.sort((a, b) => a.position - b.position);
  return out;
}
const dayOf = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

registerTool('pr/alerts', async ({ req, user, project, workspace }) => {
  if (!project) return noProject();
  // r13-seo: rank-move thresholds (POST only). Alerts are in-app rows; nothing here sends email.
  let flash = null;
  if (req?.method === 'POST' && req.query?.action === 'rank-rules-save') {
    const rule = cleanRule(req.query);
    await saveRule({ id: project.id, workspace_id: workspace?.id ?? project.workspace_id }, rule, user?.id ?? null);
    flash = rule.enabled ? `Rank alerts on: a finished rank check lists drops of ${rule.drop_threshold}+ and gains of ${rule.gain_threshold}+ places here.` : 'Rank alerts off for this project.';
  }
  const rankRule = await ruleFor(project.id);
  const rankAlerts = (await listRankAlerts(workspace?.id ?? project.workspace_id, project.id)).map((a) => ({ keyword: a.keyword, href: `/seo/position-tracking?project=${project.id}`, kind: a.kind, move: a.kind === 'lost' ? `#${a.from_pos} to out of range` : a.kind === 'new' ? `entered at #${a.to_pos}` : `#${a.from_pos} to #${a.to_pos} (${a.delta > 0 ? '+' : ''}${a.delta})`, location: a.location || '', device: a.device, run: dayOf(a.run_date), base: dayOf(a.base_date) }));
  // Lane S2: AI Overview citation and local-pack changes (in-app only), from the same finished rank checks.
  const featureAlerts = (await listFeatureAlerts(workspace?.id ?? project.workspace_id, project.id)).map((a) => ({ keyword: a.keyword, href: `/seo/position-tracking?project=${project.id}&tab=ownership`, what: FEATURE_ALERT_LABELS[a.kind] || a.kind, detail: a.kind === 'pack_moved' ? `slot ${a.from_val} to ${a.to_val}` : a.kind === 'pack_gained' ? `slot ${a.to_val}` : a.kind === 'pack_lost' ? `was slot ${a.from_val}` : '', location: a.location || '', device: a.device, run: dayOf(a.run_date), base: dayOf(a.base_date) }));
  const feed = await alertFeed(project, workspace?.id ?? project.workspace_id);
  const s = (await one('SELECT * FROM alert_settings WHERE project_id = ?', [project.id])) || { email: '', frequency: 'daily', include_mentions: 1, include_ranks: 1, last_sent_at: null };
  const smtp = mail.isConfigured();
  return {
    state: smtp ? (s.email ? 'ok' : 'empty') : 'needs',
    message: smtp ? (s.email ? undefined : 'Set a recipient to receive digests.') : 'Digests are emailed through SMTP. Settings are saved now and used as soon as SMTP is configured.',
    needs: smtp ? undefined : mail.needs(),
    tables: [
      { title: `Rankings (${rankAlerts.length})`, columns: [{ key: 'keyword', label: 'Keyword', link: 'href' }, { key: 'kind', label: 'Alert' }, { key: 'move', label: 'Move' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'run', label: 'Check' }, { key: 'base', label: 'Compared with' }], rows: rankAlerts, note: rankRule.enabled ? `Written by each finished rank check from stored positions ($0): drop = ${rankRule.drop_threshold}+ places worse, gain = ${rankRule.gain_threshold}+ places better, lost = fell out of the checked depth, new = started ranking; compared with the keyword's previous stored check. Last 30 days. In-app only: these rows are never emailed.` : 'Rank alerts are off for this project; turn them on below.' },
      { title: `AI Overview and local pack (${featureAlerts.length})`, columns: [{ key: 'keyword', label: 'Keyword', link: 'href' }, { key: 'what', label: 'What changed' }, { key: 'detail', label: 'Detail' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'run', label: 'Check' }, { key: 'base', label: 'Compared with' }], rows: featureAlerts, note: 'Written by each finished rank check by comparing whether we are cited in the AI Overview or listed in the local pack with the previous stored check of the same keyword ($0). Needs ownership tracking on (Position Tracking > Settings & cost). In-app only: these rows are never emailed. Last 30 days.' },
      { title: `New crawl errors (${feed.crawl.length})`, columns: [{ key: 'issue', label: 'Issue' }, { key: 'url', label: 'URL' }, { key: 'detail', label: 'Detail' }, { key: 'crawl', label: 'Crawl', link: 'href' }], rows: feed.crawl, note: feed.crawlIds ? (feed.crawlIds.previous ? `Errors in crawl #${feed.crawlIds.current} that crawl #${feed.crawlIds.previous} did not have.` : `Only one finished crawl (#${feed.crawlIds.current}); new errors show after the next crawl.`) : 'No finished Site Audit crawl yet.' },
      { title: `New backlinks, last ${feed.days} days (${feed.newLinks.length})`, columns: [{ key: 'domain', label: 'Linking domain' }, { key: 'url', label: 'Page' }, { key: 'anchor', label: 'Anchor' }, { key: 'when', label: 'First seen' }, { key: 'source', label: 'Source' }], rows: feed.newLinks, note: 'Link Scraper rows verified live in the window, plus referring domains whose first-seen date (DataForSEO, cached when Backlink Analytics last ran) falls in it. Nothing is fetched for this list.' },
      { title: `Lost backlinks, last ${feed.days} days (${feed.lostLinks.length})`, columns: [{ key: 'domain', label: 'Linking domain' }, { key: 'url', label: 'Page' }, { key: 'anchor', label: 'Anchor' }, { key: 'when', label: 'Found lost' }, { key: 'source', label: 'Source' }], rows: feed.lostLinks, note: 'Link Scraper rows whose verify crawl found the link gone in the window, plus lost-link monitor alerts: a domain that linked live at the previous verify pass and no longer does.' },
      { title: `New ranking keywords (${feed.keywords.length})`, columns: [{ key: 'keyword', label: 'Keyword', link: 'href' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'was', label: 'Before' }, { key: 'since', label: 'Run' }], rows: feed.keywords, note: 'Tracked keywords that rank in the latest Position Tracking run and did not rank in the run before, or entered the top 10.' },
    ],
    kpis: [{ label: 'Rank alerts', value: rankAlerts.length, sub: rankRule.enabled ? `last 30 days · drop ${rankRule.drop_threshold}+ / gain ${rankRule.gain_threshold}+` : 'off' }, { label: 'New crawl errors', value: feed.crawl.length }, { label: 'New / lost backlinks', value: `${feed.newLinks.length} / ${feed.lostLinks.length}`, sub: `last ${feed.days} days` }, { label: 'New ranking keywords', value: feed.keywords.length }, { label: 'Recipient', value: s.email || '—' }, { label: 'Frequency', value: s.frequency }, { label: 'Last sent', value: s.last_sent_at ? new Date(s.last_sent_at).toISOString().slice(0, 10) : 'never' }, { label: 'SMTP', value: smtp ? 'configured' : 'missing' }],
    view: 'pr-alerts',
    flash,
    extra: { settings: s, smtp, rankRule },
    source: { name: 'RankHub database (alert_settings)', fetchedAt: new Date() },
    computed: 'Mentions digest: sent by the news_watch job right after it finds new mentions (daily). Ranking moves: sent by the rank_check job when a position-tracking run finishes, listing keywords that moved 3+ positions or entered/left the tracked range versus the previous run (daily) or the run at least 7 days earlier (weekly, Mondays only). No moves, no email.',
  };
});

// =====================================================================================
// Gap lane 3 (2026-10-01): brand hub (G212), pitch drafter (G211), AI-cited topic search (G208),
// media list suggestions with topic tags (G210), competitor mention tracking (G214).
// Claude lanes show the needs-key card without ANTHROPIC_API_KEY. Pitches are drafts only:
// RankHub never sends outreach email.
// =====================================================================================

const clip = (v, n) => String(v ?? '').trim().slice(0, n);

// ---------- G212 Brand hub ----------
export async function loadBrandHub(project) {
  const profile = (await one('SELECT * FROM pr_brand_profiles WHERE project_id = ?', [project.id])) || { project_id: project.id, name: String(project.name || '').replace(/\s*\(.*?\)\s*$/, ''), website: project.domain, industry: '', scope: project.location_name || '', bio: '', bio_source: null, updated_at: null, unsaved: true };
  const experts = await q('SELECT * FROM pr_expert_voices WHERE project_id = ? ORDER BY name', [project.id]);
  const releases = await q('SELECT * FROM pr_press_releases WHERE project_id = ? ORDER BY COALESCE(release_date, DATE(created_at)) DESC, id DESC', [project.id]);
  return { profile, experts, releases };
}

export async function saveBrandProfile(project, workspaceId, f = {}, { bioSource } = {}) {
  const cur = await one('SELECT * FROM pr_brand_profiles WHERE project_id = ?', [project.id]);
  const v = {
    name: clip(f.name ?? cur?.name ?? project.name, 191), website: clip(f.website ?? cur?.website ?? project.domain, 191),
    industry: clip(f.industry ?? cur?.industry ?? '', 191), scope: clip(f.scope ?? cur?.scope ?? '', 191), bio: clip(f.bio ?? cur?.bio ?? '', 4000),
  };
  const src = bioSource || (f.bio != null && f.bio !== (cur?.bio || '') ? 'edited' : cur?.bio_source || null);
  await q('INSERT INTO pr_brand_profiles (project_id, workspace_id, name, website, industry, scope, bio, bio_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), website = VALUES(website), industry = VALUES(industry), scope = VALUES(scope), bio = VALUES(bio), bio_source = VALUES(bio_source)', [project.id, workspaceId, v.name, v.website, v.industry, v.scope, v.bio, src]);
  return v;
}

// Bio drafted by Claude from the visible text of the brand's homepage only. Saved as the editable bio.
export async function draftBio(project, workspaceId) {
  if (!claudeReady()) return { needs: needsClaude() };
  const { profile } = await loadBrandHub(project);
  const site = String(profile.website || project.domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!site) return { error: 'Set the brand website first.' };
  let page;
  try { page = htmlToText((await deps.fetchPage(`https://${site}/`)).html); } catch (e) { return { error: `Could not read https://${site}/ (${e.message}).` }; }
  if (!page.text || tokenize(page.text).length < 20) return { error: `The homepage of ${site} has too little readable text to write a bio from.` };
  const out = await deps.claude({
    system: 'You write a short company bio for a media kit: 2-3 sentences, third person, plain and factual. Use only facts stated in the homepage text provided. No superlatives that the text does not state, no invented years, numbers, awards or credentials. Return only the bio.',
    user: `Brand: ${profile.name}\nWebsite: ${site}${profile.industry ? `\nIndustry: ${profile.industry}` : ''}${profile.scope ? `\nArea served: ${profile.scope}` : ''}\n\nHomepage title: ${page.title}\nHomepage text:\n${page.text.slice(0, 6000)}`,
    maxTokens: 400,
  });
  await saveBrandProfile(project, workspaceId, { bio: out.text }, { bioSource: 'claude' });
  return { bio: out.text, usage: out.usage, model: out.model };
}

export async function addExpert(project, f = {}) {
  const name = clip(f.name, 191);
  if (!name) return { error: 'An expert needs a name.' };
  const r = await q('INSERT INTO pr_expert_voices (project_id, name, role, topics, bio) VALUES (?, ?, ?, ?, ?)', [project.id, name, clip(f.role, 191) || null, clip(f.topics, 500) || null, clip(f.bio, 4000) || null]);
  return { id: r.insertId };
}

export async function deleteExpert(project, id) {
  await q('DELETE FROM pr_expert_voices WHERE id = ? AND project_id = ?', [Number(id), project.id]);
}

export async function saveRelease(project, f = {}) {
  const title = clip(f.title, 255);
  if (!title) return { error: 'A press release needs a title.' };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(f.release_date || '')) ? f.release_date : null;
  const url = /^https?:\/\//i.test(String(f.url || '')) ? clip(f.url, 500) : null;
  if (f.id) {
    const r = await q('UPDATE pr_press_releases SET title = ?, release_date = ?, url = ?, body = ? WHERE id = ? AND project_id = ?', [title, date, url, clip(f.body, 100000) || null, Number(f.id), project.id]);
    return r.affectedRows ? { id: Number(f.id) } : { error: 'Press release not found.' };
  }
  const r = await q('INSERT INTO pr_press_releases (project_id, title, release_date, url, body) VALUES (?, ?, ?, ?, ?)', [project.id, title, date, url, clip(f.body, 100000) || null]);
  return { id: r.insertId };
}

export async function deleteRelease(project, id) {
  await q('DELETE FROM pr_press_releases WHERE id = ? AND project_id = ?', [Number(id), project.id]);
}

// ---------- G211 Pitch drafter ----------
export function loadFacts() {
  try { return JSON.parse(fs.readFileSync(deps.factsFile(), 'utf8')); } catch { return {}; }
}

// The only facts a pitch may use: the brand profile, the chosen expert and press release, the owner's angle,
// and the public phones/licences in data/facts.json. Returned as plain lines so the prompt and the page agree.
export function pitchFacts({ profile, expert, release, facts = {}, project }) {
  const lines = [];
  if (profile?.name) lines.push(`Brand name: ${profile.name}`);
  if (profile?.website) lines.push(`Website: ${profile.website}`);
  if (profile?.industry) lines.push(`Industry: ${profile.industry}`);
  if (profile?.scope) lines.push(`Area served: ${profile.scope}`);
  if (profile?.bio) lines.push(`Bio: ${profile.bio}`);
  if (expert) lines.push(`Expert: ${expert.name}${expert.role ? `, ${expert.role}` : ''}${expert.topics ? ` (topics: ${expert.topics})` : ''}${expert.bio ? `. ${expert.bio}` : ''}`);
  if (release) lines.push(`Press release: "${release.title}"${release.release_date ? ` (${new Date(release.release_date).toISOString().slice(0, 10)})` : ''}${release.url ? ` ${release.url}` : ''}${release.body ? `\nRelease text: ${String(release.body).slice(0, 3000)}` : ''}`);
  if ((facts.phones || []).length) lines.push(`Public phone (data/facts.json): ${facts.phones.join(', ')}`);
  const lic = project ? licencesFor(project, facts) : []; // BUG-006: only this project's typed, scoped licences
  if (lic.length) lines.push(`Licence (data/facts.json): ${lic.map((l) => `${l.label || l.kind} ${l.number}`).join(', ')}`);
  return lines;
}

export async function draftPitch({ project, workspace, outlet, angle, expertId, releaseId, listItemId }) {
  if (!claudeReady()) return { needs: needsClaude() };
  let target = { outlet: clip(outlet, 191), domain: '', topic: '' };
  if (listItemId) {
    const it = await one('SELECT i.outlet, i.domain, i.topic, i.contact_name FROM media_list_items i JOIN media_lists l ON l.id = i.list_id WHERE i.id = ? AND l.workspace_id = ? AND l.project_id = ?', [Number(listItemId), workspace.id, project.id]);
    if (it) target = { outlet: it.outlet, domain: it.domain || '', topic: it.topic || '', contact: it.contact_name || '' };
  }
  if (!target.outlet) return { error: 'Pick an outlet from a media list or type one.' };
  const angleText = clip(angle, 1500);
  if (tokenize(angleText).length < 5) return { error: 'Describe the story angle in at least 5 words (your own facts).' };
  const { profile } = await loadBrandHub(project);
  const expert = expertId ? await one('SELECT * FROM pr_expert_voices WHERE id = ? AND project_id = ?', [Number(expertId), project.id]) : null;
  const release = releaseId ? await one('SELECT * FROM pr_press_releases WHERE id = ? AND project_id = ?', [Number(releaseId), project.id]) : null;
  const facts = pitchFacts({ profile, expert, release, facts: loadFacts(), project });
  const out = await deps.claude({
    system: 'You draft a short media pitch email for a local business. Output: a line "Subject: ..." then a body of 120-200 words, then a sign-off with the expert name if one is given. Use ONLY the facts listed and the owner\'s angle; never add a statistic, date, price, award, quote, credential or claim that is not in them. Where a fact would help but is missing, write [confirm: ...]. Do not claim prior coverage or a relationship with the outlet. This is a draft for a human to review and send from their own mailbox.',
    user: `Outlet: ${target.outlet}${target.domain ? ` (${target.domain})` : ''}${target.topic ? `\nOutlet topic tag: ${target.topic}` : ''}${target.contact ? `\nContact name: ${target.contact}` : ''}\n\nOwner's story angle:\n${angleText}\n\nFacts you may use (nothing else):\n${facts.map((l) => `- ${l}`).join('\n') || '- (none beyond the angle)'}`,
    maxTokens: 900,
  });
  const r = await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "pitch", ?, ?, ?)', [workspace.id, project.id, `Pitch: ${target.outlet}`.slice(0, 255), out.text, JSON.stringify({ outlet: target.outlet, domain: target.domain, angle: angleText, expert_id: expert?.id || null, release_id: release?.id || null, facts, model: out.model, usage: out.usage, draft_only: true })]);
  return { id: r.insertId, text: out.text, usage: out.usage, model: out.model };
}

// ---------- Emails page: tabs Hand-off | Brand hub | Pitch drafter ----------
const EMAIL_TABS = (project) => [
  { key: 'handoff', label: 'Hand-off to GoHighLevel' },
  { key: 'brand', label: 'Brand hub' },
  { key: 'pitch', label: 'Pitch drafter' },
].map((t) => ({ ...t, href: `/pr/emails?tab=${t.key}${project ? `&project=${project.id}` : ''}` }));

registerTool('pr/emails', async (ctx) => {
  const { project, workspace, input, req } = ctx;
  const tab = ['brand', 'pitch'].includes(input?.tab) ? input.tab : 'handoff';
  const tabs = EMAIL_TABS(project);
  const query = req?.query || {};
  if (tab === 'handoff') return { ...(await emailsHandoff(ctx)), tabs };
  if (!project) return { ...noProject(), tabs };
  const hub = await loadBrandHub(project);
  const flash = query.msg ? clip(query.msg, 300) : undefined;
  if (tab === 'brand') {
    return {
      state: 'ok', tabs, flash, view: 'pr-emails',
      kpis: [
        { label: 'Brand profile', value: hub.profile.unsaved ? 'not saved' : 'saved', sub: hub.profile.bio_source ? `bio: ${hub.profile.bio_source === 'claude' ? 'drafted by Claude, editable' : hub.profile.bio_source}` : 'no bio yet' },
        { label: 'Expert voices', value: hub.experts.length },
        { label: 'Press releases', value: hub.releases.length },
        { label: 'Claude', value: claudeReady() ? 'connected' : 'missing', sub: claudeReady() ? 'bio drafting on' : 'ANTHROPIC_API_KEY' },
      ],
      tables: [
        { title: 'Expert voices', columns: [{ key: 'name', label: 'Name' }, { key: 'role', label: 'Role' }, { key: 'topics', label: 'Topics' }, { key: 'bio', label: 'Bio' }], rows: hub.experts, note: hub.experts.length ? undefined : 'People quoted in pitches and releases. Add them below.' },
        { title: 'Press release library', columns: [{ key: 'release_date', label: 'Date', kind: 'date' }, { key: 'title', label: 'Title', link: 'url' }, { key: 'words', label: 'Words', align: 'right' }], rows: hub.releases.map((r) => ({ ...r, words: tokenize(r.body || '').length })), note: hub.releases.length ? undefined : 'No press releases stored yet.' },
      ],
      extra: { tab, ...hub, claude: claudeReady(), needs: claudeReady() ? null : needsClaude() },
      source: { name: 'RankHub database (pr_brand_profiles, pr_expert_voices, pr_press_releases)', fetchedAt: new Date(), cost: 0 },
      computed: 'The brand profile is your own data. "Draft bio with Claude" fetches the homepage of the brand website (visible text, 15 s timeout) and asks Claude for 2-3 factual sentences using only that text; the result is saved as the bio and stays editable. Expert voices and press releases are typed in by you; pitches may only use these facts.',
    };
  }
  const items = await q('SELECT i.id, i.outlet, i.domain, i.topic, l.name AS list FROM media_list_items i JOIN media_lists l ON l.id = i.list_id WHERE l.workspace_id = ? AND l.project_id = ? ORDER BY l.name, i.outlet LIMIT 500', [workspace.id, project.id]);
  const pitches = await q('SELECT id, title, body, created_at FROM content_docs WHERE workspace_id = ? AND project_id = ? AND kind = "pitch" ORDER BY id DESC LIMIT 20', [workspace.id, project.id]);
  const docId = Number(query.doc || 0);
  const doc = docId ? await one('SELECT id, title, body, meta, created_at FROM content_docs WHERE id = ? AND workspace_id = ? AND project_id = ? AND kind = "pitch"', [docId, workspace.id, project.id]) : null;
  const ready = claudeReady();
  return {
    state: ready ? 'ok' : 'needs', tabs, flash, view: 'pr-emails',
    message: ready ? undefined : 'The pitch drafter needs the Claude key. Nothing is drafted or faked while it is missing.',
    needs: ready ? undefined : needsClaude(),
    kpis: [{ label: 'Pitch drafts', value: pitches.length }, { label: 'Outlets in lists', value: items.length }, { label: 'Facts available', value: pitchFacts({ profile: hub.profile, facts: loadFacts(), project }).length, sub: 'brand profile + data/facts.json' }, { label: 'Sending', value: 'never from RankHub', sub: 'copy into your mailbox or GHL' }],
    tables: [{ title: 'Pitch drafts', columns: [{ key: 'created', label: 'Created (UTC)' }, { key: 'title', label: 'Title', link: 'href' }, { key: 'words', label: 'Words', align: 'right' }], rows: pitches.map((d) => ({ created: new Date(d.created_at).toISOString().slice(0, 16).replace('T', ' '), title: d.title, words: tokenize(d.body || '').length, href: `/pr/emails?tab=pitch&doc=${d.id}&project=${project.id}` })), note: 'Drafts are stored in My Content (kind pitch). RankHub never sends them.' }],
    extra: { tab, ...hub, items, doc: doc ? { ...doc, meta: typeof doc.meta === 'string' ? JSON.parse(doc.meta) : doc.meta } : null, claude: ready },
    source: { name: 'Claude API (drafts only) · RankHub database', fetchedAt: new Date(), cost: 0 },
    computed: 'One Claude call per draft. The prompt carries the outlet, your story angle and a fixed list of facts: the brand profile, the chosen expert voice and press release, and the public phone and licence numbers from data/facts.json (the licence only for a real estate brand). Claude is told to use nothing else and to write [confirm: ...] where a fact is missing. The draft is saved as a document; RankHub never sends outreach email.',
  };
});

// ---------- G208 AI-cited media topic search ----------
export const TOPIC_PROMPTS = [
  'Which news outlets and publications are the most trusted sources on {topic}? Name them and link to them.',
  'Where can I read reliable, current reporting about {topic}?',
  'Which journalists, magazines or websites regularly cover {topic}?',
  'What are the best websites for expert advice on {topic}?',
  'I want to learn about {topic}. Which sources should I trust and why?',
];
export function topicPrompts(topic) {
  const t = clip(topic, 150);
  return TOPIC_PROMPTS.map((p) => p.replace('{topic}', t));
}

// Price before Run: prompts x per-run quote for every ready engine. Engines that cannot run are listed, not priced.
export function quoteTopicSearch(engines) {
  const st = engineStatus();
  const rows = engines.filter((e) => ENGINES[e]).map((e) => { const qt = quoteEngine(e); return { engine: e, label: ENGINES[e].label, ok: !!st[e]?.ok, per: qt?.per ?? null, basis: qt?.basis || st[e]?.needs || '', runs: TOPIC_PROMPTS.length, usd: qt ? Math.round(qt.per * TOPIC_PROMPTS.length * 10000) / 10000 : null }; });
  return { rows, total: Math.round(rows.reduce((n, r) => n + (r.usd || 0), 0) * 10000) / 10000, runs: rows.filter((r) => r.ok).length * TOPIC_PROMPTS.length };
}

export async function startTopicSearch({ project, workspace, topic, engines }) {
  const t = clip(topic, 150);
  if (tokenize(t).length < 1) return { error: 'Enter a topic.' };
  const want = [...new Set((engines || []).filter((e) => ENGINES[e]))];
  const quote = quoteTopicSearch(want.length ? want : DEFAULT_ENGINE_KEYS);
  const ready = quote.rows.filter((r) => r.ok).map((r) => r.engine);
  if (!ready.length) return { error: 'None of the chosen engines can run (no DataForSEO or provider key).' };
  const prompts = topicPrompts(t);
  const r = await q('INSERT INTO pr_topic_searches (project_id, workspace_id, topic, engines, prompts, quoted_usd, status) VALUES (?, ?, ?, ?, ?, ?, "queued")', [project.id, workspace.id, t, ready.join(','), JSON.stringify(prompts), quote.total]);
  const jobId = await enqueue('pr_topic_search', { key: `prtopic:${r.insertId}`, searchId: r.insertId }, { workspaceId: workspace.id });
  return { id: r.insertId, jobId, quote };
}

registerJob('pr_topic_search', async (job, { deadline = Date.now() + 20000, log = () => {} } = {}) => {
  const p = job.payload || {};
  const search = await one('SELECT * FROM pr_topic_searches WHERE id = ?', [p.searchId]);
  if (!search) return { done: true, result: { error: 'search not found' } };
  const project = await one('SELECT p.*, w.plan AS ws_plan FROM projects p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?', [search.project_id]);
  if (!project) return { done: true, result: { error: 'project not found' } };
  const workspace = { id: project.workspace_id, plan: project.ws_plan };
  if (!Array.isArray(p.queue)) {
    const prompts = parseJson(search.prompts);
    const engines = String(search.engines).split(',').filter((e) => ENGINES[e]);
    p.queue = prompts.flatMap((prompt) => engines.map((engine) => ({ prompt, engine })));
    p.completed = 0; p.failed = 0;
    await q('UPDATE pr_topic_searches SET status = "running" WHERE id = ?', [search.id]);
  }
  while (p.queue.length && Date.now() < deadline - 8000) {
    const item = p.queue[0];
    try {
      const out = await runOne({ engine: item.engine, prompt: item.prompt, project, workspace });
      await q('INSERT INTO pr_topic_runs (search_id, engine, model, prompt, answer, cited_domains, cost) VALUES (?, ?, ?, ?, ?, ?, ?)', [search.id, item.engine, out.model || null, item.prompt.slice(0, 500), out.text, JSON.stringify(cleanCited(out.cited || [])), out.cost || 0]);
      p.completed++;
    } catch (e) {
      await q('INSERT INTO pr_topic_runs (search_id, engine, prompt, error) VALUES (?, ?, ?, ?)', [search.id, item.engine, item.prompt.slice(0, 500), String(e.message).slice(0, 500)]);
      p.failed++;
      log('error', `pr_topic_search ${search.id} ${item.engine}: ${e.message}`);
    }
    p.queue.shift();
  }
  if (p.queue.length) return { done: false, payload: p };
  await q('UPDATE pr_topic_searches SET status = "done" WHERE id = ?', [search.id]);
  return { done: true, result: { ran: p.completed, failed: p.failed }, payload: p };
});

// Roll-up of one topic search: domain -> citations, answers citing it, engines, AI authority.
export async function topicRollup(searchId, ownDomain) {
  const runs = await q('SELECT engine, cited_domains, cost, error FROM pr_topic_runs WHERE search_id = ?', [searchId]);
  const ok = runs.filter((r) => !r.error);
  const m = {};
  for (const r of ok) for (const d of new Set(citedOf(r.cited_domains))) {
    const x = m[d] || (m[d] = { domain: d, citations: 0, engines: new Set() });
    x.citations++; x.engines.add(r.engine);
  }
  const rows = Object.values(m).map((x) => ({ domain: x.domain, citations: x.citations, engineCount: x.engines.size, engines: [...x.engines].map((e) => ENGINES[e]?.label || e).join(', '), authority: aiAuthority({ citations: x.citations, engines: x.engines.size, answers: ok.length }), ours: x.domain === ownDomain ? 'yes' : '' })).sort((a, b) => b.citations - a.citations || b.engineCount - a.engineCount);
  return { rows, answers: ok.length, failed: runs.length - ok.length, cost: Math.round(runs.reduce((n, r) => n + Number(r.cost || 0), 0) * 100000) / 100000 };
}

// G210: suggested list = outlets rated High or Medium in the search (own domain excluded), max 20.
export function suggestedOutlets(rows) {
  return rows.filter((r) => !r.ours && (r.authority === 'High' || r.authority === 'Medium')).slice(0, 20);
}

export async function addSuggestedList({ workspace, project, searchId, domains }) {
  const s = await one('SELECT * FROM pr_topic_searches WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(searchId), workspace.id, project.id]);
  if (!s) return { error: 'Search not found.' };
  const { rows } = await topicRollup(s.id, project?.domain);
  const pick = domains?.length ? rows.filter((r) => domains.includes(r.domain)) : suggestedOutlets(rows);
  if (!pick.length) return { error: 'No outlets to add.' };
  const name = clip(`AI-cited: ${s.topic}`, 191);
  const ex = await one('SELECT id FROM media_lists WHERE workspace_id = ? AND project_id = ? AND name = ? ORDER BY id LIMIT 1', [workspace.id, project.id, name]);
  const listId = ex ? ex.id : (await q('INSERT INTO media_lists (workspace_id, project_id, name) VALUES (?, ?, ?)', [workspace.id, s.project_id, name])).insertId;
  const have = new Set((await q('SELECT domain FROM media_list_items WHERE list_id = ?', [listId])).map((r) => r.domain));
  let added = 0;
  for (const r of pick) {
    if (have.has(r.domain)) continue;
    await q('INSERT INTO media_list_items (list_id, outlet, domain, notes, topic) VALUES (?, ?, ?, ?, ?)', [listId, r.domain, r.domain, `AI authority ${r.authority}; cited ${r.citations}x by ${r.engines}`, s.topic]);
    added++;
  }
  return { listId, name, added };
}

registerTool('pr/ai-cited-media', async (ctx) => {
  const { project, input, req, workspace } = ctx;
  const tabs = [{ key: 'runs', label: 'From prompt tracking' }, { key: 'topic', label: 'Topic search' }].map((t) => ({ ...t, href: `/pr/ai-cited-media?tab=${t.key}${project ? `&project=${project.id}` : ''}` }));
  if (input?.tab !== 'topic') return { ...(await citedFromOwnRuns(ctx)), tabs };
  if (!project) return { ...noProject(), tabs };
  const query = req?.query || {};
  const searches = await q('SELECT id, topic, engines, quoted_usd, status, created_at FROM pr_topic_searches WHERE project_id = ? ORDER BY id DESC LIMIT 20', [project.id]);
  const sel = searches.find((x) => x.id === Number(query.search)) || searches[0] || null;
  const quote = quoteTopicSearch(DEFAULT_ENGINE_KEYS);
  const flash = query.msg ? clip(query.msg, 300) : undefined;
  const base = { tabs, view: 'pr-ai-cited-media', flash, source: { name: 'pr_topic_runs (AI engines via the ai_run lanes)', fetchedAt: new Date() } };
  const computed = `A topic search sends ${TOPIC_PROMPTS.length} fixed prompts built from your topic (${TOPIC_PROMPTS.map((p) => `"${p.replace('{topic}', '…')}"`).join(' ')}) to each chosen engine through the same lanes as Prompt Tracking (DataForSEO AI Optimization with web search, or a provider key), one paid call per prompt per engine, priced before you press Run. Cited domains = hosts in the engine's source annotations and URLs in the answer, counted once per answer. AI authority: High = cited by 2+ engines or in 25% of answers, Medium = cited in 2+ answers, Low = once. The suggested media list takes the High and Medium outlets (max 20, your own domain excluded) and tags each with the topic.`;
  if (!sel) return { ...base, state: 'empty', message: 'No topic search yet. Enter a topic, check the price, and press Run.', extra: { quote, searches: [], sel: null, prompts: topicPrompts('your topic') }, computed };
  const roll = await topicRollup(sel.id, project.domain);
  const suggested = suggestedOutlets(roll.rows);
  const addHref = (r) => `/pr/media-lists?project=${project.id}&action=add&outlet=${encodeURIComponent(r.domain)}&domain=${encodeURIComponent(r.domain)}&topic=${encodeURIComponent(sel.topic)}&listName=${encodeURIComponent(`AI-cited: ${sel.topic}`.slice(0, 191))}`;
  const job = await one('SELECT id, state FROM jobs WHERE type = "pr_topic_search" AND JSON_EXTRACT(payload, "$.searchId") = ? ORDER BY id DESC LIMIT 1', [sel.id]);
  const running = sel.status !== 'done';
  return {
    ...base,
    state: roll.rows.length ? 'ok' : running ? 'collecting' : 'empty',
    message: roll.rows.length ? (running ? `Search #${sel.id} is still running (job ${job ? `#${job.id} ${job.state}` : 'queued'}); rows grow as answers arrive.` : undefined) : running ? `Search #${sel.id} for "${sel.topic}" is queued (job ${job ? `#${job.id} ${job.state}` : '—'}). Answers arrive on the next job ticks.` : `Search #${sel.id} finished but the answers carried no sources.`,
    kpis: [
      { label: 'Cited outlets', value: roll.rows.length, sub: `topic "${sel.topic}"` },
      { label: 'Answers', value: roll.answers, sub: roll.failed ? `${roll.failed} failed` : `engines: ${sel.engines}` },
      { label: 'High authority', value: roll.rows.filter((r) => r.authority === 'High').length },
      ...(showPrices(req.auth) ? [{ label: 'Cost', value: `$${roll.cost.toFixed(3)}`, sub: `quoted $${Number(sel.quoted_usd).toFixed(3)}` }] : []),
    ],
    tables: [
      { title: `Outlets the engines cite for "${sel.topic}"`, columns: [{ key: 'domain', label: 'Outlet' }, { key: 'citations', label: 'Citations', align: 'right' }, { key: 'authority', label: 'AI authority' }, { key: 'engines', label: 'Engines' }, { key: 'ours', label: 'Yours' }, { key: 'add', label: 'Media list', link: 'addHref' }], rows: roll.rows.map((r) => ({ ...r, add: r.ours ? '' : 'add with topic', addHref: r.ours ? null : addHref(r) })) },
      { title: 'Searches', columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'topic', label: 'Topic', link: 'href' }, { key: 'engines', label: 'Engines' }, { key: 'status', label: 'Status' }, { key: 'quoted_usd', label: 'Quoted', kind: 'usd', align: 'right' }, { key: 'created_at', label: 'Started', kind: 'date' }], rows: searches.map((x) => ({ ...x, quoted_usd: Number(x.quoted_usd), href: `/pr/ai-cited-media?tab=topic&search=${x.id}&project=${project.id}` })) },
    ],
    extra: { quote, searches, sel, suggested, prompts: parseJson(sel.prompts) },
    source: { ...base.source, cost: roll.cost },
    computed,
  };
});

// ---------- G214 Media monitoring + competitor terms ----------
export async function addCompetitorTerm(project, term) {
  const t = clip(term, 191).replace(/\s+/g, ' ');
  if (t.length < 2) return { error: 'Enter a competitor name or domain.' };
  if (brandTerms(project).map((x) => x.replace(/"/g, '').toLowerCase()).includes(t.replace(/"/g, '').toLowerCase())) return { error: 'That is one of your own brand terms.' };
  const n = await one('SELECT COUNT(*) AS n FROM pr_competitor_terms WHERE project_id = ?', [project.id]);
  if (Number(n.n) >= 10) return { error: 'Up to 10 competitor terms per project.' };
  await q('INSERT IGNORE INTO pr_competitor_terms (project_id, term) VALUES (?, ?)', [project.id, t]);
  return { term: t };
}

export async function removeCompetitorTerm(project, id) {
  await q('DELETE FROM pr_competitor_terms WHERE id = ? AND project_id = ?', [Number(id), project.id]);
}

registerTool('pr/media-monitoring', async (ctx) => {
  const { project } = ctx;
  const vm = await mediaMonitoringBase(ctx);
  if (!project) return vm;
  const comps = await q('SELECT id, term, created_at FROM pr_competitor_terms WHERE project_id = ? ORDER BY id', [project.id]);
  const compSet = new Set(comps.map((c) => c.term));
  const own = brandTerms(project);
  const mentionRows = vm.tables?.[0]?.rows || [];
  const ownRows = mentionRows.filter((r) => !compSet.has(r.term));
  const compRows = mentionRows.filter((r) => compSet.has(r.term));
  const byTerm = [...own.map((t) => ({ term: t, whose: 'yours' })), ...comps.map((c) => ({ term: c.term, whose: 'competitor' }))].map((t) => ({ ...t, mentions: mentionRows.filter((r) => r.term === t.term).length, last: mentionRows.filter((r) => r.term === t.term).map((r) => r.published_at || r.found_at).sort().pop() || null }));
  const perDay = (own.length + comps.length) * 0.003;
  if (vm.tables?.[0]) vm.tables[0] = { ...vm.tables[0], title: 'Your mentions', rows: ownRows };
  vm.tables = [...(vm.tables || []), { title: 'Competitor mentions', columns: [{ key: 'title', label: 'Title', link: 'url' }, { key: 'domain', label: 'Outlet' }, { key: 'term', label: 'Competitor term' }, { key: 'published_at', label: 'Published', kind: 'date' }, { key: 'found_at', label: 'Found', kind: 'date' }], rows: compRows, note: comps.length ? (compRows.length ? undefined : 'No competitor mentions stored yet; they arrive with the next daily check.') : 'Add competitor brand terms below to watch their Google News coverage in the same daily job.' }, { title: 'Share of mentions by term', columns: [{ key: 'term', label: 'Term' }, { key: 'whose', label: 'Whose' }, { key: 'mentions', label: 'Mentions stored', align: 'right' }, { key: 'last', label: 'Latest', kind: 'date' }], rows: byTerm }];
  const kpis = vm.kpis || [];
  if (kpis[0]) kpis[0] = { ...kpis[0], value: ownRows.length, sub: `${compRows.length} competitor mention${compRows.length === 1 ? '' : 's'}` };
  if (kpis[1]) kpis[1] = { ...kpis[1], value: own.length + comps.length, sub: `${own.join(' · ')}${comps.length ? ` + ${comps.length} competitor` : ''}` };
  vm.kpis = kpis;
  vm.view = 'pr-media-monitoring';
  vm.extra = { ...(vm.extra || {}), competitors: comps, perDay: Math.round(perDay * 1000) / 1000, msg: ctx.req?.query?.msg ? clip(ctx.req.query.msg, 300) : null };
  vm.computed = `${vm.computed} Competitor terms (G214) ride the same daily job: one more call per competitor term ($0.003 each per day; now ${own.length + comps.length} terms = $${(Math.round(perDay * 1000) / 1000).toFixed(3)} per day). A URL is stored once per project, under the first term that found it; competitor mentions never go into your mention digest.`;
  return vm;
});

// ---------- Lane 9 (handoff gap 9): topics per cited outlet + one-line pitch angle ----------
// Topics = the topic searches whose answers cited the outlet. The angle is one Claude call per click
// (gated on ANTHROPIC_API_KEY) for the outlets of one topic, from the topic and the brand profile facts only,
// stored in pr_pitch_angles. The pitch link opens the existing drafter with outlet and angle filled in; nothing
// is sent from RankHub.
export const ANGLE_BATCH = 15;

export async function outletTopics(projectId) {
  const rows = await q('SELECT s.topic, r.cited_domains FROM pr_topic_runs r JOIN pr_topic_searches s ON s.id = r.search_id WHERE s.project_id = ? AND r.error IS NULL', [projectId]);
  const m = new Map();
  for (const r of rows) for (const d of new Set(citedOf(r.cited_domains))) {
    const set = m.get(d) || new Set(); set.add(r.topic); m.set(d, set);
  }
  return new Map([...m].map(([d, set]) => [d, [...set]]));
}

export async function anglesFor(projectId) {
  const rows = await q('SELECT domain, topic, angle FROM pr_pitch_angles WHERE project_id = ?', [projectId]);
  return new Map(rows.map((r) => [`${r.domain}\n${r.topic.toLowerCase()}`, r.angle]));
}

export function parseAngles(text, domains) {
  const want = new Set(domains);
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.replace(/^[\s*\-\d.)]+/, '').match(/^([a-z0-9.-]+\.[a-z]{2,})\s*[|:—-]\s*(.+)$/i);
    if (!m) continue;
    const d = m[1].toLowerCase();
    if (want.has(d) && !out[d]) out[d] = m[2].trim().replace(/^["']|["']$/g, '').slice(0, 300);
  }
  return out;
}

export async function draftAngles({ project, topic, domains }) {
  if (!claudeReady()) return { needs: needsClaude() };
  const list = [...new Set(domains)].slice(0, ANGLE_BATCH);
  if (!list.length) return { written: 0 };
  const { profile } = await loadBrandHub(project);
  const facts = pitchFacts({ profile, facts: {}, project });
  const out = await deps.claude({
    system: 'You suggest one-line media pitch angles for a local business. For each outlet, write ONE line in the form "domain | angle", the angle under 25 words: what story this business could offer that outlet on the topic. Use ONLY the topic and the brand facts given; never add a statistic, date, price, award, credential, quote or claim that is not in them, and never claim prior coverage. Plain, specific, no hype. Output only the lines.',
    user: `Topic the outlets were cited for: ${clip(topic, 150)}\n\nBrand facts you may use (nothing else):\n${facts.map((l) => `- ${l}`).join('\n') || '- (brand name only: ' + (project.name || project.domain) + ')'}\n\nOutlets:\n${list.join('\n')}`,
    maxTokens: 900,
  });
  const parsed = parseAngles(out.text, list);
  for (const [d, angle] of Object.entries(parsed)) {
    await q('INSERT INTO pr_pitch_angles (project_id, domain, topic, angle, model) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE angle = VALUES(angle), model = VALUES(model), created_at = NOW()', [project.id, d.slice(0, 191), clip(topic, 191), angle, out.model || null]);
  }
  return { written: Object.keys(parsed).length, asked: list.length, usage: out.usage };
}

export function pitchHref(project, domain, angle) {
  return `/pr/emails?tab=pitch&project=${project.id}&outlet=${encodeURIComponent(domain)}${angle ? `&angle=${encodeURIComponent(angle)}` : ''}`;
}

const aiCitedBase = getTool('pr/ai-cited-media');
registerTool('pr/ai-cited-media', async (ctx) => {
  const { project, input, req } = ctx;
  const query = req?.query || {};
  let notice = null;
  if (project && input?.tab === 'topic' && input.run && query.action === 'angles') {
    const sel = await one('SELECT id, topic FROM pr_topic_searches WHERE project_id = ? AND id = ?', [project.id, Number(query.search) || 0]) || await one('SELECT id, topic FROM pr_topic_searches WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]);
    if (!claudeReady()) notice = 'Pitch angles need ANTHROPIC_API_KEY. Nothing was drafted.';
    else if (sel) {
      const have = await anglesFor(project.id);
      const roll = await topicRollup(sel.id, project.domain);
      const todo = roll.rows.filter((r) => !r.ours && !have.has(`${r.domain}\n${sel.topic.toLowerCase()}`)).map((r) => r.domain);
      try {
        const r = await draftAngles({ project, topic: sel.topic, domains: todo });
        notice = todo.length ? `Pitch angles written for ${r.written} of ${r.asked} outlet(s) (one Claude call, ${r.usage?.output ?? '?'} output tokens). Check each against your facts before pitching.` : 'Every outlet of this search already has an angle.';
      } catch (e) { notice = `Claude: ${e.message}`; }
    }
  }
  const vm = await aiCitedBase.handler(ctx);
  if (!project || !vm?.tables?.length) { if (notice && vm) vm.flash = notice; return vm; }
  const topics = await outletTopics(project.id);
  const angles = await anglesFor(project.id);
  const t = vm.tables[0];
  const isTopic = input?.tab === 'topic';
  const selTopic = isTopic ? vm.extra?.sel?.topic : null;
  t.rows = t.rows.map((r) => {
    const ts = topics.get(r.domain) || [];
    const angle = (selTopic && angles.get(`${r.domain}\n${selTopic.toLowerCase()}`)) || ts.map((tp) => angles.get(`${r.domain}\n${tp.toLowerCase()}`)).find(Boolean) || null;
    return { ...r, topics: ts.join('; ') || null, angle, pitch: r.ours ? '' : 'draft pitch', pitchHref: r.ours ? null : pitchHref(project, r.domain, angle) };
  });
  const at = t.columns.findIndex((c) => c.key === 'add');
  const extraCols = [{ key: 'topics', label: 'Cited for (topics)' }, { key: 'angle', label: 'Pitch angle' }, { key: 'pitch', label: 'Pitch', link: 'pitchHref' }];
  t.columns = at >= 0 ? [...t.columns.slice(0, at), ...extraCols, ...t.columns.slice(at)] : [...t.columns, ...extraCols];
  if (isTopic && vm.extra?.sel) {
    vm.extra.anglesHref = `/pr/ai-cited-media?tab=topic&project=${project.id}&search=${vm.extra.sel.id}&run=1&action=angles`;
    vm.extra.claude = claudeReady();
    vm.extra.missingAngles = t.rows.filter((r) => !r.ours && !angles.get(`${r.domain}\n${selTopic.toLowerCase()}`)).length;
  }
  if (notice) vm.flash = notice;
  vm.computed = `${vm.computed || ''} Cited for (topics) = the topic searches of this project whose answers cited the outlet. Pitch angle = one line per outlet from one Claude call per click (up to ${ANGLE_BATCH} outlets of the selected topic), given only the topic and the brand profile facts (name, website, industry, area, bio) and told to add nothing else; stored until redrafted. "Draft pitch" opens the Pitch drafter with the outlet and angle filled in; RankHub never sends the email.`.trim();
  return vm;
});


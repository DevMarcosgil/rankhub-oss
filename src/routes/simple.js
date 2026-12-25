// src/routes/simple.js — Simple mode: the mode switch, the three-question setup and the SEO Simple home.
// Spec: docs/superpowers/specs/2026-10-04-simple-mode-seo-home-design.md
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { SERVICES, SUGGESTED_TOWNS, buildKeywordSet, townCode } from '../simple/keywords.js';
import { getProfile, saveProfile, removeProfile, applyKeywords, plannedMapChecks, weeklyMapCost, scheduleMapChecks, MAP_LIMIT } from '../simple/profiles.js';
import { showPrices, fmtUsd } from '../simple/prices.js';
import { locationName, locationByCode } from '../data/locations.js';
import { loadHome } from '../simple/home.js';
import { buildSeoGuide } from '../simple/seo-guide.js';
import { words } from '../simple/dictionary.js';

export const MODES = ['simple', 'advanced'];

export function safeNext(next) {
  const s = String(next || '');
  return /^\/(?![\/\\])[^\s\\]*$/.test(s) ? s : '/overview';
}

// ---------- setup draft (between steps; JSON in a short-lived cookie, max 2 KB) ----------
const DRAFT = 'rh_simple_draft';
function readDraft(req) { try { const j = JSON.parse(req.cookies?.[DRAFT] || '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } }
function writeDraft(reply, d) {
  const s = JSON.stringify(d);
  // A cookie cut mid-JSON would not parse back; keep it whole (the inputs are capped well under 2 KB).
  if (s.length <= 2048) reply.setCookie(DRAFT, s, { path: '/', sameSite: 'lax', httpOnly: true, maxAge: 3600 });
}
function clearDraft(reply) { reply.clearCookie(DRAFT, { path: '/' }); }
function list(v) { return (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x).trim().slice(0, 120)).filter(Boolean); }
const cleanDomain = (s) => String(s || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];

export function verticalFor(project) {
  const d = String(project?.domain || '').toLowerCase();
  if (/roof/.test(d)) return 'roofing';
  if (/realty|homes|estate/.test(d)) return 'realty';
  return 'repair';
}

// The workspace's projects and the one in use (?project=, then the rh_project cookie, then the first).
export async function ctx(req) {
  const projects = await q('SELECT * FROM projects WHERE workspace_id = ? ORDER BY id', [req.auth.workspace.id]);
  const wanted = Number(req.query?.project || req.body?.project || req.cookies?.rh_project || 0);
  const project = projects.find((p) => p.id === wanted) || projects[0] || null;
  return { projects, project };
}

// Up to three { name, domain } rivals: the top 3 of the latest stored map grid (centre cell first), then the
// latest competitor snapshot domains. Our own domain never appears.
export async function suggestRivals(project) {
  const ours = cleanDomain(project.domain);
  const out = []; const seen = new Set([ours]);
  const add = (name, domain) => {
    const d = cleanDomain(domain);
    const k = d || String(name || '').trim().toLowerCase();
    if (!k || seen.has(k) || out.length >= 3) return;
    seen.add(k); out.push({ name: String(name || d).trim(), domain: d || null });
  };
  const run = await one('SELECT grid FROM map_rank_runs WHERE project_id = ? AND grid IS NOT NULL ORDER BY run_at DESC, id DESC LIMIT 1', [project.id]);
  let grid = run?.grid;
  if (typeof grid === 'string') { try { grid = JSON.parse(grid); } catch { grid = null; } }
  const cells = Array.isArray(grid?.cells) ? grid.cells : [];
  const mid = Math.floor((Number(grid?.n) || 1) / 2);
  const dist = (c) => Math.abs(Number(c.row) - mid) + Math.abs(Number(c.col) - mid);
  for (const c of [...cells].sort((a, b) => dist(a) - dist(b))) for (const t of Array.isArray(c.top) ? c.top : []) add(t.title, t.domain);
  if (out.length < 3) {
    const snaps = await q('SELECT domain FROM competitor_snapshots WHERE project_id = ? ORDER BY month DESC, id DESC LIMIT 10', [project.id]);
    for (const s of snaps) add(s.domain, s.domain);
  }
  return out;
}

// Only the workspace owner may turn on paid recurring checks (same rule as src/routes/gaps2.js isOwner).
const isOwner = (auth) => auth?.kind === 'session' && (auth.user?.role || '') === 'owner';

// Step 3's weekly map-check estimate: the grids the owner's confirmation would create (stored core keywords
// first, then the draft's new ones), priced like the Map Rank schedule tab. Owner only; nobody else sees money.
async function mapEstimate(req, project, draft, existing) {
  if (!isOwner(req.auth)) return null;
  const services = draft.services || existing?.services || [];
  const towns = draft.towns || existing?.towns || [];
  if (!services.length || !towns.length) return null;
  const stored = await q('SELECT keyword, location_code FROM keywords WHERE project_id = ? AND tags = "core" ORDER BY id LIMIT ?', [project.id, MAP_LIMIT]);
  const { rows } = buildKeywordSet({ services, towns, fallbackCode: project.location_code });
  const seen = new Set(stored.map((k) => `${k.keyword}|${k.location_code}`));
  const core = [...stored, ...rows.filter((r) => r.tags === 'core' && !seen.has(`${r.keyword}|${r.location_code}`))].slice(0, MAP_LIMIT);
  const planned = await plannedMapChecks(project, core);
  const weekly = weeklyMapCost(planned);
  const monthly = Math.round(weekly * 52 / 12 * 10000) / 10000;
  return { grids: planned.length, weekly, hint: showPrices(req.auth) ? ` (about ${fmtUsd(weekly)} a week, about ${fmtUsd(monthly)} a month)` : '' };
}

async function setupView(req, reply, { projects, project }, step, error = null) {
  const draft = readDraft(req);
  const existing = await getProfile(project.id);
  // The project's own town is the default only when its location is a city (a county or country is not a town).
  const loc = locationByCode(project.location_code);
  const defaultTown = loc?.type === 'City' ? String(loc.short || '').replace(/ [A-Z]{2}$/, '') : null;
  const chosenTowns = draft.towns || existing?.towns || (defaultTown ? [defaultTown] : []);
  const chosenServices = draft.services || existing?.services || [];
  return reply.page('simple/setup.ejs', {
    title: 'Set up Simple mode', auth: req.auth, projects, project, embed: false, step, error, removed: req.query?.removed === '1' && !existing,
    // Saved answers that are not in the list (typed under "Something else") stay visible and ticked.
    services: [...new Set([...SERVICES[verticalFor(project)], ...chosenServices])], chosenServices,
    suggestedTowns: [...new Set([...(defaultTown ? [defaultTown] : []), ...SUGGESTED_TOWNS, ...chosenTowns])], chosenTowns,
    unknownTowns: chosenTowns.filter((t) => townCode(t, 0) === 0), fallbackName: locationName(project.location_code),
    rivalsSuggested: await suggestRivals(project), chosenRivals: draft.rivals || existing?.rivals || [],
    owner: isOwner(req.auth), maps: step === 3 ? await mapEstimate(req, project, draft, existing) : null,
  });
}

// /seo in Simple mode. No profile yet: the setup. Otherwise the Simple home.
export async function renderSeoHome(req, reply) {
  const { projects, project } = await ctx(req);
  if (!project) return reply.redirect('/onboarding');
  const profile = await getProfile(project.id);
  if (!profile) return reply.redirect(`/simple/setup?step=1&project=${project.id}`);
  const vm = await loadHome(project, req.auth.workspace, profile, { rival: req.query?.rival || null });
  return reply.page('simple/seo-home.ejs', { title: 'Your ranking', auth: req.auth, projects, project, embed: false, vm, seoGuide: buildSeoGuide(project) });
}

export default async function simpleRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.redirect('/login'); };

  // A self-preference, not a workspace write: any signed-in browser user (viewer included) may switch their own
  // mode, so the route is classified 'read' for the role check. CSRF still applies (security.js checks every
  // non-GET browser request whatever its permission). API keys have no UI, so they cannot change it.
  app.post('/ui/mode', { preHandler: auth, config: { permission: 'read' } }, async (req, reply) => {
    if (req.auth.kind === 'api-key') return reply.code(403).send({ error: 'browser_session_required' });
    const mode = MODES.includes(req.body?.mode) ? req.body.mode : 'simple';
    await q('UPDATE users SET ui_mode = ? WHERE id = ?', [mode, req.auth.user.id]);
    return reply.redirect(safeNext(req.body?.next));
  });

  // The score block alone, polled by HTMX every 60 s while the first check runs.
  app.get('/simple/home/score', { preHandler: auth }, async (req, reply) => {
    const { project } = await ctx(req);
    const profile = project ? await getProfile(project.id) : null;
    if (!project || !profile) return reply.code(404).send('');
    const vm = await loadHome(project, req.auth.workspace, profile, { scoreOnly: true });
    return reply.view('simple/_score.ejs', { vm, project, auth: req.auth });
  });

  // "Measure" a rival: free steps only. The rival's domain joins the Competitor Monitoring watch list and one
  // sitemap read is queued (free, competitor_sitemaps). Review counts cost a vendor call, so they stay behind the
  // Review Management page's own priced Run; the compare view links there.
  app.post('/simple/measure', { preHandler: auth }, async (req, reply) => {
    const { project } = await ctx(req);
    if (!project) return reply.redirect('/onboarding');
    const profile = await getProfile(project.id);
    const asked = String(req.body?.rival || '').trim().toLowerCase();
    const rival = (profile?.rivals || []).find((r) => r.toLowerCase() === asked) || null; // only a rival on the profile
    const domain = cleanDomain(rival);
    if (rival && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) && domain !== cleanDomain(project.domain)) {
      await q('INSERT IGNORE INTO competitor_watch (project_id, domain) VALUES (?, ?)', [project.id, domain]);
      await enqueue('competitor_sitemaps', { key: `simple-measure:${project.id}:${domain}`, projectId: project.id, once: true }, { workspaceId: req.auth.workspace.id, dedupe: true });
    }
    return reply.redirect(`/seo?project=${project.id}${rival ? `&rival=${encodeURIComponent(rival)}` : ''}&measuring=1#compare`);
  });

  // "Do this week" card state: take / done / skip, one customer_actions row per card (source_url 'simple:<key>').
  // Ruling (ledger): observed_at is the state timestamp (the 30-day skip and the Done marks read it).
  app.post('/simple/actions', { preHandler: auth }, async (req, reply) => {
    const { project } = await ctx(req);
    const key = String(req.body?.key || '').trim().slice(0, 180);
    const choice = ['take', 'done', 'skip'].includes(req.body?.choice) ? req.body.choice : null;
    if (!project || !/^(gbp|page|issue|reviews|link):\S/.test(key) || !choice) return reply.code(400).send('bad request');
    const wid = req.auth.workspace.id; const src = `simple:${key}`;
    const [kind, ...rest] = key.split(':');
    const impact = kind === 'page' || key === 'reviews:gap' ? 'high' : kind === 'link' ? 'medium' : words(rest.join(':')).impact;
    const priority = ['high', 'medium', 'low'].includes(impact) ? impact : 'medium';
    const title = String(req.body?.title || key).trim().slice(0, 191) || key;
    const details = String(req.body?.details || '').slice(0, 20000);
    const status = choice === 'take' ? 'open' : choice === 'done' ? 'done' : 'skipped';
    const row = await one('SELECT id FROM customer_actions WHERE workspace_id = ? AND project_id = ? AND source_url = ?', [wid, project.id, src]);
    if (row) await q('UPDATE customer_actions SET status = ?, observed_at = NOW() WHERE id = ? AND workspace_id = ?', [status, row.id, wid]);
    else await q('INSERT INTO customer_actions (workspace_id, project_id, title, details, source_url, observed_at, status, priority, created_by) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?)', [wid, project.id, title, details, src, status, priority, req.auth.user.id]);
    return reply.redirect(`/seo?project=${project.id}#cards`);
  });

  // ---------- three-question setup (spec §4) ----------
  app.get('/simple/setup', { preHandler: auth }, async (req, reply) => {
    const c = await ctx(req);
    if (!c.project) return reply.redirect('/onboarding');
    const step = [1, 2, 3].includes(Number(req.query.step)) ? Number(req.query.step) : 1;
    return setupView(req, reply, c, step);
  });

  // Writes are classified 'write' by the security hook (src/security.js): a viewer gets a 403 before this runs.
  app.post('/simple/setup/:step', { preHandler: auth }, async (req, reply) => {
    const c = await ctx(req);
    const { project } = c;
    if (!project) return reply.redirect('/onboarding');
    const step = Number(req.params.step);
    const draft = readDraft(req);
    if (step === 1) {
      const services = [...new Set([...list(req.body?.services), ...list(req.body?.other)].map((s) => s.toLowerCase()))];
      if (!services.length) return setupView(req, reply, c, 1, 'Pick at least one service.');
      writeDraft(reply, { ...draft, services: services.slice(0, 12) });
      return reply.redirect(`/simple/setup?step=2&project=${project.id}`);
    }
    if (step === 2) {
      const towns = [...new Set([...list(req.body?.towns), ...list(req.body?.other)])];
      if (!towns.length) return setupView(req, reply, c, 2, 'Pick at least one town.');
      writeDraft(reply, { ...draft, towns: towns.slice(0, 8) });
      return reply.redirect(`/simple/setup?step=3&project=${project.id}`);
    }
    if (step === 3) {
      const rivals = [...new Set(list(req.body?.rivals))].slice(0, 3);
      const saved = await getProfile(project.id);
      const services = draft.services || saved?.services || [];
      const towns = draft.towns || saved?.towns || [];
      if (!services.length) return reply.redirect(`/simple/setup?step=1&project=${project.id}`);
      if (!towns.length) return reply.redirect(`/simple/setup?step=2&project=${project.id}`);
      const { rows, dropped } = buildKeywordSet({ services, towns, fallbackCode: project.location_code });
      // Over the 60-search cap: say which towns to drop instead of silently tracking fewer (spec §4).
      if (dropped.length) return setupView(req, reply, c, 2, `That is more than 60 searches. Drop ${dropped.join(', ')} or pick fewer services.`);
      await saveProfile(project.id, { services, towns, rivals });
      const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [req.auth.workspace.id]);
      await applyKeywords({ project, workspace, rows });
      // Weekly map grids spend vendor money every week: owner only, and only with the explicit confirmation
      // from step 3 (the box that shows the weekly estimate). Anyone else creates no schedule.
      if (isOwner(req.auth) && req.body?.confirm === '1') await scheduleMapChecks({ project, workspace, userId: req.auth.user.id });
      clearDraft(reply);
      return reply.redirect(`/seo?project=${project.id}`); // BUG-041: land on THIS project's Simple home, not the cookie's
    }
    return reply.code(404).send('no such step');
  });

  // BUG-068: take the Simple profile off a project (POST, a write: viewers get the security hook's 403). Tracked
  // keywords, rank history and map schedules stay where they are (Position Tracking / Map Rank manage those); only the
  // three answers go, so the next Simple visit starts the setup again.
  app.post('/simple/profile/remove', { preHandler: auth }, async (req, reply) => {
    const c = await ctx(req);
    const { project } = c;
    if (!project) return reply.redirect('/onboarding');
    if (req.body?.confirm !== '1') return reply.code(400).send('Tick the box to confirm removing the Simple setup.');
    await removeProfile(project.id);
    clearDraft(reply);
    return reply.redirect(`/simple/setup?step=1&project=${project.id}&removed=1`);
  });
}

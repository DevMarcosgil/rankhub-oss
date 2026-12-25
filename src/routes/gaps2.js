// Gap-closure lane 2 routes (2026-10-01). One Fastify plugin, registered from app.js after routes/laneb.js.
// Same rules as extra.js: authed, workspace-scoped, redirect back, no paid call without an explicit Run.
//   POST /x/share/:kind/:id, POST /x/share/:kind/:id/revoke     read-only share links (kind list | maprank)
//   GET  /share/list/:token, GET /share/map-rank/:token          public, read-only, noindex (G40, G104)
//   POST /x/onpage/campaigns[/:id/pages|import|run|delete]       On-Page SEO Checker campaigns (G43/G44)
//   POST /x/map-rank/schedules[/:id/pause|resume|delete]         weekly Map Rank grids, owner only (G104)
//   Lane 9 (handoff gaps 6-7):
//   POST /x/gbp-monitor/schedule[/pause|resume|delete]          weekly my_business_info check, owner only, priced
//   POST /x/gbp-monitor/own-change, /x/gbp-monitor/changes/:id/reviewed   "We changed this" log, review a change
//   POST /x/map-rank/grids, /x/map-rank/grids/defaults, /x/map-rank/grids/:id/delete|schedule   city grid configs
import { q, one } from '../db.js';
import { currentUser } from '../auth.js';
import { enqueue } from '../jobs.js';
import { locationName, LOCATIONS } from '../data/locations.js';
import { createShare, renewShare, revokeShare, resolveShare } from '../engines/share-links.js';
import { parsePagePairs, trackingPairs, ONPAGE_CAMPAIGN_MAX_PAGES } from '../tools/seo-engines.js';
import { latestSnapshot, businessFor, gridPrice, mapRankKeywordRows, tagRollup } from '../tools/local.js';
import { queueScheduleRun, MAP_RANK_INTERVAL_DAYS } from '../jobs/map_rank_schedule.js';
import '../jobs/onpage_campaign.js';
import { queueGbpMonitorRun, GBP_MONITOR_INTERVAL_DAYS } from '../jobs/gbp_monitor.js';
import { GBP_MONITOR_PRICE } from '../tools/local.js';
import { FIELD_BY_ID } from '../engines/gbp-monitor.js';
import { defaultGridsFor } from '../engines/local-compare.js';

export default async function gapsLane2Routes(app) {
  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  }
  const back = (req, fallback) => {
    const b = req.body?.back || '';
    return typeof b === 'string' && b.startsWith('/') && !b.startsWith('//') ? b : fallback;
  };
  async function ownProject(req, a) {
    const id = Number(req.body?.project || req.query?.project || 0);
    if (!id) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [id, a.workspace.id]);
  }
  const isOwner = (a) => (a.user?.role || '') === 'owner';

  // ---------- share links ----------
  async function ownsRef(a, kind, id) {
    if (kind === 'list') return !!(await one('SELECT id FROM keyword_lists WHERE id = ? AND workspace_id = ?', [id, a.workspace.id]));
    if (kind === 'maprank') return !!(await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [id, a.workspace.id]));
    return false;
  }
  const shareFallback = (kind, id) => (kind === 'list' ? `/seo/keyword-strategy?list=${id}` : `/local/map-rank?project=${id}&tab=schedule-share`);
  app.post('/x/share/:kind/:id', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const { kind } = req.params; const id = Number(req.params.id);
    if (!(await ownsRef(a, kind, id))) return reply.code(404).send('Not found');
    const made = await createShare(a.workspace.id, kind, id, a.user?.id ?? null);
    return reply.redirect(withNewShare(back(req, shareFallback(kind, id)), made.token));
  });
  // The address is shown once: the redirect carries it to the page, which echoes it only if it is this object's live link.
  const withNewShare = (url, token) => (token ? `${url}${String(url).includes('?') ? '&' : '?'}new_share=${token}` : url);
  app.post('/x/share/:kind/:id/renew', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const { kind } = req.params; const id = Number(req.params.id);
    if (!(await ownsRef(a, kind, id))) return reply.code(404).send('Not found');
    const made = await renewShare(a.workspace.id, kind, id, a.user?.id ?? null);
    return reply.redirect(withNewShare(back(req, shareFallback(kind, id)), made.token));
  });
  app.post('/x/share/:kind/:id/revoke', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const { kind } = req.params; const id = Number(req.params.id);
    if (!(await ownsRef(a, kind, id))) return reply.code(404).send('Not found');
    await revokeShare(a.workspace.id, kind, id);
    return reply.redirect(back(req, shareFallback(kind, id)));
  });

  const notShared = (reply) => reply.code(404).type('text/plain').send('This link is not valid or was revoked.');
  app.get('/share/list/:token', async (req, reply) => {
    const s = await resolveShare('list', req.params.token);
    if (!s) return notShared(reply);
    const list = await one('SELECT * FROM keyword_lists WHERE id = ? AND workspace_id = ?', [s.ref_id, s.workspace_id]);
    if (!list) return notShared(reply);
    const rows = await q('SELECT keyword, cluster, role, volume, difficulty, intent, is_question FROM keyword_list_items WHERE list_id = ? ORDER BY cluster, role = "pillar" DESC, volume DESC', [list.id]);
    const pillars = rows.filter((r) => r.role === 'pillar');
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    return reply.view('tools/share-view.ejs', {
      heading: `Keyword plan: ${list.name}`,
      subtitle: `Seed "${list.seed || ''}" · ${locationName(list.location_code)}`,
      kpis: [{ label: 'Keywords', value: rows.length }, { label: 'Clusters', value: list.clusters_count }, { label: 'Total volume', value: rows.reduce((n, r) => n + (Number(r.volume) || 0), 0), sub: 'monthly' }],
      grids: [],
      tables: [
        { title: 'Pillar pages', columns: [{ key: 'cluster', label: 'Cluster' }, { key: 'keyword', label: 'Pillar keyword' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'difficulty', label: 'KD', align: 'right' }], rows: pillars },
        { title: 'Plan', columns: [{ key: 'cluster', label: 'Cluster' }, { key: 'role', label: 'Role' }, { key: 'keyword', label: 'Keyword' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'difficulty', label: 'KD', align: 'right' }, { key: 'intent', label: 'Intent' }, { key: 'q', label: 'Question' }], rows: rows.map((r) => ({ ...r, q: r.is_question ? 'yes' : '' })), note: 'pillar = highest-volume keyword in the cluster; subpages support it.' },
      ],
      computed: 'Clusters group keywords by their most frequent shared non-stopword token. Volume, KD and intent were stored when the list was built (DataForSEO Labs, national index) and are not refreshed on this page.',
      source: `RankHub keyword list, built ${new Date(list.created_at).toISOString().slice(0, 10)}`,
      sharedAt: new Date(s.created_at).toISOString().slice(0, 10),
    });
  });

  app.get('/share/map-rank/:token', async (req, reply) => {
    const s = await resolveShare('maprank', req.params.token);
    if (!s) return notShared(reply);
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [s.ref_id, s.workspace_id]);
    if (!project) return notShared(reply);
    const rows = await mapRankKeywordRows(project.id);
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    return reply.view('tools/share-view.ejs', {
      heading: `Map rankings: ${project.name}`,
      subtitle: `${project.domain} · latest grid per keyword`,
      kpis: [{ label: 'Keywords', value: rows.length }, { label: 'Top-3 cells', value: rows.reduce((n, r) => n + r.top3, 0), sub: `of ${rows.reduce((n, r) => n + r.total, 0)} cells` }],
      grids: rows.slice(0, 10).map((r) => ({ keyword: r.keyword, n: r.gridData.n, radiusKm: r.gridData.radiusKm, cells: r.gridData.cells, when: r.when })),
      tables: [
        { title: 'Keywords', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'tagText', label: 'Tags' }, { key: 'when', label: 'Latest run' }, { key: 'rankedText', label: 'Ranked cells', align: 'right' }, { key: 'avg', label: 'Avg position', align: 'right' }, { key: 'top3', label: 'Top-3 cells', align: 'right' }, { key: 'visibility', label: 'Visibility %', align: 'right' }], rows },
        { title: 'By tag', columns: [{ key: 'tag', label: 'Tag' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'rankedCells', label: 'Ranked cells', align: 'right' }, { key: 'top3Share', label: 'Top-3 share', align: 'right' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'visibility', label: 'Visibility %', align: 'right' }], rows: tagRollup(rows) },
      ],
      computed: 'Each cell is the business\'s Google Maps position at that grid point (blank = not in the top 20). Visibility = mean of 1/position over all cells, not found = 0 (our own formula).',
      source: 'DataForSEO Maps SERP, stored grid runs',
      sharedAt: new Date(s.created_at).toISOString().slice(0, 10),
    });
  });

  // ---------- On-Page SEO Checker campaigns ----------
  const campaignUrl = (projectId, id, op) => `/seo/on-page-checker?project=${projectId}&tab=campaign${id ? `&campaign=${id}` : ''}${op ? `&op=${op}` : ''}`;
  async function ownCampaign(a, id) {
    return one('SELECT * FROM onpage_campaigns WHERE id = ? AND workspace_id = ?', [Number(id), a.workspace.id]);
  }
  async function addPairs(campaignId, pairs, source) {
    const have = await q('SELECT url, keyword FROM onpage_campaign_pages WHERE campaign_id = ?', [campaignId]);
    const seen = new Set(have.map((h) => `${h.url.toLowerCase()}\n${h.keyword}`));
    let n = have.length; let added = 0;
    for (const p of pairs) {
      if (n >= ONPAGE_CAMPAIGN_MAX_PAGES) break;
      const k = `${p.url.toLowerCase()}\n${p.keyword}`;
      if (seen.has(k)) continue;
      seen.add(k);
      await q('INSERT INTO onpage_campaign_pages (campaign_id, url, keyword, source, volume, position) VALUES (?, ?, ?, ?, ?, ?)', [campaignId, p.url.slice(0, 1024), p.keyword.slice(0, 255), source, p.volume ?? null, p.position ?? null]);
      n++; added++;
    }
    return added;
  }
  const fromTracking = async (projectId) => (await trackingPairs(projectId)).map((t) => ({ url: t.url, keyword: t.keyword, volume: t.volume, position: t.position }));
  app.post('/x/onpage/campaigns', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    const name = String(req.body?.name || '').trim().slice(0, 190) || 'Campaign';
    const loc = Number(req.body?.location_code) || project.location_code || 2840;
    const location = LOCATIONS.some((l) => l.code === loc) ? loc : project.location_code;
    const device = req.body?.device === 'mobile' ? 'mobile' : 'desktop';
    const r = await q('INSERT INTO onpage_campaigns (workspace_id, project_id, name, location_code, device) VALUES (?, ?, ?, ?, ?)', [a.workspace.id, project.id, name, location, device]);
    await addPairs(r.insertId, parsePagePairs(req.body?.pages).pairs, 'manual');
    if (req.body?.import === '1') await addPairs(r.insertId, await fromTracking(project.id), 'tracking');
    return reply.redirect(campaignUrl(project.id, r.insertId, 'created'));
  });
  app.post('/x/onpage/campaigns/:id/pages', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const c = await ownCampaign(a, req.params.id); if (!c) return reply.code(404).send('Campaign not found');
    const { pairs } = parsePagePairs(req.body?.pages);
    if (!pairs.length) return reply.redirect(campaignUrl(c.project_id, c.id, 'empty'));
    const added = await addPairs(c.id, pairs, 'manual');
    return reply.redirect(campaignUrl(c.project_id, c.id, added ? 'added' : 'full'));
  });
  app.post('/x/onpage/campaigns/:id/import', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const c = await ownCampaign(a, req.params.id); if (!c) return reply.code(404).send('Campaign not found');
    await addPairs(c.id, await fromTracking(c.project_id), 'tracking');
    return reply.redirect(campaignUrl(c.project_id, c.id, 'imported'));
  });
  app.post('/x/onpage/campaigns/:id/run', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const c = await ownCampaign(a, req.params.id); if (!c) return reply.code(404).send('Campaign not found');
    if (req.body?.confirm !== '1') return reply.redirect(campaignUrl(c.project_id, c.id, 'confirm'));
    // Dedupe only looks at queued/running jobs, so a finished run never blocks a re-run.
    await enqueue('onpage_campaign', { key: `onpage:${c.id}`, campaignId: c.id }, { workspaceId: a.workspace.id, dedupe: true });
    return reply.redirect(campaignUrl(c.project_id, c.id, 'queued'));
  });
  app.post('/x/onpage/campaigns/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const c = await ownCampaign(a, req.params.id); if (!c) return reply.code(404).send('Campaign not found');
    await q('DELETE FROM onpage_campaign_pages WHERE campaign_id = ?', [c.id]);
    await q('DELETE FROM onpage_campaigns WHERE id = ?', [c.id]);
    return reply.redirect(campaignUrl(c.project_id, null, 'deleted'));
  });

  // ---------- Map Rank weekly schedules (owner opt-in) ----------
  const mrUrl = (projectId, op) => `/local/map-rank?project=${projectId}&tab=schedule-share${op ? `&op=${op}` : ''}`;
  app.post('/x/map-rank/schedules', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    if (!isOwner(a)) return reply.redirect(mrUrl(project.id, 'not-owner'));
    if (req.body?.confirm !== '1') return reply.redirect(mrUrl(project.id, 'confirm'));
    const keyword = String(req.body?.keyword || '').trim().slice(0, 255);
    if (!keyword) return reply.redirect(mrUrl(project.id, 'no-keyword'));
    const n = [3, 5, 7].includes(Number(req.body?.grid)) ? Number(req.body.grid) : 3;
    const radiusKm = Math.max(0.5, Math.min(25, Number(req.body?.radius || 2) || 2));
    const biz = businessFor(project, {}, await latestSnapshot(project.id));
    if (!biz.lat || !biz.lon) return reply.redirect(mrUrl(project.id, 'no-centre'));
    const tags = String(req.body?.tags || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean).join(', ').slice(0, 255) || null;
    const r = await q('INSERT INTO map_rank_schedules (workspace_id, project_id, keyword, tags, grid_n, radius_km, lat, lon, est_cost, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [a.workspace.id, project.id, keyword, tags, n, radiusKm, biz.lat, biz.lon, gridPrice(n), a.user?.id ?? null]);
    const sched = await one('SELECT * FROM map_rank_schedules WHERE id = ?', [r.insertId]);
    await queueScheduleRun(sched, req.body?.start === 'now' ? new Date() : new Date(Date.now() + MAP_RANK_INTERVAL_DAYS * 86400000));
    return reply.redirect(mrUrl(project.id, 'scheduled'));
  });
  for (const op of ['pause', 'resume', 'delete']) {
    app.post(`/x/map-rank/schedules/:id/${op}`, async (req, reply) => {
      const a = await auth(req, reply); if (!a) return;
      const sched = await one('SELECT * FROM map_rank_schedules WHERE id = ? AND workspace_id = ?', [Number(req.params.id), a.workspace.id]);
      if (!sched) return reply.code(404).send('Schedule not found');
      if (!isOwner(a)) return reply.redirect(mrUrl(sched.project_id, 'not-owner'));
      if (op === 'pause') await q('UPDATE map_rank_schedules SET active = 0, next_run_at = NULL WHERE id = ?', [sched.id]);
      if (op === 'delete') await q('DELETE FROM map_rank_schedules WHERE id = ?', [sched.id]);
      if (op === 'resume' && !sched.active) {
        await q('UPDATE map_rank_schedules SET active = 1 WHERE id = ?', [sched.id]);
        await queueScheduleRun(sched, new Date(Date.now() + MAP_RANK_INTERVAL_DAYS * 86400000));
      }
      // Queued runs of a paused or deleted schedule end themselves (the job checks active), so nothing else is spent.
      return reply.redirect(mrUrl(sched.project_id, { pause: 'paused', resume: 'resumed', delete: 'deleted' }[op]));
    });
  }

  // ---------- Lane 9: GBP edit monitor ----------
  const gmUrl = (projectId, op) => `/local/gbp-optimization?project=${projectId}&tab=edit-monitor${op ? `&op=${op}` : ''}`;
  app.post('/x/gbp-monitor/schedule', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    if (!isOwner(a)) return reply.redirect(gmUrl(project.id, 'not-owner'));
    if (req.body?.confirm !== '1') return reply.redirect(gmUrl(project.id, 'confirm'));
    const snap = await latestSnapshot(project.id);
    if (!snap) return reply.redirect(gmUrl(project.id, 'no-business'));
    const biz = businessFor(project, {}, snap);
    if (!biz.name && !biz.cid) return reply.redirect(gmUrl(project.id, 'no-business'));
    await q('INSERT INTO gbp_monitor_schedules (workspace_id, project_id, business, cid, est_cost, active, created_by) VALUES (?, ?, ?, ?, ?, 1, ?) ON DUPLICATE KEY UPDATE business = VALUES(business), cid = VALUES(cid), est_cost = VALUES(est_cost), active = 1', [a.workspace.id, project.id, biz.name.slice(0, 255) || null, biz.cid, GBP_MONITOR_PRICE(), a.user?.id ?? null]);
    const sched = await one('SELECT * FROM gbp_monitor_schedules WHERE project_id = ?', [project.id]);
    await queueGbpMonitorRun(sched, req.body?.start === 'now' ? new Date() : new Date(Date.now() + GBP_MONITOR_INTERVAL_DAYS * 86400000));
    return reply.redirect(gmUrl(project.id, 'scheduled'));
  });
  for (const op of ['pause', 'resume', 'delete']) {
    app.post(`/x/gbp-monitor/schedule/${op}`, async (req, reply) => {
      const a = await auth(req, reply); if (!a) return;
      const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
      const sched = await one('SELECT * FROM gbp_monitor_schedules WHERE project_id = ? AND workspace_id = ?', [project.id, a.workspace.id]);
      if (!sched) return reply.code(404).send('Schedule not found');
      if (!isOwner(a)) return reply.redirect(gmUrl(project.id, 'not-owner'));
      if (op === 'pause') await q('UPDATE gbp_monitor_schedules SET active = 0, next_run_at = NULL WHERE id = ?', [sched.id]);
      if (op === 'delete') await q('DELETE FROM gbp_monitor_schedules WHERE id = ?', [sched.id]);
      if (op === 'resume' && !sched.active) {
        await q('UPDATE gbp_monitor_schedules SET active = 1 WHERE id = ?', [sched.id]);
        await queueGbpMonitorRun(sched, new Date(Date.now() + GBP_MONITOR_INTERVAL_DAYS * 86400000));
      }
      return reply.redirect(gmUrl(project.id, { pause: 'paused', resume: 'resumed', delete: 'deleted' }[op]));
    });
  }
  app.post('/x/gbp-monitor/own-change', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    const field = String(req.body?.field || '');
    const when = new Date(String(req.body?.changed_at || '').trim() || Date.now());
    if (!FIELD_BY_ID[field] || FIELD_BY_ID[field].metric || Number.isNaN(when.getTime())) return reply.redirect(gmUrl(project.id, 'bad-field'));
    await q('INSERT INTO gbp_own_changes (project_id, workspace_id, field, new_value, note, changed_at, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)', [project.id, a.workspace.id, field, String(req.body?.new_value || '').trim().slice(0, 2000) || null, String(req.body?.note || '').trim().slice(0, 500) || null, when, a.user?.id ?? null]);
    return reply.redirect(gmUrl(project.id, 'logged'));
  });
  app.post('/x/gbp-monitor/changes/:id/reviewed', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    await q('UPDATE gbp_changes SET reviewed = 1, reviewed_by = ? WHERE id = ? AND project_id = ?', [a.user?.id ?? null, Number(req.params.id), project.id]);
    return reply.redirect(back(req, gmUrl(project.id, 'reviewed')));
  });

  // ---------- Lane 9: Map Rank city grids (configs only; Run and schedule are separate, priced steps) ----------
  const grUrl = (projectId, op, gridId) => `/local/map-rank?project=${projectId}&tab=grids${gridId ? `&grid=${gridId}` : ''}${op ? `&op=${op}` : ''}`;
  const insertGrid = (a, project, g, isDefault) => q('INSERT INTO map_rank_grids (workspace_id, project_id, label, city, lat, lon, grid_n, radius_km, keyword, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [a.workspace.id, project.id, g.label.slice(0, 100), g.city ? g.city.slice(0, 100) : null, g.lat, g.lon, g.n, g.radiusKm, g.keyword.slice(0, 255), isDefault ? 1 : 0]);
  app.post('/x/map-rank/grids/defaults', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    const defs = defaultGridsFor(project, String(req.body?.keyword || '').trim().slice(0, 255));
    if (!defs.length) return reply.redirect(grUrl(project.id, 'defaults-none'));
    const have = await q('SELECT label, keyword FROM map_rank_grids WHERE project_id = ?', [project.id]);
    let added = 0;
    for (const d of defs) {
      if (have.some((h) => h.label === d.label && h.keyword.toLowerCase() === d.keyword.toLowerCase())) continue;
      await insertGrid(a, project, d, true); added++;
    }
    return reply.redirect(grUrl(project.id, added ? 'defaults' : 'defaults-have'));
  });
  app.post('/x/map-rank/grids', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req, a); if (!project) return reply.code(404).send('Project not found');
    const lat = Number(req.body?.lat); const lon = Number(req.body?.lon);
    const keyword = String(req.body?.keyword || '').trim();
    const n = [3, 5, 7].includes(Number(req.body?.grid)) ? Number(req.body.grid) : 3;
    const label = String(req.body?.label || '').trim() || `${String(req.body?.city || 'Grid').trim()} ${n}x${n}`;
    if (!keyword || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return reply.redirect(grUrl(project.id, 'invalid'));
    const r = await insertGrid(a, project, { label, city: String(req.body?.city || '').trim() || null, lat, lon, n, radiusKm: Math.max(0.5, Math.min(25, Number(req.body?.radius || 2) || 2)), keyword }, false);
    return reply.redirect(grUrl(project.id, 'added', r.insertId));
  });
  app.post('/x/map-rank/grids/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const grid = await one('SELECT * FROM map_rank_grids WHERE id = ? AND workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    if (!grid) return reply.code(404).send('Grid not found');
    await q('DELETE FROM map_rank_grids WHERE id = ?', [grid.id]);
    await q('UPDATE map_rank_schedules SET active = 0, next_run_at = NULL WHERE grid_id = ?', [grid.id]);
    return reply.redirect(grUrl(grid.project_id, 'deleted'));
  });
  app.post('/x/map-rank/grids/:id/schedule', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const grid = await one('SELECT * FROM map_rank_grids WHERE id = ? AND workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    if (!grid) return reply.code(404).send('Grid not found');
    if (!isOwner(a)) return reply.redirect(grUrl(grid.project_id, 'not-owner', grid.id));
    if (req.body?.confirm !== '1') return reply.redirect(grUrl(grid.project_id, 'confirm', grid.id));
    const r = await q('INSERT INTO map_rank_schedules (workspace_id, project_id, keyword, tags, grid_n, radius_km, lat, lon, est_cost, created_by, grid_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [a.workspace.id, grid.project_id, grid.keyword, String(grid.city || grid.label).toLowerCase().replace(/ ky$/, '').slice(0, 255), grid.grid_n, grid.radius_km, grid.lat, grid.lon, gridPrice(Number(grid.grid_n)), a.user?.id ?? null, grid.id]);
    const sched = await one('SELECT * FROM map_rank_schedules WHERE id = ?', [r.insertId]);
    await queueScheduleRun(sched, req.body?.start === 'now' ? new Date() : new Date(Date.now() + MAP_RANK_INTERVAL_DAYS * 86400000));
    return reply.redirect(grUrl(grid.project_id, 'scheduled', grid.id));
  });
}

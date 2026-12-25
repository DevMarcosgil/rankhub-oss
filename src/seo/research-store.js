// Database side of the research loop. Callers pass rows they already have.
// Nothing here calls DataForSEO. Search Console pairing is a separate function the route invokes.
import { q, one } from '../db.js';
import {
  STRIKING_CAMPAIGN, urlHash, advanceIssues, addDays, REVIEW_DAYS, organicRows,
  strikingFromRank, strikingFromGsc, rankWorkTransition, planBundle, gapRowsFromCache,
} from '../engines/research-loop.js';
import { normalizeDomain } from '../engines/ranktrack.js';

const dayOf = (d) => (d ? String(d).slice(0, 10) : new Date().toISOString().slice(0, 10));
const json = (v) => (v == null ? null : JSON.stringify(v));

export async function storeSerpRows({ project, keyword, runDate, rows }) {
  await q('DELETE FROM rank_serp_rows WHERE project_id = ? AND keyword_id = ? AND run_date = ?', [project.id, keyword.id, runDate]);
  const values = (rows || []).filter((r) => r && r.rank != null && r.domain).map((r) => [
    project.workspace_id, project.id, keyword.id, runDate, r.rank,
    String(r.domain).slice(0, 255), r.url ? String(r.url).slice(0, 1024) : null,
    r.title ? String(r.title).slice(0, 300) : null, r.own ? 1 : 0,
  ]);
  for (let i = 0; i < values.length; i += 200) {
    await q(
      'INSERT INTO rank_serp_rows (workspace_id, project_id, keyword_id, run_date, rank_group, domain, url, title, is_own) VALUES ?',
      [values.slice(i, i + 200)],
    );
  }
  return values.length;
}

export async function recordTimeline(project, event) {
  const happened = dayOf(event.happenedOn);
  await q(
    'INSERT IGNORE INTO project_timeline (workspace_id, project_id, happened_on, kind, summary, detail_json, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [project.workspace_id, project.id, happened, String(event.kind).slice(0, 32), String(event.summary).slice(0, 300), json(event.detail), String(event.dedupeKey).slice(0, 190)],
  );
}

export async function applyWork(project, op, { runDate } = {}) {
  const day = dayOf(runDate);
  const source = String(op.source).slice(0, 24);
  const sourceKey = String(op.sourceKey).slice(0, 190);
  const existing = await one('SELECT id, status FROM seo_work_items WHERE project_id = ? AND source = ? AND source_key = ?', [project.id, source, sourceKey]);
  if (op.action === 'open') {
    const checkOn = op.checkOn || addDays(day, REVIEW_DAYS);
    if (!existing) {
      const r = await q(
        'INSERT INTO seo_work_items (workspace_id, project_id, source, source_key, title, baseline_json, check_on, status) VALUES (?, ?, ?, ?, ?, ?, ?, "open")',
        [project.workspace_id, project.id, source, sourceKey, String(op.title).slice(0, 200), json(op.baseline), checkOn],
      );
      return { id: r.insertId, created: true };
    }
    if (existing.status === 'done') {
      await q(
        'UPDATE seo_work_items SET status = "reopened", closed_at = NULL, outcome_json = NULL, baseline_json = ?, title = ?, check_on = ? WHERE id = ? AND project_id = ?',
        [json(op.baseline), String(op.title).slice(0, 200), checkOn, existing.id, project.id],
      );
      return { id: existing.id, created: false, reopened: true };
    }
    return { id: existing.id, created: false };
  }
  if (!existing) return { id: null, created: false };
  if (op.action === 'close' && existing.status !== 'done') {
    await q(
      'UPDATE seo_work_items SET status = "done", outcome_json = ?, check_on = ?, closed_at = NOW() WHERE id = ? AND project_id = ?',
      [json(op.outcome), day, existing.id, project.id],
    );
    return { id: existing.id, closed: true };
  }
  if (op.action === 'reopen') {
    await q(
      'UPDATE seo_work_items SET status = "reopened", outcome_json = ?, closed_at = NULL, check_on = ? WHERE id = ? AND project_id = ?',
      [json(op.outcome), addDays(day, REVIEW_DAYS), existing.id, project.id],
    );
    return { id: existing.id, reopened: true };
  }
  return { id: existing.id, created: false };
}

async function campaignId(project, keyword) {
  let camp = await one('SELECT id FROM onpage_campaigns WHERE project_id = ? AND name = ? ORDER BY id LIMIT 1', [project.id, STRIKING_CAMPAIGN]);
  if (camp) return camp.id;
  const ins = await q(
    'INSERT INTO onpage_campaigns (workspace_id, project_id, name, location_code, device) VALUES (?, ?, ?, ?, ?)',
    [project.workspace_id, project.id, STRIKING_CAMPAIGN, Number(keyword?.location_code) || Number(project.location_code) || 2840, keyword?.device === 'mobile' ? 'mobile' : 'desktop'],
  );
  return ins.insertId;
}

export async function ensureOnPagePair(project, pair, keyword) {
  const id = await campaignId(project, keyword);
  const url = String(pair.url).slice(0, 1024);
  const kw = String(pair.keyword).slice(0, 255);
  const existing = await one('SELECT id FROM onpage_campaign_pages WHERE campaign_id = ? AND keyword = ? AND url = ?', [id, kw, url]);
  if (existing) {
    await q('UPDATE onpage_campaign_pages SET position = ?, source = ? WHERE id = ? AND campaign_id = ?', [pair.position, pair.source, existing.id, id]);
    return { campaignId: id, pageId: existing.id, created: false };
  }
  const ins = await q(
    'INSERT INTO onpage_campaign_pages (campaign_id, url, keyword, source, volume, position) VALUES (?, ?, ?, ?, ?, ?)',
    [id, url, kw, pair.source, pair.volume ?? null, pair.position],
  );
  return { campaignId: id, pageId: ins.insertId, created: true };
}

export async function recordRankFollowUp({ project, keyword, position, url, previousPosition, runDate, volume }) {
  const pair = strikingFromRank({ keyword: keyword.keyword, keyword_id: keyword.id, url, position, volume: volume ?? keyword.volume });
  const change = rankWorkTransition(previousPosition, position, keyword.keyword);
  let paired = null;
  if (pair) paired = await ensureOnPagePair(project, pair, keyword);
  let work = null;
  if (change) {
    work = await applyWork(project, {
      action: change.action,
      source: 'striking',
      sourceKey: `striking:${keyword.id}`,
      title: change.title || `Review "${keyword.keyword}"`,
      baseline: change.baseline ? { ...change.baseline, url: url || null, keyword: keyword.keyword } : { position, url },
      outcome: change.outcome || null,
      checkOn: change.action === 'open' ? addDays(runDate, REVIEW_DAYS) : runDate,
    }, { runDate });
    await recordTimeline(project, {
      kind: `rank_${change.action}`,
      summary: (change.title || `${keyword.keyword}: ${change.outcome?.measured || change.action}`).slice(0, 300),
      happenedOn: runDate,
      dedupeKey: `rank:${keyword.id}:${runDate}:${change.action}`,
      detail: { from: previousPosition ?? null, to: position ?? null, url: url || null },
    });
  }
  return { paired: !!pair, pairCreated: !!paired?.created, change: change?.action || null, work };
}

export async function pairGscRows(project, rows, { runDate } = {}) {
  const day = dayOf(runDate);
  const pairs = strikingFromGsc(rows);
  let created = 0;
  for (const pair of pairs) {
    const saved = await ensureOnPagePair(project, pair, { location_code: project.location_code, device: 'desktop' });
    if (saved.created) created++;
    await applyWork(project, {
      action: 'open',
      source: 'gsc',
      sourceKey: `gsc:${urlHash(`${pair.keyword}\n${pair.url}`)}`,
      title: `Search Console: "${pair.keyword}" is #${pair.position}`.slice(0, 200),
      baseline: { position: pair.position, url: pair.url, keyword: pair.keyword },
      checkOn: addDays(day, REVIEW_DAYS),
    }, { runDate: day });
  }
  if (pairs.length) {
    await recordTimeline(project, {
      kind: 'gsc_paired',
      summary: `Search Console: ${pairs.length} quer${pairs.length === 1 ? 'y' : 'ies'} in positions ${4}-${20} paired for an on-page check`,
      happenedOn: day,
      dedupeKey: `gsc:${day}:${pairs.length}:${urlHash(pairs.map((p) => p.keyword).join('|')).slice(0, 40)}`,
      detail: { pairs: pairs.length, newPages: created },
    });
  }
  return { pairs: pairs.length, newPages: created };
}

export async function syncIssueStates({ project, crawlId, issues }) {
  const stored = await q(
    'SELECT id, rule_id AS ruleId, url, severity, status, first_crawl_id AS firstCrawlId, last_crawl_id AS lastCrawlId FROM audit_issue_states WHERE project_id = ?',
    [project.id],
  );
  const step = advanceIssues(stored, issues, { crawlId });
  const day = new Date().toISOString().slice(0, 10);
  for (const row of step.upserts) {
    const hash = urlHash(row.url);
    if (row.id) {
      await q(
        'UPDATE audit_issue_states SET severity = ?, status = ?, last_crawl_id = ?, url = ? WHERE id = ? AND project_id = ?',
        [row.severity, row.status, row.lastCrawlId ?? row.last_crawl_id ?? null, String(row.url).slice(0, 1024), row.id, project.id],
      );
    } else {
      await q(
        `INSERT INTO audit_issue_states (workspace_id, project_id, rule_id, url_hash, url, severity, status, first_crawl_id, last_crawl_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE severity = VALUES(severity), status = VALUES(status), last_crawl_id = VALUES(last_crawl_id)`,
        [project.workspace_id, project.id, row.ruleId, hash, String(row.url).slice(0, 1024), row.severity, row.status, row.firstCrawlId, row.lastCrawlId],
      );
    }
  }
  for (const w of step.work) {
    await applyWork(project, {
      action: w.action,
      source: 'audit',
      sourceKey: `audit:${w.ruleId}:${urlHash(w.url)}`,
      title: `${w.severity || 'issue'}: ${w.ruleId}`.slice(0, 200),
      baseline: w.baseline || { ruleId: w.ruleId, url: w.url, severity: w.severity },
      outcome: w.outcome || null,
      checkOn: w.action === 'open' ? addDays(day, REVIEW_DAYS) : day,
    }, { runDate: day });
  }
  for (const ev of step.events) {
    await recordTimeline(project, {
      ...ev,
      happenedOn: day,
      dedupeKey: `${ev.kind}:${crawlId}:${urlHash(ev.summary)}`.slice(0, 190),
      detail: { crawlId },
    });
  }
  return {
    opened: step.events.filter((e) => e.kind === 'issue_opened').length,
    fixed: step.events.filter((e) => e.kind === 'issue_fixed').length,
    regressed: step.events.filter((e) => e.kind === 'issue_regressed').length,
  };
}

export async function setIssueStatus(project, id, status) {
  if (status !== 'muted' && status !== 'open') return null;
  const row = await one('SELECT id, status FROM audit_issue_states WHERE id = ? AND project_id = ?', [id, project.id]);
  if (!row) return null;
  await q('UPDATE audit_issue_states SET status = ? WHERE id = ? AND project_id = ?', [status, id, project.id]);
  await recordTimeline(project, {
    kind: status === 'muted' ? 'issue_muted' : 'issue_unmuted',
    summary: status === 'muted' ? `Issue #${id} muted` : `Issue #${id} set back to open`,
    happenedOn: new Date().toISOString().slice(0, 10),
    dedupeKey: `mute:${id}:${status}:${Date.now()}`.slice(0, 190),
  });
  return { id, status };
}

export async function applyKeywordPlan({ project, items, locationCode, listId }) {
  const bundle = planBundle(items, { locationCode });
  let tracked = 0;
  let briefs = 0;
  let opened = 0;
  for (const t of bundle.track) {
    const dup = await one('SELECT id FROM keywords WHERE project_id = ? AND keyword = ? AND location_code = ? AND device = "desktop"', [project.id, t.keyword, t.locationCode]);
    if (!dup) {
      await q(
        'INSERT INTO keywords (project_id, keyword, location_code, device, volume, difficulty) VALUES (?, ?, ?, "desktop", ?, ?)',
        [project.id, t.keyword, t.locationCode, t.volume, t.difficulty],
      );
      tracked++;
    }
  }
  for (const b of bundle.briefs) {
    const dup = await one('SELECT id FROM content_docs WHERE workspace_id = ? AND project_id = ? AND kind = "brief" AND title = ?', [project.workspace_id, project.id, b.title]);
    if (!dup) {
      await q(
        'INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "brief", ?, ?, ?)',
        [project.workspace_id, project.id, b.title, b.body, json({ keyword: b.keyword, listId: listId || null })],
      );
      briefs++;
    }
  }
  for (const task of bundle.tasks) {
    const saved = await applyWork(project, { action: 'open', ...task, checkOn: addDays(new Date().toISOString().slice(0, 10), REVIEW_DAYS) }, {});
    if (saved.created) opened++;
  }
  const day = new Date().toISOString().slice(0, 10);
  await recordTimeline(project, {
    kind: 'plan_started',
    summary: `Keyword plan started: ${bundle.track.length} keywords, ${tracked} newly tracked, ${briefs} briefs, ${opened} work items`,
    happenedOn: day,
    dedupeKey: `plan:${listId || 'ad-hoc'}:${day}:${bundle.track.length}`.slice(0, 190),
    detail: { listId: listId || null, keywords: bundle.track.length, tracked, briefs, opened },
  });
  return { keywords: bundle.track.length, tracked, briefs, opened };
}

export async function workFromStoredGaps(project) {
  const domain = normalizeDomain(project.domain);
  const rows = await q(
    `SELECT params, response FROM api_cache
     WHERE endpoint = ?
       AND JSON_UNQUOTE(JSON_EXTRACT(params, '$.target2')) IN (?, ?)
     ORDER BY fetched_at DESC LIMIT 30`,
    ['dataforseo_labs/google/domain_intersection/live', domain, `www.${domain}`],
  );
  const raws = [];
  for (const r of rows) {
    let params = r.params;
    let response = r.response;
    if (typeof params === 'string') { try { params = JSON.parse(params); } catch { params = null; } }
    if (typeof response === 'string') { try { response = JSON.parse(response); } catch { response = null; } }
    if (!params || params.intersections !== false) continue;
    const target = normalizeDomain(params.target2 || '');
    if (target !== domain) continue;
    raws.push(response);
  }
  const ops = gapRowsFromCache(raws);
  let opened = 0;
  for (const op of ops) {
    const saved = await applyWork(project, { action: 'open', ...op }, {});
    if (saved.created) opened++;
  }
  return { found: ops.length, opened };
}

export { organicRows };

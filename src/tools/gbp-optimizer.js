// Local > GBP Optimizer (v1): the Paige GBP audit run as an OPTIMIZER, not a statistics dashboard.
// Find any business by name + city, CID, or Google Place ID (public data only: DataForSEO Maps SERP /
// Business Listings — no GBP API, which Google denied 2026-09-19), run the audit, and get back an
// ACTION QUEUE: every failing check arrives with owner, estimated minutes, and a generated,
// paste-ready draft (post / reply / profile copy / Q&A / schema) in the state "draft — not published".
// One tap approves a draft; approval only marks it "approved — not published (paste it yourself)".
// RankHub never edits a live profile, never publishes a post, and never posts a reply from here.
import { registerTool } from './registry.js';
import { q } from '../db.js';
import { config } from '../config.js';
import { call as dfsDirect } from '../data/dataforseo.js';
import { startGbpAudit, latestAudit } from '../harvest/gbp-run.js';
import { adaptResult } from '../harvest/gbp-audit.js';
import { parseBusinessInput, resolveBusiness, buildActionQueue, approveQueueItem, renderClientReport, DRAFT_STATE, COMPLIANCE_RAILS } from '../harvest/gbp-optimizer.js';

const cityFromAddress = (a) => { const parts = String(a || '').split(',').map((s) => s.trim()).filter(Boolean); return parts.length >= 3 ? parts[parts.length - 2].replace(/\s+[A-Z]{2}$/, '') : (parts[1] || ''); };

function profileForDrafts(result) {
  const p = result?.profile || {};
  return { title: p.title, category: p.category, phone: p.phone, url: p.url, address: p.address, address_info: { city: cityFromAddress(p.address) }, services: [], book_online_url: null };
}

export const optimizerDeps = { resolve: resolveBusiness, start: startGbpAudit, latest: latestAudit };

registerTool('local/gbp-optimizer', async ({ req, workspace, project, input, dfs }) => {
  const query = req?.query || {};
  const noDfs = !config.dataforseo.login || !config.dataforseo.password;
  const call = dfs?.call ? (e, t, o) => dfs.call(e, t, o) : (e, t, o) => dfsDirect(e, t, { workspaceId: workspace.id, workspace, ...o });
  const act = input.run ? String(query.action || '') : '';
  let flash = null;
  let candidates = null;
  let resolveCost = 0;

  let cid = String(query.cid || '').replace(/\D/g, '');
  if (act === 'resolve') {
    if (noDfs) flash = 'needs DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD; nothing was searched.';
    else {
      try {
        const r = await optimizerDeps.resolve({ call }, String(query.q || ''), { locationCode: project?.location_code || 2840 });
        candidates = r.candidates; resolveCost = r.cost || 0;
        if (r.input.kind === 'cid') cid = r.input.cid;
        if (!candidates.length) flash = 'No matching business found in public listings. Check the name and city, or paste the CID / Place ID.';
      } catch (e) { flash = `Search failed: ${e.message}`; }
    }
  }
  if (act === 'run' && cid) {
    if (noDfs) flash = 'needs DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD; nothing was run.';
    else {
      const id = await optimizerDeps.start({ workspaceId: workspace.id, cid, label: String(query.label || `CID ${cid}`).slice(0, 120), locationCode: project?.location_code || 2840, llmCheck: true });
      flash = `Audit #${id} queued. Reviews and posts are queue-only at DataForSEO, so the score and action queue land within a few minutes of the next job tick. Reload this page.`;
    }
  }

  let audit = cid ? await optimizerDeps.latest(cid, workspace.id) : null;
  const res = adaptResult(audit?.result || null) || null;
  let queue = res?.optimizerQueue || null;
  if (res && !queue) queue = buildActionQueue(res, { profile: profileForDrafts(res), reviews: null });
  if (act === 'approve' && audit?.result && queue) {
    queue = approveQueueItem(queue, String(query.item || ''));
    await q('UPDATE gbp_audits SET result = JSON_SET(result, "$.optimizerQueue", JSON_EXTRACT(?, "$")) WHERE id = ? AND workspace_id = ?', [JSON.stringify(queue), audit.id, workspace.id]);
    flash = 'Draft approved. It is still NOT published — paste it into the Business Profile app yourself when ready.';
    audit = await optimizerDeps.latest(cid, workspace.id);
  }
  const reportHtml = act === 'report' && res && queue
    ? renderClientReport({ result: res, queue, brand: { name: workspace?.name || 'RankHub' } })
    : null;

  const base = {
    view: 'local-gbp-optimizer', flash,
    extra: { candidates, cid, queue, drafts: (queue?.items || []).flatMap((x) => x.drafts.map((d) => ({ ...d, fixId: x.id }))), reportHtml, noDfs, auditState: audit?.state || null, rails: COMPLIANCE_RAILS },
  };
  if (candidates) {
    return {
      ...base, state: 'ok',
      tables: [{ title: `Matching businesses (${candidates.length})`, columns: [{ key: 'title', label: 'Business' }, { key: 'category', label: 'Category' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'votes', label: 'Reviews', align: 'right' }, { key: 'address', label: 'Address' }, { key: 'source', label: 'Found via' }, { key: 'actions', label: '' }], rows: candidates.map((c) => ({ ...c, rating: c.rating ?? '—', votes: c.votes ?? '—', actions: c.cid ? [{ label: 'Audit this profile', href: `/local/gbp-optimizer?cid=${c.cid}`, method: 'post', body: { run: 1, action: 'run', cid: c.cid, label: c.title || '' } }] : [] })) }],
      source: { name: 'DataForSEO Maps SERP / Business Listings (public data)', cost: resolveCost },
      computed: 'Resolver reads public listings only. Picking a result queues the standard Paige audit for that CID; nothing is changed on any live profile.',
    };
  }
  if (!cid) return { ...base, state: 'empty', message: 'Find a business by name and city (or paste a CID / Google Place ID), then run the audit. You get a health score plus an action queue of approve-ready drafts — never a statistics dump, and nothing is ever published for you.', source: { name: 'DataForSEO public business data', cost: 0 } };
  if (noDfs && !res) return { ...base, state: 'needs', message: 'The GBP Optimizer reads public profile data through DataForSEO.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } };
  if (!res) return { ...base, state: audit?.state === 'error' ? 'error' : 'collecting', message: audit?.state === 'error' ? `Audit failed: ${audit.error}` : 'The audit is queued or collecting. Reload in a few minutes for the score and the action queue.', source: { name: 'DataForSEO Business Data', cost: Number(audit?.cost_usd || 0) } };

  const queueRows = queue.items.map((x) => ({ rank: x.rank, fix: x.fix || x.check, block: x.block, tier: x.tier, lost: x.pointsLost, owner: x.owner, minutes: x.minutes, drafts: x.drafts.length, state: x.state, success: x.successCheck, citation: x.citation, actions: x.state === DRAFT_STATE ? [{ label: 'Approve draft', href: `/local/gbp-optimizer?cid=${cid}`, method: 'post', body: { run: 1, action: 'approve', cid, item: x.id } }] : [] }));
  const extrasTables = [];
  const pack = res.extras?.localPack;
  if (pack) extrasTables.push({ title: `Competitor board — local pack for "${pack.keyword}" (we rank ${pack.ourRank ?? 'outside the top 20'})`, columns: [{ key: 'title', label: 'Business' }, { key: 'rank', label: 'Rank', align: 'right' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'votes', label: 'Reviews', align: 'right' }, { key: 'votesGap', label: 'Review gap vs us', align: 'right' }, { key: 'category', label: 'Category' }], rows: pack.competitors.map((c) => ({ title: c.title, rank: c.rank, rating: c.rating ?? '—', votes: c.votes ?? '—', votesGap: c.votesGap ?? '—', category: c.category || '' })), note: 'Top 3 from public Maps data in the same audit run. Category gaps name categories to check — only add one you can truly deliver.' });
  const cit = res.extras?.citations;
  if (cit) extrasTables.push({ title: `Citations & NAP — ${cit.consistent} of ${cit.found} same-name listings consistent`, columns: [{ key: 'title', label: 'Listing' }, { key: 'phone', label: 'Phone' }, { key: 'url', label: 'Website' }, { key: 'consistent', label: 'Matches profile', kind: 'chip' }], rows: cit.rows.map((r) => ({ title: r.title, phone: r.phone || '—', url: r.url || '—', consistent: r.consistent ? 'yes' : 'MISMATCH' })), note: 'From the DataForSEO Business Listings database (public data). Mismatches are duplicate/legacy candidates for the owner to fix in each directory — RankHub never edits listings.' });
  const llm = res.extras?.llm;
  if (llm) extrasTables.push({ title: 'AI visibility (LLM Mentions)', columns: [{ key: 'k', label: 'Check' }, { key: 'v', label: 'Result' }], rows: [{ k: 'Business cited or named in AI answers', v: llm.found ? `yes — ${llm.citedIn} citation(s)` : 'not found' }, { k: 'Mentions examined', v: String(llm.mentions) }, { k: 'Platforms', v: llm.platforms.join(', ') || '—' }], note: 'DataForSEO LLM Mentions over public AI-answer data; logged honestly as found / not found.' });
  return {
    ...base, state: 'ok',
    verdict: { label: `${res.score}/100`, tone: res.score >= 80 ? 'good' : res.score >= 50 ? 'warn' : 'bad', why: `action queue: ${queue.items.length} fix(es), ~${queue.totalMinutes} min, ${queue.totalPointsLost} points on the table` },
    kpis: [
      { label: 'Health score', value: `${res.score}/100`, sub: res.measuredScore != null ? `${res.measuredScore}% of measurable points` : '' },
      { label: 'Action queue', value: queue.items.length, sub: `${queue.totalPointsLost} points recoverable` },
      { label: 'Drafts ready', value: queue.draftCount, sub: DRAFT_STATE },
      { label: 'Owner time', value: `~${queue.totalMinutes} min`, sub: 'for the whole queue' },
      { label: 'Profile', value: res.profile?.rating != null ? `${res.profile.rating} ★` : '—', sub: res.profile ? `${res.profile.votes ?? 0} reviews · ${res.profile.category || ''}` : '' },
    ],
    charts: [{ id: 'blocks', type: 'bar', title: 'Points earned vs available, per block', labels: res.blocks.map((b) => b.name), datasets: [{ label: 'Earned', data: res.blocks.map((b) => b.earned) }, { label: 'Available', data: res.blocks.map((b) => b.points) }] }],
    tables: [
      { title: 'The 9 Paige blocks', columns: [{ key: 'name', label: 'Block' }, { key: 'earned', label: 'Earned', align: 'right' }, { key: 'points', label: 'Points', align: 'right' }], rows: res.blocks.map((b) => ({ name: `${b.block} ${b.name}`, earned: b.earned, points: b.points })) },
      { title: `Action queue — prioritized fixes (${queue.items.length})`, columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'fix', label: 'Fix' }, { key: 'tier', label: 'Tier', kind: 'chip' }, { key: 'block', label: 'Block' }, { key: 'lost', label: 'Points lost', align: 'right' }, { key: 'owner', label: 'Owner' }, { key: 'minutes', label: 'Minutes', align: 'right' }, { key: 'drafts', label: 'Drafts', align: 'right' }, { key: 'state', label: 'State', kind: 'chip' }, { key: 'success', label: 'Success check' }, { key: 'citation', label: 'Doctrine', hidden: true }], rows: queueRows, note: 'Ranked blockers → point gaps → cadence (gbp-optimize workflow). Every item is a draft for owner approval — approving never publishes anything; the owner pastes it into Google themselves.' },
      ...extrasTables,
    ],
    actions: [{ label: 'White-label client report', href: `/local/gbp-optimizer?cid=${cid}`, method: 'post', body: { run: 1, action: 'report', cid } }],
    source: { name: 'DataForSEO Business Data (my_business_info, my_business_updates, reviews) + own website fetch — public data, not the GBP API', fetchedAt: audit.finished_at || audit.started_at, cost: Number(audit.cost_usd || 0) },
    computed: `Score = the Paige 60-check rubric (data/rules/paige-gbp-60.json, 39 scored rows, 100 points over 9 blocks) evaluated by the shared harvest scorer; unmeasured checks earn 0 and are named, never guessed. The action queue is built from the failing checks: owner + minutes come from the optimizer effort table, drafts are generated from facts on the public profile only. Compliance rails: ${COMPLIANCE_RAILS.join('; ')}.`,
  };
});

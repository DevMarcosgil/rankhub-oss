// src/tools/grow-board.js — Grow Classic parity, Board batch: the Classic twins of the ROS
// Grow surfaces /ros/grow/board (Business Health Board), /ros/grow/campaigns (Growth
// Campaigns), /ros/grow/strategy (Strategy Turns) and /ros/grow/market-review (Monthly
// Market Review). Every read and write runs through the SAME service layer the ROS
// routes use — ros-boardroom-metrics.js + ros-boardroom-register.js (board),
// campaign-store.js + campaign-engine.js (campaigns), strategy-turns.js (turns) and
// market-review.js + campaign-store.js + territory-store.js (review) — so the pages
// cannot drift from the ROS originals. No logic is duplicated here; this file only
// adapts the tool-handler contract ({ state, view, extra, flash }) to those services.
//
// Gates mirror the ROS routes:
//   board          — directOwner(req.auth), exactly like ros-boardroom.js's guard.
//   campaigns /
//   strategy /
//   market-review  — ROS requires packScope.canManageTeam (writable + the field/team
//                    'admin' grant + security can(auth,'admin')) AND the 'seo' app
//                    (appsFor). Classic has no packScope, so canManageTeam is rebuilt
//                    from the same two checks: security can(auth,'admin') plus the
//                    field/team permissionsFor grant (owner/admin roles hold ALL
//                    grants there, so they skip the lookup, as in permissionsFor).
// Calendar export: the ROS route GET /ros/grow/board/calendar.ics stays mounted in
// the ROS app, so the Classic board page links to it instead of faking a download
// through the tool contract (which renders HTML view models only). The strategy
// season archive download links to the ROS route for the same reason.
import { randomUUID } from 'node:crypto';
import { registerTool } from './registry.js';
import { q } from '../db.js';
import { can } from '../security.js';
import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { permissionsFor } from '../field/team.js';
import { dollars } from '../books/charts.js';
import { boardMetrics, boardPeriod, localToday, trailingPeriod, earningsBridge, earningsInputs } from '../ros/ros-boardroom-metrics.js';
import { readRegister, addItem, updateItem } from '../ros/ros-boardroom-register.js';
import { campaignBook, changeCampaign } from '../ros/campaign-store.js';
import { mode, tactics } from '../ros/campaign-engine.js';
import { getSeason, takeAction } from '../ros/strategy-turns.js';
import { paths } from '../ros/strategy-catalog.js';
import { campaignReview, serviceReview, companyReview, realtyReview, plays as marketPlays } from '../ros/market-review.js';
import { readTerritories } from '../ros/territory-store.js';
import { companyBoard } from '../ros/company-profiles.js';
import { readRealtySales } from '../ros/realty-sales.js';
import { readStrategyResources } from '../ros/strategy-resources.js';
import { priorMonth } from '../ros/territory-board.js';
import { monthOf, utcToday } from '../ros/realty-import.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. Grow pages run on the selected project.', source: src() });
const denied = (message) => ({ state: 'empty', statusCode: 403, message, source: src() });
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });
const bodyOf = (ctx) => ({ ...(ctx.req.query || {}), ...(ctx.req.body && typeof ctx.req.body === 'object' ? ctx.req.body : {}) });
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(bodyOf(ctx).action || '') : '');
const money = (cents) => (cents == null ? '—' : (String(cents).startsWith('-') ? '−$' : '$') + dollars(cents).replace(/^-/, ''));

/** ROS canManageTeam + 'seo' app gate for campaigns / strategy / market-review. */
async function growGate(ctx, scope) {
  if (!can(ctx.req.auth, 'admin')) return false;
  const manage = ['owner', 'admin'].includes(ctx.user?.role) || (await permissionsFor(scope)).has('admin');
  if (!manage) return false;
  return (await appsFor(scope.workspaceId)).has('seo');
}

const areasFor = async (scope) => q('SELECT id,name FROM strategy_areas WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name', [scope.workspaceId, scope.projectId]);

// ------------------------------------------------------------------ Business Health Board
registerTool('grow/board', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!directOwner(ctx.req.auth)) return denied('Only the workspace owner can open the board.');
  const scope = scopeOf(ctx);
  const body = bodyOf(ctx);
  const action = actionOf(ctx);
  let flash = '';
  try {
    const today = localToday();
    const period = boardPeriod(body, today);
    if (action === 'add-item') {
      const id = await addItem(scope, body);
      flash = `Board record #${id} saved.`;
    } else if (action === 'update-item') {
      const id = await updateItem(scope, body.id, body);
      flash = `Board record #${id} updated.`;
    } else if (action && !['bridge', 'period'].includes(action)) {
      return { state: 'error', message: 'Unknown action.', source: src() };
    }
    const [metrics, register] = await Promise.all([
      // ROS passes req.canOpenRelated('/ros/money/1099') as the Books gate; the board is
      // already direct-owner-only here, so Books statements are enabled for the owner.
      boardMetrics(scope, period, true, today),
      readRegister(scope, today),
    ]);
    const trailing = trailingPeriod(metrics.books, period, today);
    const bridge = action === 'bridge' ? await earningsBridge(scope, trailing, body) : null;
    const view = { project_id: ctx.project.id, today, period, trailing, bridge, ...metrics, ...register };
    const current = metrics.books.current;
    return {
      state: 'ok',
      view: 'grow-board',
      source: src(),
      ...(flash ? { flash } : {}),
      kpis: [
        { label: 'Net income', value: money(current?.profit), sub: period.from + ' to ' + period.to },
        { label: 'Bank balances', value: money(current?.closing), sub: 'At period end' },
        { label: 'Invoiced', value: money(metrics.sales.current.billed), sub: String(metrics.sales.current.invoices) + ' issued USD invoices' },
        { label: 'Past due now', value: money(metrics.receivables.overdue), sub: money(metrics.receivables.open) + ' open today' },
      ],
      extra: { view, earningsInputs, newKey: randomUUID },
    };
  } catch (e) {
    if (e.crm) return { state: 'error', message: e.message, source: src() };
    throw e;
  }
}, { cost: 'local' });

// ------------------------------------------------------------------ Growth Campaigns (market rounds — NOT /crm/campaigns)
registerTool('grow/campaigns', async (ctx) => {
  if (!ctx.project) return noProject();
  const scope = scopeOf(ctx);
  if (!(await growGate(ctx, scope))) return denied('Growth campaigns are owner tools: they need the admin permission and the SEO app.');
  const body = bodyOf(ctx);
  const post = ctx.req.method === 'POST';
  let vertical; let error = ''; let flash = ''; let savedId = null;
  try {
    vertical = mode(body.vertical);
    if (post) {
      if (ctx.req.query?.id !== undefined && body.id !== undefined && String(body.id) !== String(ctx.req.query.id)) {
        return { state: 'error', statusCode: 404, message: 'Campaign not found.', source: src() };
      }
      const saved = await changeCampaign(scope, vertical, body);
      savedId = saved.id;
      flash = 'Saved to your journal. No messages sent or money spent.';
    }
  } catch (e) {
    if (!e.crm) throw e;
    if (!vertical || e.statusCode === 404) return { state: 'error', statusCode: e.statusCode, message: e.message, source: src() };
    error = e.message;
  }
  const book = await campaignBook(scope, vertical);
  const wanted = savedId ?? body.id;
  if (wanted !== undefined && wanted !== '' && !book.campaigns.some((c) => String(c.id) === String(wanted))) {
    return { state: 'error', statusCode: 404, message: 'Campaign not found.', source: src() };
  }
  const current = book.campaigns.find((c) => String(c.id) === String(wanted))
    || book.campaigns.find((c) => c.state === 'active' || c.state === 'paused');
  const areas = vertical === 'services' ? await areasFor(scope) : [];
  const decisions = current ? await q(`SELECT revision,action,DATE_FORMAT(created_at,'%Y-%m-%d') day,
      JSON_UNQUOTE(JSON_EXTRACT(detail_json,'$.reason')) reason
      FROM strategy_campaign_events WHERE workspace_id=? AND project_id=? AND campaign_id=?
      AND action IN ('correct','resume','stop') ORDER BY revision DESC LIMIT 100`, [scope.workspaceId, scope.projectId, current.id]) : [];
  return {
    state: 'ok',
    view: 'grow-campaigns',
    source: src(),
    ...(flash ? { flash } : {}),
    extra: { book, vertical, tactics: tactics[vertical], areas, current: current || null, decisions, error },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Strategy Turns
registerTool('grow/strategy', async (ctx) => {
  if (!ctx.project) return noProject();
  const scope = scopeOf(ctx);
  if (!(await growGate(ctx, scope))) return denied('Strategy turns are owner tools: they need the admin permission and the SEO app.');
  const body = bodyOf(ctx);
  let vertical; let error = ''; let flash = '';
  try {
    vertical = mode(body.vertical);
    if (ctx.req.method === 'POST') {
      await takeAction(scope, vertical, body);
      flash = 'Saved.';
    }
  } catch (e) {
    if (!e.crm) throw e;
    if (!vertical || e.statusCode === 404) return { state: 'error', statusCode: e.statusCode, message: e.message, source: src() };
    error = e.message;
  }
  const view = await getSeason(scope, vertical);
  const ids = [scope.workspaceId, scope.projectId];
  const areas = vertical === 'services' ? await areasFor(scope) : [];
  const past = await q(`SELECT season,COUNT(*) turns,SUM(earned) wins,MAX(DATE_FORMAT(closed_at,'%Y-%m-%d')) ended
      FROM strategy_moves WHERE workspace_id=? AND project_id=? AND vertical=? AND season<?
      GROUP BY season ORDER BY season DESC LIMIT 24`, [...ids, vertical, view.season]);
  const history = await q(`SELECT action,season,DATE_FORMAT(created_at,'%Y-%m-%d') day,
      JSON_UNQUOTE(JSON_EXTRACT(detail,'$.reason')) reason FROM strategy_events
      WHERE workspace_id=? AND project_id=? AND vertical=? AND action IN ('allocate','next','correct')
      ORDER BY revision DESC LIMIT 25`, [...ids, vertical]);
  const track = view.tracks.find((t) => t.key === body.track) || view.tracks.find((t) => t.aim === view.aim);
  const selected = track.plays.find((p) => p.id === body.play)
    || track.plays.find((p) => view.available.includes(p.id) && !view.earned.includes(p.id)) || track.plays[0];
  return {
    state: 'ok',
    view: 'grow-strategy',
    source: src(),
    ...(flash ? { flash } : {}),
    extra: { view, vertical, track, selected, areas, past, history, paths, error },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Monthly Market Review (read-only)
registerTool('grow/market-review', async (ctx) => {
  if (!ctx.project) return noProject();
  const scope = scopeOf(ctx);
  if (!(await growGate(ctx, scope))) return denied('The monthly market review is an owner tool: it needs the admin permission and the SEO app.');
  const body = bodyOf(ctx);
  try {
    const today = utcToday();
    const month = monthOf(body.month ?? today.slice(0, 7));
    if (month < '2000-01' || month > today.slice(0, 7)) return { state: 'error', statusCode: 400, message: 'Choose a valid reporting month.', source: src() };
    const vertical = mode(body.vertical);
    const old = priorMonth(month);
    const { campaigns } = await campaignBook(scope, vertical);
    const outcomes = campaignReview(campaigns, vertical, month, today);
    let market = null; let licensed = null; let companies = null;
    if (vertical === 'services') {
      const apps = await appsFor(scope.workspaceId);
      const field = apps.has('field') && apps.has('crm');
      const roster = field ? await readStrategyResources(scope) : null;
      const data = await readTerritories(scope, { month }, { field, resources: roster?.territories });
      market = serviceReview(data);
      companies = companyReview(await companyBoard(scope, month), market.ranked);
    } else {
      const current = await readRealtySales(scope, month);
      const previous = current.connected && current.areas.length && current.coverage ? await readRealtySales(scope, old) : null;
      licensed = previous && (!previous.connected || previous.version !== current.version)
        ? { available: false, reason: 'Source access changed. Reload after checking permissions.' }
        : realtyReview(current, previous);
    }
    const report = {
      vertical, month, previousMonth: old, today, partial: month === today.slice(0, 7),
      outcomes, market, companies, plays: marketPlays(vertical, outcomes, market),
    };
    return { state: 'ok', view: 'grow-market-review', source: src(), extra: { report, licensed } };
  } catch (e) {
    if (e.crm) return { state: 'error', statusCode: e.statusCode, message: e.message, source: src() };
    throw e;
  }
}, { cost: 'local' });

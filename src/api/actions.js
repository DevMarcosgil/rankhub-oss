// Form actions (the POST /x/... handlers behind the app's buttons) exposed to the API without copying
// them: POST /api/v1/actions/<path> re-enters the real handler through app.inject() as the key's user, so
// ownership checks, the Social publish gate (routes/harvest.js) and every confirm tick run unchanged.
// Two classes are gated at the API too, before the handler is reached:
//   publish  sends or publishes something outside RankHub (posts, report emails, public share links)
//            -> needs "confirm": true
//   spend    queues paid work (DataForSEO, Claude) -> needs "run": true and "confirm": true
// Everything else is a free write (save a list, add a competitor, pause a schedule).
import { internalHeaders } from '../auth.js';

// Route patterns as Fastify registers them. A test fails if a pattern here no longer exists.
export const PUBLISH = [
  '/x/social/posts',
  '/x/social/posts/:id/publish',
  '/x/social/schedule',
  '/x/reports/:id/send',
  '/x/reports/:id/schedule',
  '/x/reports/:id/cadence',
  '/x/share/:kind/:id',
];
export const SPEND = [
  '/x/ai/run',
  '/x/onpage/campaigns/:id/run',
  '/x/map-rank/schedules',
  '/x/map-rank/schedules/:id/resume',
  '/x/map-rank/grids/:id/schedule',
  '/x/gbp-monitor/schedule',
  '/x/gbp-monitor/schedule/resume',
  '/x/gaps3/pr/topic-search',
  '/x/gaps3/pr/pitch',
  '/x/gaps3/pr/brand-bio',
  '/x/social/recommendations',
];

// POST routes that are not buttons for a signed-in user (login, webhooks, settings, the API itself).
const NOT_ACTIONS = /^\/(login|signup|logout|api\/|mcp$|settings\/api-keys|hooks\/in\/)/; // 106: public inbound webhooks are not app actions

export function classify(pattern) {
  if (PUBLISH.includes(pattern)) return 'publish';
  if (SPEND.includes(pattern)) return 'spend';
  return 'write';
}

/** Every POST form action of the app, from the route table app.js collects. */
export function actionList(routeTable) {
  const seen = new Set();
  const out = [];
  for (const r of routeTable) {
    if (r.method !== 'POST' || NOT_ACTIONS.test(r.url) || r.url.startsWith('/:toolkit') || seen.has(r.url)) continue;
    seen.add(r.url);
    const cls = classify(r.url);
    out.push({ path: r.url, class: cls, endpoint: `/api/v1/actions${r.url}`, requires: cls === 'publish' ? ['confirm'] : cls === 'spend' ? ['run', 'confirm'] : [] });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Finds the registered pattern for a concrete path (/x/reports/12/send -> /x/reports/:id/send). */
export function matchAction(list, path) {
  const segs = path.split('/');
  return list.find((a) => {
    const p = a.path.split('/');
    return p.length === segs.length && p.every((s, i) => s.startsWith(':') ? segs[i] !== '' : s === segs[i]);
  }) || null;
}

// JSON body -> the form fields the handler reads ('1' for ticked boxes).
function toForm(args = {}) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'run' || v === undefined || v === null) continue;
    if (typeof v === 'boolean') { if (v) out[k] = '1'; }
    else if (Array.isArray(v)) out[k] = v.map(String);
    else if (typeof v === 'object') continue;
    else out[k] = String(v);
  }
  return out;
}

/** Runs one action as the authenticated user. Returns { status, body }. */
export async function runAction(app, auth, path, args = {}) {
  const list = actionList(app.routeTable);
  // Plain path segments only: no query string, encoding or dot segments that could make the injected URL
  // land on a different route than the one whose gate class was checked.
  const clean = /^(\/[A-Za-z0-9_-]+)+$/.test(path);
  const action = clean ? matchAction(list, path) : null;
  if (!action) return { status: 404, body: { error: 'unknown_action', message: `No form action at ${path}. GET /api/v1/actions lists them.` } };
  if (action.class === 'publish' && args.confirm !== true) {
    return { status: 409, body: { error: 'confirm_required', class: 'publish', message: 'This publishes or sends outside RankHub. Re-send with "confirm": true. The publish gate still runs.' } };
  }
  if (action.class === 'spend' && (args.run !== true || args.confirm !== true)) {
    return { status: 409, body: { error: 'confirm_required', class: 'spend', message: 'This queues paid work. Re-send with "run": true and "confirm": true. Plan caps still apply.' } };
  }
  // Re-entered as the caller: an API key keeps its scopes, so the app's permission hook checks the action too.
  const res = await app.inject({ method: 'POST', url: path, payload: toForm(args), headers: { ...internalHeaders(auth), accept: 'application/json' } });
  const location = res.headers.location || null;
  const body = { action: action.path, class: action.class, status: res.statusCode, ok: res.statusCode < 400, redirect: location };
  if (location) {
    const u = new URL(location, 'http://x');
    if (u.pathname === '/login') return { status: 401, body: { ...body, ok: false, error: 'unauthorized' } };
    const flash = Object.fromEntries([...u.searchParams].filter(([k]) => !['project', 'tab'].includes(k)));
    body.flash = flash;
    if (flash.qa) { body.ok = false; body.blocked_by = 'publish_gate'; body.failing = flash.qa.split(',').map((s) => s.trim()).filter(Boolean); }
    if (flash.op === 'confirm') { body.ok = false; body.error = 'confirm_required'; }
    if (flash.op === 'not-owner') { body.ok = false; body.error = 'owner_only'; }
  } else if (res.statusCode >= 400) {
    body.error = res.body.slice(0, 300);
  } else {
    body.content_type = res.headers['content-type'] || null;
  }
  return { status: body.ok ? 200 : res.statusCode >= 400 ? res.statusCode : 422, body };
}

// ROS link keeper: once someone is inside a native ROS screen, every link
// that has a native twin stays in ROS. Engines, fragments and older partials
// still emit Classic hrefs (/field/board, /books/home, /crm/contacts...);
// rewriting them at send time means a 55-year-old owner clicking around never
// lands on a dense Classic screen by accident. The only ways back to Classic
// are links marked data-allow-classic="true" (the topbar toggle and the few
// "more options" links for features ROS does not have yet).
import { NATIVE_CARD_BY_ROUTE } from '../routes/library.js';

const pick = (q, ...keys) => {
  for (const k of keys) {
    const v = q.get(k);
    if (v && /^\d+$/.test(v)) return v;
  }
  return null;
};

// Classic path -> native href. Functions read the query (ids, "new" flags).
const RULES = {
  '/field/board': (q) => (q.get('new') === '1' ? '/ros/leads/new' : '/ros/jobs'),
  '/field/job': (q) => {
    const id = pick(q, 'id', 'job');
    return id ? `/ros/jobs/${id}` : '/ros/jobs';
  },
  '/field/change-orders': (q) => {
    const id = pick(q, 'job', 'job_id');
    return id ? `/ros/jobs/${id}/change-orders` : '/ros/jobs';
  },
  '/field/change-order': (q) => {
    const id = pick(q, 'job', 'job_id');
    return id ? `/ros/jobs/${id}/change-orders` : '/ros/jobs';
  },
  '/field/profit': (q) => {
    const id = pick(q, 'job', 'job_id');
    return id ? `/ros/jobs/${id}/costing` : '/ros/money?tab=costs';
  },
  '/field/calendar': (q) => (q.get('new') === '1' ? '/ros/schedule/assign' : '/ros/schedule'),
  '/field/schedule': () => '/ros/schedule/assign',
  '/field/approvals': () => '/ros/approvals',
  '/crm/estimates': () => '/ros/estimates',
  '/field/proposal': (q) => (q.get('id') ? null : '/ros/estimates?kind=proposal'),
  '/crm/payments': (q) => (q.get('doc') ? null : '/ros/money/invoices'),
  '/books/profit-loss': () => '/ros/money/books',
  '/books/payables': () => '/ros/money?tab=costs',
  '/crm/contacts': (q) => {
    const id = pick(q, 'contact', 'id');
    return id ? `/ros/customers/${id}` : '/ros/customers';
  },
  '/crm/conversations': (q) => {
    const id = pick(q, 'c');
    return id ? `/ros/messages?c=${id}` : '/ros/messages';
  },
  // Pipelines rebuild 2026-12-20: the Classic board has a native ROS twin; the pipeline ADMIN tab and a
  // single deal's page do not, so those links stay Classic instead of falling through inconsistently.
  '/crm/opportunities': (q) => {
    if (q.get('tab') || q.get('opportunity')) return null;
    const pipe = pick(q, 'pipeline_id', 'pipeline');
    return pipe ? `/ros/pipeline?pipeline=${pipe}` : '/ros/pipeline';
  },
  '/crm/calls': () => '/ros/calls',
  // Tasks bugfix (2026-12-19): the route map alone sent every /crm/tasks link to
  // /ros/follow-ups (Bid Follow-Ups, a stale twin from before the ROS Tasks app)
  // and dropped ?tab=deleted, so the Deleted link never reached a deleted view.
  '/crm/tasks': (q) => {
    if (q.get('tab') === 'deleted') return '/ros/tasks-deleted';
    const id = pick(q, 'task', 'id');
    return id ? `/ros/tasks/${id}` : '/ros/tasks';
  },
  '/overview': () => '/library',
};

function withProject(href, project) {
  if (!project || /[?&]project=/.test(href)) return href;
  const [path, hash] = href.split('#');
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}${hash ? `#${hash}` : ''}`;
}

/** Native ROS href for a Classic href, or null when ROS has no twin. */
export function rosNativeHref(href, fallbackProject = null) {
  const raw = String(href || '').replace(/&amp;/g, '&');
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/ros/')) return null;
  let url;
  try { url = new URL(raw, 'http://x'); } catch { return null; }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const rule = RULES[path];
  const target = rule ? rule(url.searchParams) : NATIVE_CARD_BY_ROUTE[path];
  if (!target) return null;
  return withProject(target, url.searchParams.get('project') || fallbackProject);
}

const A_TAG = /<a\b[^>]*>/gi;
const HREF = /\bhref="([^"]*)"/i;

/** Rewrite every <a href> in an HTML document that has a native ROS twin. */
export function keepLinksInRos(html, { project = null } = {}) {
  if (typeof html !== 'string' || !html.includes('href="/')) return html;
  return html.replace(A_TAG, (tag) => {
    if (/\bdata-allow-classic\b/i.test(tag)) return tag;
    const m = tag.match(HREF);
    if (!m) return tag;
    const next = rosNativeHref(m[1], project);
    if (!next) return tag;
    return tag.replace(HREF, `href="${next.replace(/&/g, '&amp;')}"`);
  });
}

/** Fastify onSend hook body: native ROS screens, all /library/* pages, and long-tail tools rendered in the ROS App Shell (layout-app.ejs). Classic (body.classic-unified) is never touched. */
export function rosLinkKeeperHook(enabled) {
  return async function rosLinkKeeper(req, reply, payload) {
    if (!enabled() || typeof payload !== 'string') return payload;
    const type = String(reply.getHeader('content-type') || '');
    if (!type.includes('text/html')) return payload;
    const path = String(req.url || '').split('?')[0];
    const isRosPath = path.startsWith('/ros/') || path === '/library' || path.startsWith('/library/');
    const isRosAppShell = !isRosPath && /<body\b[^>]*\bclass="app lib-shell"/i.test(payload);
    if (!isRosPath && !isRosAppShell) return payload;
    const project = req.query?.project && /^\d+$/.test(String(req.query.project)) ? String(req.query.project) : null;
    return keepLinksInRos(payload, { project });
  };
}

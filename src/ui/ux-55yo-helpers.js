// Server-side & view-model helpers fixing the 8 live 55-year-old-eyes UX defects.
// Preserves /crm/payments in curated destinations (ui.workspaces.pure.test.js).

const RETIRED_SINGULAR_JOB_ROUTES = new Set([
  '/field/estimate',
  '/field/order',
  '/field/job',
  '/concierge/move',
  '/concierge/request',
]);

// Singular detail tile -> the list/board routes that make it a duplicate on an app home.
// Owner order (Dec 8 recheck): the Jobs app showed Job/Jobs, Estimate/Estimates and
// Move/Moves side by side; the singular tile is hidden when its list is also present.
// The detail screen itself is untouched — it opens from a record on the list.
const SINGULAR_LIST_ROUTES = {
  '/field/estimate': ['/field/estimates'],
  '/field/order': ['/field/orders'],
  '/field/job': ['/field/jobs', '/field/board'],
  '/concierge/move': ['/concierge/moves'],
  '/concierge/request': ['/concierge/requests'],
};

export function withRosLayoutProjects(locals = {}, projects = [], activeProjectId = null) {
  const safeProjects = Array.isArray(projects) ? projects : [];
  const active =
    safeProjects.find((p) => Number(p.id) === Number(activeProjectId)) ||
    locals.project ||
    safeProjects[0] ||
    null;
  return {
    ...locals,
    projects: safeProjects,
    project: active,
    showBusinessSwitcher: safeProjects.length > 0,
  };
}

export function filterDuplicateJobTiles(tiles = []) {
  if (!Array.isArray(tiles)) return [];
  const pathOf = (t) => String((t && (t.path || t.href || t.route)) || '').trim();
  const paths = new Set(tiles.map(pathOf));
  return tiles.filter((tile) => {
    const p = pathOf(tile);
    if (p === '/crm/payments') return true;
    if (!RETIRED_SINGULAR_JOB_ROUTES.has(p)) return true;
    const lists = SINGULAR_LIST_ROUTES[p] || [];
    return !lists.some((list) => paths.has(list));
  });
}

export function normalizeRosDockLinks(items = []) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const label = String(item.label || '').trim().toLowerCase();
    const href = String(item.href || '').trim();
    if (label === 'today' || href === '/field/home') {
      return { ...item, href: '/library/app/today' };
    }
    if (label === 'jobs' && href === '/field/board') {
      return { ...item, href: '/library/app/jobs' };
    }
    return item;
  });
}

export function ensureModeToggleLocals(locals = {}, currentPath = '') {
  const path = String(currentPath || '').trim();
  let rosReturnHref = '/library';
  if (path.startsWith('/field/board') || path.startsWith('/field/jobs')) {
    rosReturnHref = '/library/app/jobs';
  } else if (path.startsWith('/field/payments') || path.startsWith('/crm/payments')) {
    rosReturnHref = '/library/app/money';
  } else if (path.startsWith('/field/calendar')) {
    rosReturnHref = '/library/app/schedule';
  } else if (path.startsWith('/field/home') || path.startsWith('/today')) {
    rosReturnHref = '/library/app/today';
  }
  return {
    ...locals,
    showModeToggle: true,
    rosReturnHref,
  };
}

export function formatUsPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10) return String(raw || '').trim();
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}

export function humanizeSeoLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.toLowerCase().startsWith('sc-domain:')) {
    return s.slice('sc-domain:'.length).trim();
  }
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(s)) {
    const words = s.replace(/_/g, ' ').toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return s;
}

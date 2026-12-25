// App Library store + view model (Phase 1, 2026-11-30). Per-user shell preferences live
// in ui_library_prefs (migration 534), always scoped by workspace_id + user_id. The view
// model applies the workspace's entitled product apps (req.apps) so a library never
// offers an app the workspace has not got - the same gate the tool pages apply.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { destinationOf } from './workspaces.js';
import {
  APPS_REGISTRY, CATEGORIES, WORKFLOWS, appById, appsForCategory, captureApps, isVisible, isDiscoverable,
} from './app-registry.js';
import { defaultShelfPages } from '../ros/app-shelf.js';

export const DOCK_MAX = 4;
// Spec §3: the dock ships with Today · Jobs · Schedule · Calls.
export const DEFAULT_DOCK = ['field', 'jobs', 'schedule', 'calls'];

export function libraryMode(auth, ui = config.ui) {
  if (ui?.appLibrary) return 'global';
  if (!ui?.appLibraryPreview || auth?.kind !== 'session' || auth.user?.role !== 'owner' ||
      auth.internal || auth.support || auth.impersonator) return null;
  const workspaceId = auth.workspace?.id;
  const userId = auth.user.id;
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0 || !Number.isSafeInteger(userId) || userId <= 0) return null;
  return ui.appLibraryPreview === `${workspaceId}:${userId}` ? 'preview' : null;
}

// A dock is a list of visible registry app ids, at most DOCK_MAX, no repeats. Unknown
// or gated ids are dropped - a pin can never point at an app that does not exist.
export function cleanDock(ids) {
  const out = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const app = appById(String(id));
    if (app && isVisible(app) && !out.includes(app.id)) out.push(app.id);
    if (out.length >= DOCK_MAX) break;
  }
  return out;
}

// ---- App Shelf pages (2026-12-14) -------------------------------------------------
// iPhone-style home screens for the App Library: named pages of registry apps the
// signed-in person can rearrange. Persisted as JSON on the prefs row (migration 807);
// NULL means "never customized" and the default screens below are served instead.
// A page may only hold REAL apps: discoverable registry entries (visible, not gated,
// not a browse alias) with a route, that the workspace is entitled to and the person's
// role can open - the same `allowed` test libraryModel applies. Anything else is
// dropped on save and on render, so a saved layout can never point at a dead tile.
export const SHELF_MAX_PAGES = 6;
export const SHELF_MAX_APPS_PER_PAGE = 12;
export const SHELF_PAGE_NAME_MAX = 40;

export function cleanShelfPages(pages, { entitledApps, access, isInternal = true } = {}) {
  const allowed = (a) => isDiscoverable(a) && !!a.route && (isInternal || !a.internalOnly) && entitled(a, entitledApps) &&
    (!access || ['full', 'view'].includes(access[destinationOf(a).destination]));
  const out = [];
  for (const [i, page] of (Array.isArray(pages) ? pages : []).entries()) {
    const seen = new Set();
    const apps = [];
    for (const id of Array.isArray(page?.apps) ? page.apps : []) {
      const app = appById(String(id));
      if (!app || seen.has(app.id) || !allowed(app)) continue;
      seen.add(app.id);
      apps.push(app.id);
      if (apps.length >= SHELF_MAX_APPS_PER_PAGE) break;
    }
    if (!apps.length) continue;
    const name = String(page?.name || '').trim().slice(0, SHELF_PAGE_NAME_MAX) || `Screen ${i + 1}`;
    out.push({ name, apps });
    if (out.length >= SHELF_MAX_PAGES) break;
  }
  return out;
}

// The layout a person actually sees: their saved pages when they have customized,
// otherwise the default screens for the project's trade. Apps resolve to registry
// objects (fresh copies are the caller's to annotate with hrefs).
export function shelfLayout({ prefs, tradeKey = 'default', entitledApps, access, isInternal = true } = {}) {
  const ctx = { entitledApps, access, isInternal };
  const custom = prefs?.shelfPages ? cleanShelfPages(prefs.shelfPages, ctx) : [];
  const source = custom.length ? custom : defaultShelfPages(tradeKey);
  const pages = (custom.length ? source : cleanShelfPages(source, ctx))
    .map((p) => ({ name: p.name, apps: p.apps.map((id) => appById(id)).filter(Boolean) }));
  return { customized: custom.length > 0, pages };
}

export async function getPrefs(workspaceId, userId) {
  const row = await one('SELECT view, dock, shelf_pages FROM ui_library_prefs WHERE workspace_id = ? AND user_id = ?', [workspaceId, userId]).catch(() => null);
  let dock = null;
  if (row?.dock) { try { dock = cleanDock(typeof row.dock === 'string' ? JSON.parse(row.dock) : row.dock); } catch { dock = null; } }
  let shelfPages = null;
  if (row?.shelf_pages) {
    try {
      const parsed = typeof row.shelf_pages === 'string' ? JSON.parse(row.shelf_pages) : row.shelf_pages;
      const cleaned = cleanShelfPages(parsed);
      shelfPages = cleaned.length ? cleaned : null;
    } catch { shelfPages = null; }
  }
  return {
    view: row?.view === 'app' || row?.view === 'classic' ? row.view : null,
    dock: dock && dock.length ? dock : [...DEFAULT_DOCK],
    shelfPages,
    hasRow: !!row,
  };
}

async function upsert(workspaceId, userId, fields) {
  const cols = Object.keys(fields);
  const sets = cols.map((c) => `${c} = ?`).join(', ');
  await q(
    `INSERT INTO ui_library_prefs (workspace_id, user_id, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE ${sets}`,
    [workspaceId, userId, ...cols.map((c) => fields[c]), ...cols.map((c) => fields[c])],
  );
}

export async function setView(workspaceId, userId, view) {
  if (view !== 'app' && view !== 'classic') throw new Error('view must be app or classic');
  await upsert(workspaceId, userId, { view });
  return getPrefs(workspaceId, userId);
}

export async function setDock(workspaceId, userId, ids) {
  const dock = cleanDock(ids);
  await upsert(workspaceId, userId, { dock: JSON.stringify(dock) });
  return getPrefs(workspaceId, userId);
}

// Save a person's shelf pages (cleaned to real registry apps), or clear them with
// null to go back to the default screens.
export async function setShelfPages(workspaceId, userId, pages) {
  if (pages === null || pages === undefined) {
    await upsert(workspaceId, userId, { shelf_pages: null });
    return getPrefs(workspaceId, userId);
  }
  const cleaned = cleanShelfPages(pages);
  await upsert(workspaceId, userId, { shelf_pages: cleaned.length ? JSON.stringify(cleaned) : null });
  return getPrefs(workspaceId, userId);
}

// The global default is App View. A preview owner can opt in from the Classic shell.
export function resolveView(prefs, mode) {
  if (!mode) return null;
  if (prefs?.view === 'classic' || prefs?.view === 'app') return prefs.view;
  return mode === 'global' ? 'app' : 'classic';
}

// An app is offered only when the workspace is entitled to the product app its route
// belongs to (settings, notes and other shell pages carry no toolkit and always show).
function entitled(app, entitledApps) {
  if (app.id === 'flows' && !config.flows.enabled) return false;
  if (!app.toolkit || app.toolkit === 'notes') return true;
  if (!entitledApps) return true;
  return entitledApps.has(app.toolkit);
}

// The library home model: workflow tiles, one box per category (lead app + mini
// cluster), the Capture strip, and the dock. `entitledApps` is req.apps (a Set of
// product app keys) or null to skip filtering (tests of the pure shape).
export function libraryModel({ prefs, entitledApps, access, isInternal = true } = {}) {
  const allowed = (a) => isVisible(a) && (isInternal || !a.internalOnly) && entitled(a, entitledApps) &&
    (!access || ['full', 'view'].includes(access[destinationOf(a).destination]));
  const dockIds = cleanDock(prefs?.dock?.length ? prefs.dock : DEFAULT_DOCK);
  const dock = dockIds.map((id) => appById(id)).filter(allowed)
    .map((a) => a.id === 'field' ? { ...a, name: 'Today' } : a);
  const categories = CATEGORIES.map((c) => {
    const apps = appsForCategory(c.id).filter(allowed);
    const lead = apps.find((a) => a.id === c.lead) || apps[0] || null;
    return {
      ...c,
      lead,
      minis: apps.filter((a) => a !== lead).slice(0, 4),
      count: apps.length,
      apps,
    };
  }).filter((c) => c.count > 0);
  return {
    workflows: WORKFLOWS.map((workflow) => ({
      ...workflow,
      actions: workflow.steps.map(appById).filter(allowed),
    })).filter((workflow) => workflow.actions.length),
    categories,
    capture: captureApps().filter(allowed),
    dock,
    dockIds,
    allApps: APPS_REGISTRY.filter((a) => isDiscoverable(a) && allowed(a)),
  };
}

export function categoryModel(categoryId, { entitledApps } = {}) {
  const category = CATEGORIES.find((c) => c.id === categoryId);
  if (!category) return null;
  return { category, apps: appsForCategory(categoryId).filter((a) => entitled(a, entitledApps)) };
}

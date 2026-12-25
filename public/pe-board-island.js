/**
 * Pack E — Single Interactive Island (#pe-board-island) for Classic Board Stage Drag/Filter + Offline Queue Indicator.
 * Zero-dependency ES module (React-compatible mount contract, < 3.5 KB raw, CSP-safe, zero inline handlers).
 */

export function mountBoardIsland(rootEl, options = {}) {
  if (!rootEl) return null;
  const endpoint = options.syncEndpoint || '/api/closure/sync/push';
  const stageEndpoint = options.stageEndpoint || '/hx/closure/board/filter';
  const storageKey = 'va_offline_outbox_v1';

  const readOutbox = () => {
    try {
      return JSON.parse(window.localStorage.getItem(storageKey) || '[]');
    } catch {
      return [];
    }
  };

  const writeOutbox = (items) => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(items));
    } catch {
      // Storage unavailable in private mode
    }
  };

  const renderBadge = () => {
    const pending = readOutbox().length;
    const badge = rootEl.querySelector('[data-pe-unsynced-count]');
    if (badge) {
      badge.textContent = pending === 0 ? 'All changes synced' : `${pending} unsynced change${pending === 1 ? '' : 's'}`;
      badge.setAttribute('data-state', pending === 0 ? 'synced' : 'pending');
    }
  };

  async function flushOutbox() {
    const items = readOutbox();
    if (!items.length || !navigator.onLine) {
      renderBadge();
      return { flushed: 0 };
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    });
    if (res.ok) {
      writeOutbox([]);
      renderBadge();
      return { flushed: items.length };
    }
    return { flushed: 0 };
  }

  rootEl.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-pe-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-pe-action');
    if (action === 'sync-now') {
      await flushOutbox();
    } else if (action === 'filter-stage') {
      const stage = btn.getAttribute('data-stage') || 'all';
      const target = rootEl.querySelector('[data-pe-stage-results]');
      if (target) {
        const res = await fetch(`${stageEndpoint}?stage=${encodeURIComponent(stage)}`);
        if (res.ok) target.innerHTML = await res.text();
      }
    }
  });

  window.addEventListener('online', () => {
    flushOutbox().catch(() => {});
  });

  renderBadge();
  return { flushOutbox, renderBadge };
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    const el = document.getElementById('pe-board-island');
    if (el) mountBoardIsland(el);
  });
}

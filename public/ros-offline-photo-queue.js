/**
 * RankHub ROS — Offline Field Photo Queue (Strict CSP)
 * Queues pending photo uploads while on low-signal rural roofs and retries
 * automatically with X-CSRF-Token + credentials:'same-origin' when signal returns.
 */
(function initRosOfflinePhotoQueue() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !window.localStorage) return;

  const QUEUE_KEY = 'ros_offline_photo_queue_v1';
  const crewEs = document.documentElement?.dataset?.crewLang === 'es';
  const MAX_QUEUE = 50;
  const PERMANENT_REJECT = new Set([400, 403, 404, 409, 410, 413, 415, 422]);

  function classifyStatus(status, body) {
    if (status >= 200 && status < 300) return 'done';
    if (status === 403 && body && body.error === 'csrf_invalid') return 'retry';
    if (PERMANENT_REJECT.has(status)) return 'drop';
    return 'retry';
  }

  function readQueue() {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(QUEUE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.slice(-MAX_QUEUE) : [];
    } catch (_) {
      return [];
    }
  }

  function writeQueue(items) {
    const capped = items.slice(-MAX_QUEUE);
    try {
      if (capped.length === 0) window.localStorage.removeItem(QUEUE_KEY);
      else window.localStorage.setItem(QUEUE_KEY, JSON.stringify(capped));
    } catch (_) {}
    renderBadge(capped.length);
  }

  function renderBadge(count) {
    const badge = document.querySelector('[data-ros-offline-queue-badge]');
    if (!badge) return;
    if (count <= 0) {
      badge.hidden = true;
      badge.textContent = '';
    } else {
      badge.hidden = false;
      if (crewEs) {
        badge.textContent = count === 1
          ? '1 foto pendiente. Se subirá automáticamente cuando vuelva la señal.'
          : `${count} fotos pendientes. Se subirán automáticamente cuando vuelva la señal.`;
        return;
      }
      badge.textContent = count === 1
        ? '1 photo waiting for signal — will upload automatically.'
        : `${count} photos waiting for signal — will upload automatically.`;
    }
  }

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  }

  async function flushQueue() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const queue = readQueue();
    if (queue.length === 0) return;

    const remaining = [];
    for (const item of queue) {
      try {
        const res = await fetch('/api/ros/v2/capture/attach', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': getCsrfToken(),
          },
          body: JSON.stringify(item),
        });
        if (!res.ok) {
          const body = typeof res.json === 'function' ? await res.json().catch(() => ({})) : {};
          if (classifyStatus(res.status, body) === 'retry') remaining.push(item);
        }
      } catch (_) {
        remaining.push(item);
      }
    }
    writeQueue(remaining);
  }

  window.rosEnqueueOfflinePhoto = function rosEnqueueOfflinePhoto(payload) {
    const q = readQueue();
    q.push({ ...payload, queued_at: Date.now() });
    writeQueue(q.slice(-MAX_QUEUE));
  };

  window.RankHubRosPhotoQueue = { MAX_QUEUE, classifyStatus, flushQueue };
  window.addEventListener('online', () => { flushQueue(); });
  renderBadge(readQueue().length);
  flushQueue();
})();

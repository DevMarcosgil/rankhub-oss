// Registers the Field service worker. Only under /field/ (the worker is served from /static/ with Service-Worker-Allowed: /field/).
// fix-static-cachebust (2026-10-06): this script is loaded as /static/sw-register.js?v=<deploy version>; the worker and the
// offline queue are asked for with the same ?v=, so a deploy installs a new worker instead of keeping yesterday's.
var RH_ASSET_V = (function () { try { return new URL(document.currentScript.src).searchParams.get('v') || ''; } catch (e) { return ''; } })();
(function () {
  if (!('serviceWorker' in navigator) || location.pathname.indexOf('/field/') !== 0) return;
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/static/sw.js' + (RH_ASSET_V ? '?v=' + encodeURIComponent(RH_ASSET_V) : ''), { scope: '/field/' }).catch(function () { /* offline shell is optional */ });
  });
})();
// r12-jobs BQ-21: the job page and the Job Board load the offline write queue (public/offline-queue.js).
(function () {
  if (location.pathname !== '/field/job' && location.pathname !== '/field/board') return;
  var s = document.createElement('script'); s.src = '/static/offline-queue.js' + (RH_ASSET_V ? '?v=' + encodeURIComponent(RH_ASSET_V) : ''); s.defer = true; document.head.appendChild(s);
})();

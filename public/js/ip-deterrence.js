/**
 * public/js/ip-deterrence.js
 * Strict-CSP compliant external UI deterrence script (zero inline scripts/styles).
 * Loaded ONLY when IP_PROTECTION_UI_DETERRENCE=1.
 *
 * IMPORTANT: Client-side UI deterrence is a casual-user speed bump only, NOT a
 * security boundary. Real IP protection lives on the server (src/).
 */
(function initRankHubIpDeterrence() {
  'use strict';

  function isProtectedTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    if (target.closest('input, textarea, [contenteditable="true"], [data-allow-copy="true"]')) {
      return false;
    }
    return Boolean(target.closest('[data-ip-protected="true"]'));
  }

  document.addEventListener('contextmenu', function onContextMenu(event) {
    if (isProtectedTarget(event.target)) {
      event.preventDefault();
    }
  });

  document.addEventListener('keydown', function onKeyDown(event) {
    const key = (event.key || '').toLowerCase();
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const isSaveOrSource = ctrlOrMeta && (key === 'u' || key === 's');
    const isDevToolsCombo = (ctrlOrMeta && event.shiftKey && (key === 'i' || key === 'j' || key === 'c')) || key === 'f12';
    if (isSaveOrSource || isDevToolsCombo) {
      event.preventDefault();
    }
  });
})();

/**
 * Wave 3 Owner Settings & Dark-Flag Activation UI Controller (CSP-clean)
 */
(function () {
  'use strict';

  function initLaunchGates() {
    var root = document.querySelector('[data-rh-launch-gates]');
    if (!root) return;

    var projectId = root.getAttribute('data-project-id');
    var form = root.querySelector('[data-rh-owner-form]');
    var statusEl = root.querySelector('[data-rh-owner-status]');

    if (form) {
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var fd = new FormData(form);
        var payload = {
          project_id: Number(projectId),
          target_margin_bps: fd.get('target_margin_bps') === '' ? null : Number(fd.get('target_margin_bps')),
          default_labor_rate_cents: fd.get('default_labor_rate_cents') === '' ? null : Number(fd.get('default_labor_rate_cents')),
          payment_terms_text: String(fd.get('payment_terms_text') || '').trim() || null,
          show_line_item_prices: fd.get('show_line_item_prices') === 'on',
          placeholder_wording_resolved: fd.get('placeholder_wording_resolved') === 'on',
        };
        if (statusEl) statusEl.textContent = 'Saving owner settings...';
        fetch('/api/launch/owner-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
          .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (res) {
            if (statusEl) statusEl.textContent = res.ok ? 'Owner settings saved.' : (res.d.error || 'Could not save settings.');
          })
          .catch(function () {
            if (statusEl) statusEl.textContent = 'Network error saving settings.';
          });
      });
    }

    root.addEventListener('click', function (ev) {
      var verifyBtn = ev.target.closest('[data-rh-verify-flag]');
      if (verifyBtn) {
        var vKey = verifyBtn.getAttribute('data-rh-verify-flag');
        fetch('/api/launch/dark-flags/transition', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: Number(projectId), flag_key: vKey, staging_verified: true }),
        }).then(function (r) { if (r.ok) window.location.reload(); });
        return;
      }

      var toggleBtn = ev.target.closest('[data-rh-toggle-flag]');
      if (toggleBtn) {
        var tKey = toggleBtn.getAttribute('data-rh-toggle-flag');
        var nextEnable = toggleBtn.getAttribute('data-enabled') !== '1';
        fetch('/api/launch/dark-flags/transition', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: Number(projectId), flag_key: tKey, enable: nextEnable }),
        })
          .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (res) {
            if (res.ok) window.location.reload();
            else if (statusEl) statusEl.textContent = res.d.error || 'Staging verification required before enabling.';
          });
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initLaunchGates);
  } else {
    initLaunchGates();
  }
})();

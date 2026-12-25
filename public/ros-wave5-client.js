/**
 * RankHub ROS — Wave 5 Strict-CSP Client Controller (/static/ros-wave5-client.js)
 * Zero inline handlers, zero eval/new Function, sends X-CSRF-Token + same-origin credentials.
 *
 * Progressive enhancements:
 * 1. [data-ros-copy="<selector>"] — 1-tap clipboard copy for SMS / Supply Order drafts
 * 2. [data-ros-print]             — 1-tap clean print dialog trigger
 * 3. [data-ros-danger-action]     — Safe Danger Zone fetch helper surfacing HTTP 409 refusal banners visibly
 */

(function initRosWave5Client() {
  if (typeof document === 'undefined') return;
  const crewEs = document.documentElement?.dataset?.crewLang === 'es';

  function readCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? String(meta.getAttribute('content') || '').trim() : '';
  }

  async function copyTargetText(btn) {
    const selector = btn.getAttribute('data-ros-copy');
    const target = selector ? document.querySelector(selector) : null;
    const text = target ? String(target.value || target.textContent || '').trim() : '';
    if (!text || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
    const original = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = crewEs ? 'Copiado' : 'Copied';
      setTimeout(() => {
        btn.textContent = original;
      }, 1800);
    } catch {
      // Leave text selectable if clipboard permission is unavailable
    }
  }

  async function executeDangerAction(btn) {
    const endpoint = btn.getAttribute('data-ros-danger-action');
    const bannerSelector = btn.getAttribute('data-ros-alert-target') || '[data-ros-danger-alert]';
    const banner = document.querySelector(bannerSelector);
    if (!endpoint) return;

    const csrf = readCsrfToken();
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (csrf) headers['X-CSRF-Token'] = csrf;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ confirmed: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (banner) {
          banner.hidden = false;
          banner.textContent = crewEs
            ? `No se pudo completar la acción (HTTP ${res.status}). Revisa el registro y tus permisos.`
            : body.error || `Action refused (HTTP ${res.status}).`;
        }
        return;
      }
      if (body.redirect) {
        window.location.assign(body.redirect);
      }
    } catch {
      if (banner) {
        banner.hidden = false;
        banner.textContent = crewEs ? 'Se perdió la conexión. Revisa el registro antes de volver a intentarlo.'
          : 'Connection interrupted. Nothing was deleted.';
      }
    }
  }

  document.addEventListener('click', (ev) => {
    const target = ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
    if (!target) return;

    const copyBtn = target.closest('[data-ros-copy]');
    if (copyBtn) {
      ev.preventDefault();
      copyTargetText(copyBtn);
      return;
    }

    const printBtn = target.closest('[data-ros-print]');
    if (printBtn) {
      ev.preventDefault();
      if (typeof window !== 'undefined' && typeof window.print === 'function') {
        window.print();
      }
      return;
    }

    const dangerBtn = target.closest('[data-ros-danger-action]');
    if (dangerBtn) {
      ev.preventDefault();
      executeDangerAction(dangerBtn);
    }
  });

  document.addEventListener('change', (ev) => {
    const input = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('[data-ros-logo-upload]') : null;
    if (!input || !input.files || !input.files[0]) return;
    const file = input.files[0];
    const form = input.closest('form');
    const hidden = form ? form.querySelector('[data-ros-logo-value]') : null;
    const status = form ? form.querySelector('[data-ros-logo-status]') : null;
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      if (status) status.textContent = 'Please choose a PNG or JPEG image.';
      if (hidden) hidden.value = '';
      return;
    }
    if (file.size > 1500000) {
      if (status) status.textContent = 'Logo must be under 1.5 MB.';
      if (hidden) hidden.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (hidden && typeof reader.result === 'string') hidden.value = reader.result;
      if (status) status.textContent = `Ready to save: ${file.name}`;
    };
    reader.readAsDataURL(file);
  });
})();

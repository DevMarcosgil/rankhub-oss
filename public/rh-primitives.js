/* RankHub Shared UI Primitives (strict CSP-safe, zero inline handlers)
 * - Persisted Light/Dark theme toggle ([data-rh-theme-toggle])
 * - Persisted ROS tile display style ([data-rh-tile-style])
 * - Native top-layer <dialog> confirmation ([data-rh-confirm])
 * - Declarative print trigger ([data-rh-print])
 * - Auto-wrap raw tables inside ROS screens in .rh-table-wrap
 * - Non-blocking toast (window.rhToast)
 */
(() => {
  const THEME_KEY = 'rh.theme.v1';
  const STYLE_KEY = 'rh.ros.tileStyle.v1';

  function currentTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {}
    return 'light';
  }

  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch {}
    document.querySelectorAll('[data-rh-theme-toggle]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(t === 'dark'));
      const label = btn.querySelector('[data-rh-theme-label]');
      if (label) label.textContent = t === 'dark' ? 'Dark' : 'Light';
      else btn.textContent = t === 'dark' ? '☀ Light' : '☾ Dark';
    });
  }

  function applyTileStyle(style) {
    const s = style === 'cards' ? 'cards' : 'icons';
    document.documentElement.setAttribute('data-ros-tiles', s);
    try { localStorage.setItem(STYLE_KEY, s); } catch {}
    document.querySelectorAll('[data-rh-tile-style]').forEach((btn) => {
      const active = btn.getAttribute('data-rh-tile-style') === s;
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  // Toast helper
  let toastEl = null;
  let toastTimer = null;
  function rhToast(message) {
    if (!message) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'rh-toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = String(message);
    toastEl.classList.add('is-open');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.classList.remove('is-open'), 2800);
  }
  window.rhToast = rhToast;

  // Native top-layer <dialog> confirmation (falls back cleanly if unsupported)
  let confirmDialog = null;
  function rhConfirm(message, { title = 'Confirm action', confirmLabel = 'Confirm', danger = false } = {}) {
    if (typeof HTMLDialogElement === 'undefined') {
      return Promise.resolve(window.confirm(message));
    }
    if (!confirmDialog) {
      confirmDialog = document.createElement('dialog');
      confirmDialog.className = 'rh-confirm-dialog';
      confirmDialog.innerHTML =
        '<h3 data-rh-cd-title></h3>' +
        '<p data-rh-cd-msg></p>' +
        '<div class="rh-confirm-actions">' +
          '<button type="button" class="rh-confirm-btn" data-rh-cd-cancel>Cancel</button>' +
          '<button type="button" class="rh-confirm-btn primary" data-rh-cd-ok>Confirm</button>' +
        '</div>';
      document.body.appendChild(confirmDialog);
    }
    confirmDialog.querySelector('[data-rh-cd-title]').textContent = title;
    confirmDialog.querySelector('[data-rh-cd-msg]').textContent = message;
    const okBtn = confirmDialog.querySelector('[data-rh-cd-ok]');
    const cancelBtn = confirmDialog.querySelector('[data-rh-cd-cancel]');
    okBtn.textContent = confirmLabel;
    okBtn.className = 'rh-confirm-btn ' + (danger ? 'danger' : 'primary');

    return new Promise((resolve) => {
      const cleanup = (result) => {
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        confirmDialog.removeEventListener('cancel', onCancel);
        if (confirmDialog.open) confirmDialog.close();
        resolve(result);
      };
      const onOk = () => cleanup(true);
      const onCancel = (e) => { if (e && e.preventDefault) e.preventDefault(); cleanup(false); };
      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      confirmDialog.addEventListener('cancel', onCancel);
      confirmDialog.showModal();
    });
  }
  window.rhConfirm = rhConfirm;

  // Wrap bare tables inside ROS / Classic content cleanly so 390px viewports never blow out
  function wrapBareTables() {
    if (document.body?.getAttribute('data-shell') !== 'ros' && !document.body?.classList.contains('lib')) return;
    document.querySelectorAll('table').forEach((tbl) => {
      if (tbl.closest('.rh-table-wrap, .table-wrap, .table-scroll')) return;
      const wrap = document.createElement('div');
      wrap.className = 'rh-table-wrap';
      tbl.parentNode?.insertBefore(wrap, tbl);
      wrap.appendChild(tbl);
    });
  }

  // Apply persisted theme immediately
  applyTheme(currentTheme());

  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(currentTheme());
    try {
      const savedStyle = localStorage.getItem(STYLE_KEY);
      if (savedStyle === 'icons' || savedStyle === 'cards') applyTileStyle(savedStyle);
      else applyTileStyle('icons');
    } catch { applyTileStyle('icons'); }
    wrapBareTables();
  });

  // Delegated click handlers (strict CSP safe)
  document.addEventListener('click', (e) => {
    const themeBtn = e.target.closest?.('[data-rh-theme-toggle]');
    if (themeBtn) {
      e.preventDefault();
      applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
      return;
    }
    const styleBtn = e.target.closest?.('[data-rh-tile-style]');
    if (styleBtn) {
      e.preventDefault();
      applyTileStyle(styleBtn.getAttribute('data-rh-tile-style'));
      return;
    }
    const printBtn = e.target.closest?.('[data-rh-print]');
    if (printBtn) {
      e.preventDefault();
      window.print();
    }
  });

  // Delegated form confirmation via top-layer <dialog>. The message rides on the form
  // ([data-rh-confirm]) or, for a shared form whose buttons do different destructive things, on
  // the submit button itself — the confirmed resubmit re-clicks that button so its name/value
  // (the action) still posts.
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = e.submitter || null;
    const rawMsg = form.getAttribute('data-rh-confirm') || submitter?.getAttribute?.('data-rh-confirm');
    if (!rawMsg || form.dataset.rhConfirmed === '1' || submitter?.dataset?.rhConfirmed === '1') return;
    e.preventDefault();
    // A form can name the thing being acted on: a {name} token in the message is filled from the
    // field marked [data-rh-confirm-name] in the same form (a select gives its chosen option's label).
    let msg = rawMsg;
    if (msg.includes('{name}')) {
      const field = form.querySelector('[data-rh-confirm-name]');
      let label = '';
      if (field) {
        if (field.tagName === 'SELECT') { const opt = field.options[field.selectedIndex]; label = opt ? opt.textContent.trim() : ''; }
        else label = String(field.value || '').trim();
      }
      msg = msg.replaceAll('{name}', label || 'this item');
    }
    const danger = /delete|remove|reset|revoke/i.test(msg);
    rhConfirm(msg, {
      title: danger ? 'Confirm deletion' : 'Please confirm',
      confirmLabel: danger ? 'Delete' : 'Continue',
      danger,
    }).then((ok) => {
      if (!ok) return;
      if (submitter && submitter.getAttribute('data-rh-confirm') && !form.getAttribute('data-rh-confirm')) {
        submitter.dataset.rhConfirmed = '1';
        submitter.click();
        return;
      }
      form.dataset.rhConfirmed = '1';
      form.submit();
    });
  });
})();

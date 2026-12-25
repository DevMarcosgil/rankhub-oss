/**
 * RankHub ROS — Offline-Safe Local Draft Autosave (Strict CSP)
 * Protects contractors in low-signal rural areas from losing typed notes,
 * manual calls, or customer forms if the browser reloads or drops signal.
 */
(function initRosDraftAutosave() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !window.localStorage) return;

  const PREFIX = 'ros_draft_v1:';

  function storageKey(form) {
    const id = form.getAttribute('data-ros-autosave') || form.getAttribute('id') || 'form';
    const proj = form.getAttribute('data-project-id') || '0';
    return `${PREFIX}${proj}:${id}`;
  }

  function saveForm(form) {
    try {
      const data = {};
      const fields = form.querySelectorAll('input[name], textarea[name], select[name]');
      fields.forEach((el) => {
        if (el.type === 'password' || el.type === 'hidden') return;
        data[el.name] = el.type === 'checkbox' ? el.checked : el.value;
      });
      window.localStorage.setItem(storageKey(form), JSON.stringify({ savedAt: Date.now(), data }));
    } catch (_) {
      // Ignore storage quota / private mode errors gracefully
    }
  }

  function restoreForm(form) {
    try {
      const raw = window.localStorage.getItem(storageKey(form));
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.data) return;
      let restored = false;
      Object.entries(parsed.data).forEach(([name, val]) => {
        const el = form.querySelector(`[name="${CSS.escape(name)}"]`);
        if (!el || el.type === 'password' || el.type === 'hidden') return;
        if (el.type === 'checkbox') {
          el.checked = Boolean(val);
        } else if (!el.value && val) {
          el.value = String(val);
          restored = true;
        }
      });
      if (restored) {
        const banner = form.querySelector('[data-ros-draft-banner]');
        if (banner) {
          banner.hidden = false;
          banner.textContent = 'Unsaved draft restored from this device.';
        }
      }
    } catch (_) {
      // Ignore parse errors
    }
  }

  document.querySelectorAll('form[data-ros-autosave]').forEach((form) => {
    restoreForm(form);
    form.addEventListener('input', () => saveForm(form));
    form.addEventListener('change', () => saveForm(form));
    form.addEventListener('submit', () => {
      try {
        window.localStorage.removeItem(storageKey(form));
      } catch (_) {}
    });
  });
})();

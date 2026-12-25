// public/field-before-after-slider.js
// Strict-CSP interactive Before/After split-screen slider & layout switcher.
// Zero inline handlers; binds automatically to [data-ba-slider] containers.

(function initBeforeAfterSliders() {
  if (typeof document === 'undefined') return;

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function bindSlider(root) {
    if (!root || root.dataset.baBound === '1') return;
    root.dataset.baBound = '1';

    const overlay = root.querySelector('[data-ba-overlay]');
    const handle = root.querySelector('[data-ba-handle]');
    const range = root.querySelector('[data-ba-range]');
    const modeButtons = root.querySelectorAll('[data-ba-mode]');

    function setPercent(pct) {
      const p = clamp(Number(pct) || 50, 0, 100);
      if (overlay) overlay.style.clipPath = `inset(0 ${100 - p}% 0 0)`;
      if (handle) handle.style.left = `${p}%`;
      if (range && String(range.value) !== String(Math.round(p))) {
        range.value = String(Math.round(p));
      }
      root.setAttribute('data-ba-pct', String(Math.round(p)));
    }

    function updateFromClientX(clientX) {
      const rect = root.getBoundingClientRect();
      if (!rect.width) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      setPercent(pct);
    }

    let dragging = false;
    root.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.closest && e.target.closest('[data-ba-mode]')) return;
      dragging = true;
      if (root.setPointerCapture) {
        try { root.setPointerCapture(e.pointerId); } catch {}
      }
      updateFromClientX(e.clientX);
    });
    root.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      updateFromClientX(e.clientX);
    });
    root.addEventListener('pointerup', () => { dragging = false; });
    root.addEventListener('pointercancel', () => { dragging = false; });

    if (range) {
      range.addEventListener('input', () => setPercent(range.value));
    }

    modeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-ba-mode') || 'split';
        root.setAttribute('data-ba-layout', mode);
        modeButtons.forEach((b) => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
      });
    });

    setPercent(root.getAttribute('data-ba-pct') || 50);
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-ba-slider]').forEach(bindSlider);
  });
})();

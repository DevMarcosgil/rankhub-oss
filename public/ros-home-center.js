// App screens carousel for the business-center Home: dots + "Apps · N of M"
// follow the swipe; the page name at the right tracks the snapped screen.
(() => {
  const root = document.querySelector('[data-rhc-screens]');
  if (!root) return;
  const track = root.querySelector('[data-rhc-track]');
  const pages = [...root.querySelectorAll('.rhc-screen-page')];
  const dots = [...root.querySelectorAll('[data-rhc-dot]')];
  const count = root.querySelector('[data-rhc-count]');
  const nameEl = root.querySelector('[data-rhc-name]');
  if (!track || pages.length < 2) return;
  let index = 0;
  function update(i) {
    index = Math.max(0, Math.min(pages.length - 1, i));
    dots.forEach((d, n) => d.classList.toggle('on', n === index));
    if (count) count.textContent = `Apps · ${index + 1} of ${pages.length}`;
    if (nameEl) nameEl.textContent = pages[index].getAttribute('aria-label') || '';
  }
  let frame = 0;
  // Each page is exactly one track wide (flex 0 0 100%, no track gap or
  // padding), so the stride is the page width itself and every snap point —
  // including the last page's — is exactly reachable.
  const stride = () => pages[0].offsetWidth;
  track.addEventListener('scroll', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const i = Math.round(track.scrollLeft / stride());
      if (i !== index) update(i);
    });
  }, { passive: true });
  dots.forEach((dot) => dot.addEventListener('click', () => {
    const i = Number(dot.dataset.rhcDot);
    update(i);
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    track.scrollTo({ left: i * stride(), behavior });
  }));
})();

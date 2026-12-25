// App Shelf pages: dots + arrows mirror the native swipe (scroll-snap track).
// The page name above the shelf follows whichever screen is snapped into view.
(() => {
  const root = document.querySelector('[data-ros-shelf]');
  if (!root) return;
  const track = root.querySelector('[data-shelf-track]');
  const pages = [...root.querySelectorAll('.ros-shelf-page')];
  const dots = [...root.querySelectorAll('[data-shelf-dot]')];
  const nameEl = root.querySelector('[data-shelf-page-name]');
  if (!track || pages.length < 2) return;
  let index = 0;
  function update(i) {
    index = Math.max(0, Math.min(pages.length - 1, i));
    for (const [n, dot] of dots.entries()) dot.setAttribute('aria-current', String(n === index));
    if (nameEl) nameEl.textContent = pages[index].getAttribute('aria-label').replace(/^Shelf page /, '');
  }
  function go(i) {
    update(i);
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    track.scrollTo({ left: index * track.clientWidth, behavior });
  }
  let frame = 0;
  track.addEventListener('scroll', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const i = Math.round(track.scrollLeft / track.clientWidth);
      if (i !== index) update(i);
    });
  }, { passive: true });
  for (const dot of dots) dot.addEventListener('click', () => go(Number(dot.dataset.shelfDot)));
  root.querySelector('[data-shelf-prev]')?.addEventListener('click', () => go(index - 1));
  root.querySelector('[data-shelf-next]')?.addEventListener('click', () => go(index + 1));
})();

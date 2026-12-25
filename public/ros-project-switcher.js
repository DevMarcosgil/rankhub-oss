/**
 * CSP-safe business/project switcher for views/layout-library.ejs.
 * Replaces inline onchange="if(this.value)window.location.href=..." which violates strict CSP.
 */
(function initRosProjectSwitcher() {
  if (typeof document === 'undefined') return;
  document.addEventListener('change', function onProjectChange(ev) {
    var el = ev.target;
    if (!el || !el.matches || !el.matches('select[data-ros-project-switcher]')) return;
    var val = String(el.value || '').trim();
    if (!/^\d+$/.test(val)) return;
    var url = new URL(window.location.href);
    url.searchParams.set('project', val);
    window.location.assign(url.pathname + url.search);
  });
})();

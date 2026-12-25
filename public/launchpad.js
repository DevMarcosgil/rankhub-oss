// Launchpad: the product tour overlay (GHL-004) and the floating guide video window (GHL-003). No dependencies.
// Tour steps arrive as JSON on the button (data-lp-tour), written by the server; video addresses arrive already worked out
// by the server (data-kind / data-src), so this file never builds a player from free text.
(function () {
  'use strict';
  var store = {
    get: function (k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* private window: the tour just offers itself again */ } }
  };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; }

  // ---- tour ----
  var tour = null;
  function endTour(done) {
    if (!tour) return;
    if (done) store.set('rh_tour_' + tour.id, '1');
    ['mask', 'box', 'tip'].forEach(function (k) { if (tour[k] && tour[k].parentNode) tour[k].parentNode.removeChild(tour[k]); });
    document.removeEventListener('keydown', tour.onKey, true);
    window.removeEventListener('resize', tour.place);
    window.removeEventListener('scroll', tour.place, true);
    if (tour.from) tour.from.focus();
    tour = null;
  }
  function startTour(button) {
    var steps;
    try { steps = JSON.parse(button.getAttribute('data-lp-tour') || '[]'); } catch (e) { steps = []; }
    steps = steps.filter(function (s) { return s && document.querySelector(s.sel); });
    if (!steps.length) return;
    endTour(false);
    tour = { id: button.getAttribute('data-tour-id') || 'tour', steps: steps, i: 0, from: button };
    tour.mask = el('div', 'lp-tour-mask'); tour.box = el('div', 'lp-tour-box'); tour.tip = el('div', 'lp-tour-tip');
    tour.tip.setAttribute('role', 'dialog'); tour.tip.setAttribute('aria-live', 'polite');
    var s = tour.mask.style; s.position = 'fixed'; s.inset = '0'; s.zIndex = '9998'; s.background = 'transparent';
    var b = tour.box.style; b.position = 'fixed'; b.zIndex = '9999'; b.borderRadius = '8px'; b.boxShadow = '0 0 0 9999px rgba(20,22,26,.55)'; b.pointerEvents = 'none'; b.transition = 'all .15s';
    var t = tour.tip.style; t.position = 'fixed'; t.zIndex = '10000'; t.maxWidth = '320px'; t.background = 'var(--surface,#fff)'; t.color = 'var(--ink,#17191e)'; t.border = '1px solid var(--line-2,#cdd1d7)'; t.borderRadius = '8px'; t.padding = '14px'; t.boxShadow = '0 8px 30px rgba(0,0,0,.25)';
    document.body.appendChild(tour.mask); document.body.appendChild(tour.box); document.body.appendChild(tour.tip);
    tour.place = function () { show(); };
    tour.onKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); endTour(false); } };
    document.addEventListener('keydown', tour.onKey, true);
    window.addEventListener('resize', tour.place);
    window.addEventListener('scroll', tour.place, true);
    tour.mask.addEventListener('click', function () { endTour(false); });
    show();
  }
  function show() {
    if (!tour) return;
    var step = tour.steps[tour.i]; var target = document.querySelector(step.sel);
    if (!target) { next(); return; }
    var first = !tour.shown || tour.shown !== tour.i;
    if (first) { target.scrollIntoView({ block: 'center', behavior: 'auto' }); tour.shown = tour.i; tour.waitDone = !step.wait; }
    var r = target.getBoundingClientRect(); var pad = 6;
    var b = tour.box.style; b.left = (r.left - pad) + 'px'; b.top = (r.top - pad) + 'px'; b.width = (r.width + pad * 2) + 'px'; b.height = (r.height + pad * 2) + 'px';
    if (first) {
      tour.tip.textContent = '';
      tour.tip.appendChild(el('p', '', 'Step ' + (tour.i + 1) + ' of ' + tour.steps.length)).style.cssText = 'margin:0 0 4px;font-size:12px;color:var(--muted,#737985)';
      var h = el('strong', '', step.title); h.style.display = 'block'; tour.tip.appendChild(h);
      var p = el('p', '', step.body); p.style.margin = '6px 0 12px'; tour.tip.appendChild(p);
      var row = el('div'); row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
      var skip = el('button', 'btn-ghost', 'Skip'); skip.type = 'button'; skip.onclick = function () { endTour(false); };
      var back = el('button', 'btn-ghost', 'Back'); back.type = 'button'; back.disabled = tour.i === 0; back.onclick = function () { tour.i = Math.max(0, tour.i - 1); show(); };
      var nextB = el('button', 'btn', tour.i === tour.steps.length - 1 ? 'Done' : 'Next'); nextB.type = 'button'; nextB.onclick = next;
      tour.nextB = nextB;
      row.appendChild(skip); row.appendChild(back); row.appendChild(nextB); tour.tip.appendChild(row);
      if (step.wait === 'toggle') {
        // The step is checked: Next stays off until the person really opens the step.
        nextB.disabled = true; nextB.title = 'Open the step to continue';
        var host = target.closest('details') || target;
        var onToggle = function () { tour.waitDone = true; nextB.disabled = false; nextB.title = ''; host.removeEventListener('toggle', onToggle); };
        host.addEventListener('toggle', onToggle);
      }
      nextB.focus();
    }
    var tr = tour.tip.getBoundingClientRect();
    var top = r.bottom + 12; if (top + tr.height > window.innerHeight - 8) top = Math.max(8, r.top - tr.height - 12);
    var left = Math.min(Math.max(8, r.left), window.innerWidth - tr.width - 8);
    tour.tip.style.top = top + 'px'; tour.tip.style.left = left + 'px';
  }
  function next() {
    if (!tour) return;
    if (!tour.waitDone) return;
    if (tour.i >= tour.steps.length - 1) { endTour(true); return; }
    tour.i++; show();
  }

  // ---- guide video window ----
  var player = null;
  function closePlayer() { if (player && player.parentNode) player.parentNode.removeChild(player); player = null; }
  function openPlayer(kind, src, title) {
    closePlayer();
    var box = el('div', 'lp-video'); var st = box.style;
    st.position = 'fixed'; st.right = '16px'; st.bottom = '16px'; st.width = 'min(360px, calc(100vw - 32px))'; st.zIndex = '9990'; st.background = '#000'; st.borderRadius = '8px'; st.boxShadow = '0 8px 30px rgba(0,0,0,.35)'; st.overflow = 'hidden';
    var bar = el('div'); bar.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;background:#1c1f25;color:#fff;cursor:move;font-size:13px;touch-action:none';
    var ttl = el('span', '', title); ttl.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    bar.appendChild(ttl);
    var media;
    if (kind === 'file') {
      media = document.createElement('video'); media.src = src; media.controls = true; media.autoplay = true; media.playsInline = true; media.style.cssText = 'display:block;width:100%';
      if (document.pictureInPictureEnabled) {
        var pip = el('button', 'btn-ghost', 'Pop out'); pip.type = 'button'; pip.style.cssText = 'padding:2px 8px;color:#fff';
        pip.onclick = function () { media.requestPictureInPicture().then(function () { closePlayerKeep(); }).catch(function () {}); };
        bar.appendChild(pip);
      }
    } else {
      media = document.createElement('iframe'); media.src = src; media.title = title; media.allow = 'fullscreen; picture-in-picture; autoplay'; media.setAttribute('allowfullscreen', '');
      media.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin'); media.style.cssText = 'display:block;width:100%;aspect-ratio:16/9;border:0';
    }
    var x = el('button', 'btn-ghost', 'Close'); x.type = 'button'; x.style.cssText = 'padding:2px 8px;color:#fff'; x.onclick = closePlayer; bar.appendChild(x);
    box.appendChild(bar); box.appendChild(media); document.body.appendChild(box); player = box;
    // Drag by the title bar.
    var sx, sy, ox, oy, drag = false;
    bar.addEventListener('pointerdown', function (e) { if (e.target.tagName === 'BUTTON') return; drag = true; var r = box.getBoundingClientRect(); sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top; bar.setPointerCapture(e.pointerId); });
    bar.addEventListener('pointermove', function (e) { if (!drag) return; st.left = Math.max(0, Math.min(window.innerWidth - 80, ox + e.clientX - sx)) + 'px'; st.top = Math.max(0, Math.min(window.innerHeight - 40, oy + e.clientY - sy)) + 'px'; st.right = 'auto'; st.bottom = 'auto'; });
    bar.addEventListener('pointerup', function () { drag = false; });
  }
  function closePlayerKeep() { if (player) player.style.display = 'none'; }

  document.addEventListener('click', function (e) {
    var t = e.target.closest && e.target.closest('[data-lp-tour]');
    if (t) { startTour(t); return; }
    var w = e.target.closest && e.target.closest('.lp-watch');
    if (w) openPlayer(w.getAttribute('data-kind'), w.getAttribute('data-src'), w.getAttribute('data-title') || 'Guide video');
  });
  // First visit: offer the tour once by pulsing nothing and writing nothing; the button is always on the page.
  var btn = document.querySelector('[data-lp-tour]');
  if (btn && !store.get('rh_tour_' + (btn.getAttribute('data-tour-id') || 'tour'))) btn.textContent = 'Take a short tour (new)';
})();

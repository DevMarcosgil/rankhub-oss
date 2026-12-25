/* CompanyCam completion part 2 (2026-11-29): synchronized side-by-side player for a dual-video pair
   (the front and rear clips of one recording, linked by pair_id in src/field/photos.js).
   One control bar drives both clips: play/pause together, one seek bar, and a drift check that
   nudges whichever clip lags by more than 0.35s back to the leader. Sound comes from the rear clip
   only — the iOS recorder puts the microphone on the rear output, so the front clip is muted here
   rather than doubling the audio. Mounted by views/tools/field-photo.ejs on [data-dual-player]
   with data-front / data-rear = the two clips' original URLs. */
(function () {
  'use strict';
  function mount(el) {
    var front = el.getAttribute('data-front'), rear = el.getAttribute('data-rear');
    if (!front || !rear) return;
    el.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:6px';
    function pane(label, src, muted) {
      var d = document.createElement('div');
      var v = document.createElement('video');
      v.src = src; v.preload = 'metadata'; v.playsInline = true; v.muted = muted;
      v.style.cssText = 'width:100%;background:#000;display:block';
      var tag = document.createElement('p');
      tag.className = 'muted small'; tag.textContent = label; tag.style.margin = '2px 0 0';
      d.appendChild(v); d.appendChild(tag);
      return { box: d, video: v };
    }
    var F = pane('Front camera', front, true);
    var R = pane('Rear camera', rear, false);
    wrap.appendChild(F.box); wrap.appendChild(R.box);
    el.appendChild(wrap);
    var bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;align-items:center;margin-top:6px';
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-ghost'; btn.textContent = 'Play both';
    var seek = document.createElement('input');
    seek.type = 'range'; seek.min = '0'; seek.max = '1000'; seek.value = '0'; seek.style.flex = '1';
    var time = document.createElement('span');
    time.className = 'muted small'; time.textContent = '0:00 / 0:00';
    bar.appendChild(btn); bar.appendChild(seek); bar.appendChild(time);
    el.appendChild(bar);
    var a = F.video, b = R.video;
    function dur() { return Math.max(a.duration || 0, b.duration || 0); }
    function fmt(s) { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
    function sync(changed) {
      var t = changed.currentTime;
      [a, b].forEach(function (v) { if (v !== changed && Math.abs(v.currentTime - t) > 0.35) { try { v.currentTime = t; } catch (e) { /* not seekable yet */ } } });
    }
    btn.addEventListener('click', function () {
      if (a.paused && b.paused) { a.play(); b.play(); btn.textContent = 'Pause'; }
      else { a.pause(); b.pause(); btn.textContent = 'Play both'; }
    });
    [a, b].forEach(function (v) {
      v.addEventListener('timeupdate', function () {
        sync(v);
        var d = dur();
        if (d > 0) seek.value = String(Math.round(1000 * Math.max(a.currentTime, b.currentTime) / d));
        time.textContent = fmt(Math.max(a.currentTime, b.currentTime)) + ' / ' + fmt(d);
      });
      v.addEventListener('ended', function () { btn.textContent = 'Play both'; });
      v.addEventListener('loadedmetadata', function () { time.textContent = '0:00 / ' + fmt(dur()); });
    });
    seek.addEventListener('input', function () {
      var d = dur(); if (!d) return;
      var t = d * Number(seek.value) / 1000;
      [a, b].forEach(function (v) { try { v.currentTime = t; } catch (e) { /* not seekable yet */ } });
    });
  }
  document.querySelectorAll('[data-dual-player]').forEach(mount);
})();

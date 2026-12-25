// Microphone and speaker choice for the web dialer (GHL parity W2.4, D-A1-108). Lists the browser's audio devices, remembers the pick in this
// browser only (device ids are per browser, so nothing is saved on the server), lets the person check the microphone level and hear a test tone
// through the chosen speaker. Everything stays on the page; no audio is recorded or uploaded.
(function () {
  var root = document.querySelector('[data-audio-devices]');
  if (!root) return;
  var mic = root.querySelector('[data-mic]'); var spk = root.querySelector('[data-speaker]'); var msg = root.querySelector('[data-msg]');
  var meter = root.querySelector('[data-level]');
  var KEY = { mic: 'rh.dialer.mic', speaker: 'rh.dialer.speaker' };
  var stream = null; var raf = 0; var ctx = null;
  function note(t) { if (msg) msg.textContent = t; }
  function load(k) { try { return window.localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function save(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* private window: the pick lasts until the page closes */ } }
  var md = navigator.mediaDevices;
  if (!md || !md.enumerateDevices) { note('This browser cannot list audio devices.'); root.setAttribute('data-ready', 'unsupported'); return; }

  function fill(select, list, saved, label) {
    select.textContent = '';
    var def = document.createElement('option'); def.value = ''; def.textContent = 'System default'; select.appendChild(def);
    list.forEach(function (d, i) {
      var o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || (label + ' ' + (i + 1)); select.appendChild(o);
    });
    select.value = list.some(function (d) { return d.deviceId === saved; }) ? saved : '';
  }
  function refresh() {
    return md.enumerateDevices().then(function (all) {
      var ins = all.filter(function (d) { return d.kind === 'audioinput'; });
      var outs = all.filter(function (d) { return d.kind === 'audiooutput'; });
      fill(mic, ins, load(KEY.mic), 'Microphone'); fill(spk, outs, load(KEY.speaker), 'Speaker');
      var unnamed = all.length && all.every(function (d) { return !d.label; });
      note(unnamed ? 'Press "Allow microphone access" so the browser shows device names.' : (ins.length ? '' : 'No microphone found.'));
      if (!('setSinkId' in HTMLMediaElement.prototype)) { spk.disabled = true; note('Choosing a speaker is not supported in this browser; the system default is used.'); }
      root.setAttribute('data-ready', 'yes');
    }).catch(function () { note('Could not read the audio devices.'); });
  }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; if (ctx) { try { ctx.close(); } catch (e) { /* closed */ } ctx = null; } if (meter) meter.value = 0; }
  function allow() {
    return md.getUserMedia({ audio: true }).then(function (s) { s.getTracks().forEach(function (t) { t.stop(); }); return refresh(); })
      .catch(function () { note('The browser did not allow microphone access. Allow it in the address bar, then try again.'); });
  }
  function testMic() {
    stop();
    md.getUserMedia({ audio: mic.value ? { deviceId: { exact: mic.value } } : true }).then(function (s) {
      stream = s; var AC = window.AudioContext || window.webkitAudioContext; ctx = new AC();
      var an = ctx.createAnalyser(); an.fftSize = 512; ctx.createMediaStreamSource(s).connect(an);
      var buf = new Uint8Array(an.fftSize);
      (function tick() { an.getByteTimeDomainData(buf); var peak = 0; for (var i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128)); if (meter) meter.value = Math.min(1, peak / 64); raf = requestAnimationFrame(tick); })();
      note('Speak: the bar moves with your voice. Press "Stop" when done.');
      refresh();
    }).catch(function () { note('Could not open that microphone.'); });
  }
  function testSpeaker() {
    var AC = window.AudioContext || window.webkitAudioContext; if (!AC) { note('This browser cannot play a test tone.'); return; }
    var c = new AC(); var dest = c.createMediaStreamDestination(); var osc = c.createOscillator(); var gain = c.createGain();
    gain.gain.value = 0.15; osc.frequency.value = 440; osc.connect(gain); gain.gain.value = 0.15; gain.connect(dest);
    var el = new Audio(); el.srcObject = dest.stream;
    var go = function () { osc.start(); el.play().catch(function () { note('The browser blocked playback. Press the button again.'); }); setTimeout(function () { osc.stop(); el.pause(); c.close(); }, 900); };
    if (spk.value && el.setSinkId) el.setSinkId(spk.value).then(go).catch(function () { note('Could not use that speaker.'); }); else go();
    note('Playing a short tone.');
  }
  mic.addEventListener('change', function () { save(KEY.mic, mic.value); });
  spk.addEventListener('change', function () { save(KEY.speaker, spk.value); });
  root.querySelector('[data-allow]').addEventListener('click', allow);
  root.querySelector('[data-test-mic]').addEventListener('click', testMic);
  root.querySelector('[data-stop-mic]').addEventListener('click', function () { stop(); note(''); });
  root.querySelector('[data-test-speaker]').addEventListener('click', testSpeaker);
  if (md.addEventListener) md.addEventListener('devicechange', refresh);
  window.addEventListener('pagehide', stop);
  window.rankhubAudioDevices = { get: function () { return { microphone: load(KEY.mic), speaker: load(KEY.speaker) }; } };
  refresh();
})();

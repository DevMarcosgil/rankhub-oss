// W1.6 D-A1-133: the Feedback button. Captures a frame of the tab the person picks (getDisplayMedia) or reads an attached image,
// shrinks it to fit the 2 MB limit, and posts it with the message to /feedback (our own database).
(function () {
  var dlg = document.querySelector('[data-w16-feedback]');
  if (!dlg) return;
  var form = dlg.querySelector('[data-w16-feedback-form]');
  var msg = dlg.querySelector('[data-w16-feedback-msg]');
  var preview = dlg.querySelector('[data-w16-feedback-preview]');
  var shot = '';
  function say(t, bad) { msg.textContent = t; msg.className = 'w16-fb-msg' + (bad ? ' bad' : ''); }
  function show(dataUrl) { shot = dataUrl; preview.src = dataUrl; preview.hidden = !dataUrl; }
  function shrink(canvas) {
    var out = canvas.toDataURL('image/jpeg', 0.8);
    var scale = 1;
    while (out.length * 0.75 > 1.8 * 1024 * 1024 && scale > 0.2) {
      scale *= 0.7;
      var c = document.createElement('canvas'); c.width = Math.round(canvas.width * scale); c.height = Math.round(canvas.height * scale);
      c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height); out = c.toDataURL('image/jpeg', 0.7);
    }
    return out;
  }
  document.querySelector('[data-w16-feedback-open]').addEventListener('click', function () { say(''); if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); });
  dlg.querySelector('[data-w16-feedback-close]').addEventListener('click', function () { dlg.close ? dlg.close() : dlg.removeAttribute('open'); });
  dlg.querySelector('[data-w16-feedback-capture]').addEventListener('click', async function () {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) { say('This browser cannot capture the screen. Attach an image instead.', true); return; }
    try {
      dlg.close && dlg.close();
      var stream = await navigator.mediaDevices.getDisplayMedia({ video: true, preferCurrentTab: true });
      var video = document.createElement('video'); video.srcObject = stream; video.muted = true;
      await video.play(); await new Promise(function (r) { setTimeout(r, 300); });
      var canvas = document.createElement('canvas'); canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0);
      stream.getTracks().forEach(function (t) { t.stop(); });
      show(shrink(canvas));
    } catch (e) { say('The screen was not captured. You can attach an image instead.', true); }
    dlg.showModal ? dlg.showModal() : dlg.setAttribute('open', '');
  });
  dlg.querySelector('[data-w16-feedback-file]').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0]; if (!f) return;
    if (!/^image\/(png|jpeg)$/.test(f.type)) { say('Attach a PNG or JPEG image.', true); return; }
    var r = new FileReader();
    r.onload = function () { var img = new Image(); img.onload = function () { var c = document.createElement('canvas'); c.width = img.width; c.height = img.height; c.getContext('2d').drawImage(img, 0, 0); show(shrink(c)); }; img.src = r.result; };
    r.readAsDataURL(f);
  });
  form.addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var btn = dlg.querySelector('[data-w16-feedback-send]'); btn.disabled = true; say('Sending...');
    try {
      var token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
      var res = await fetch('/feedback', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'x-csrf-token': token },
        body: JSON.stringify({ kind: form.kind.value, message: form.message.value, page_url: location.pathname + location.search, screenshot: shot }) });
      var body = await res.json().catch(function () { return {}; });
      if (!res.ok) { say(body.error || 'Could not send. Try again.', true); btn.disabled = false; return; }
      say('Thank you. Your report was saved.'); form.message.value = ''; show('');
      setTimeout(function () { dlg.close ? dlg.close() : dlg.removeAttribute('open'); say(''); btn.disabled = false; }, 1200);
    } catch (e) { say('Could not send. Check your connection and try again.', true); btn.disabled = false; }
  });
})();

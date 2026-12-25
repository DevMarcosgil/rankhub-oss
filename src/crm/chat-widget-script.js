// The JavaScript a site owner's page loads for the website chat widget (GHL parity lane 2, extended in wave 2 lane 11). Plain browser
// JS, no framework, no third-party host. All visitor and staff text is added with textContent, never as HTML. The visitor
// token lives in localStorage on the site (falling back to memory) and travels only in POST bodies.
//
// cfg: { token, greeting, color, mode, position, label, booking_url, phone, note, inline } with values already validated server
// side. mode: chat (live chat), email_sms (a short contact form that asks how to reply), all_in_one (tabs: chat, contact form,
// book a time, call). inline: draw the panel inside <div data-rh-chat-inline> instead of a floating button. Voice AI is not
// offered: it needs a voice provider key, so no voice control is ever drawn.
// JSON is written with "<" escaped so a value can never close a script tag.
import { officeOpen, GA4_EVENTS } from './chat-rules-w21.js'; // W2.1
import { pageMatches, routeFor } from './email-rules-w22.js'; // W2.2 D-A2-081: which widget shows on which page
export function widgetScript(cfg) {
  const safe = JSON.stringify({ token: cfg.token, greeting: cfg.greeting, color: cfg.color, mode: cfg.mode || 'chat', position: cfg.position === 'left' ? 'left' : 'right', label: cfg.label || '', booking_url: cfg.booking_url || '', phone: cfg.phone || '', note: cfg.note || '', inline: !!cfg.inline, office: cfg.office || null, offline_message: cfg.offline_message || '', intro: cfg.intro || '', thanks: cfg.thanks || '', sms_phone: cfg.sms_phone || '', facebook_url: cfg.facebook_url || '', instagram_url: cfg.instagram_url || '', whatsapp_phone: cfg.whatsapp_phone || '', fields: Array.isArray(cfg.fields) ? cfg.fields.slice(0, 5).map((f) => ({ key: String(f.key), label: String(f.label).slice(0, 80) })) : [], sound: !!cfg.sound, ga4: !!cfg.ga4, ga: GA4_EVENTS, pages: Array.isArray(cfg.pages) ? cfg.pages.slice(0, 20).map(String) : [], routes: Array.isArray(cfg.routes) ? cfg.routes.slice(0, 20).map((r) => ({ token: String(r.token), pages: Array.isArray(r.pages) ? r.pages.slice(0, 20).map(String) : [] })) : [], files: !!cfg.files, voice: !!cfg.voice })
    .replace(/</g, '\\u003c').split(String.fromCharCode(0x2028)).join('\\u2028').split(String.fromCharCode(0x2029)).join('\\u2029');
  return `(function () {
  'use strict';
  var CFG = ${safe};
  if (window['__rhchat_' + CFG.token]) return;
  window['__rhchat_' + CFG.token] = true;
  var script = document.currentScript || document.querySelector('script[src*="/wc/' + CFG.token + '/widget.js"]');
  var officeOpen = ${officeOpen.toString()};
  try { var lab = script && script.getAttribute('data-label'); if (lab) CFG.label = String(lab).slice(0, 30); } catch (e) {}
  // D-A4-142 (Batch P): a page that knows the visitor (the member portal does) can pass data-name / data-email on the
  // script tag; the name and email boxes open already filled, so the first message carries them and the thread
  // matches the contact by email.
  try { var vn = script && script.getAttribute('data-name'); if (vn) CFG.visitor_name = String(vn).slice(0, 80); var ve = script && script.getAttribute('data-email'); if (ve) CFG.visitor_email = String(ve).slice(0, 254); } catch (e) {}
  var base = '';
  try { base = new URL(script.src).origin; } catch (e) { return; }
  var mount = CFG.inline ? document.querySelector('[data-rh-chat-inline]') : null;
  var inline = !!mount;
  // W2.2 D-A2-081: with page rules, the widget whose rule matches this page shows; the others step aside. An inline widget is placed by hand and always shows.
  var pageMatches = ${pageMatches.toString()};
  var routeFor = ${routeFor.toString()};
  if (!inline && CFG.routes.length) {
    var go = routeFor({ token: CFG.token, pages: CFG.pages }, CFG.routes, location.href);
    if (!go.show) {
      if (go.load && !window['__rhchat_' + go.load]) { var sc = document.createElement('script'); sc.async = true; sc.src = base + '/wc/' + go.load + '/widget.js'; document.head.appendChild(sc); }
      return;
    }
  }
  var KEY = 'rhchat_' + CFG.token;
  var mem = {};
  function load(k) { try { return window.localStorage.getItem(k); } catch (e) { return mem[k] || null; } }
  function save(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { mem[k] = v; } }
  var visitor = load(KEY) || '';
  var lastId = 0, seen = {}, timer = null, open = inline;
  var side = CFG.position === 'left' ? 'left' : 'right';

  var css = document.createElement('style');
  css.textContent = '.rhchat-b{position:fixed;' + side + ':20px;bottom:20px;z-index:2147483000;min-width:56px;height:56px;border-radius:28px;border:0;color:#fff;font:600 24px/1 system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.3);padding:0 16px}' +
    '.rhchat-b.lab{font-size:15px}' +
    '.rhchat-p{position:fixed;' + side + ':20px;bottom:88px;z-index:2147483000;width:340px;max-width:calc(100vw - 24px);height:440px;max-height:calc(100vh - 110px);display:none;flex-direction:column;background:#fff;color:#1b1f24;border:1px solid #d0d7de;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.25);font:14px/1.4 system-ui,sans-serif;overflow:hidden}' +
    '.rhchat-p.on{display:flex}.rhchat-p.in{position:static;width:100%;max-width:none;height:100%;min-height:360px;box-shadow:none;display:flex}.rhchat-h{padding:12px 14px;color:#fff;font-weight:600}' +
    '.rhchat-t2{display:flex;border-bottom:1px solid #d0d7de;background:#fff}.rhchat-t2 button,.rhchat-t2 a{flex:1;border:0;background:none;padding:8px 4px;font:inherit;cursor:pointer;color:inherit;text-align:center;text-decoration:none}.rhchat-t2 .cur{font-weight:700;border-bottom:3px solid currentColor}' +
    '.rhchat-pane{flex:1;display:none;flex-direction:column;min-height:0}.rhchat-pane.cur{display:flex}' +
    '.rhchat-l{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:6px;background:#f6f8fa}' +
    '.rhchat-m{max-width:80%;padding:7px 10px;border-radius:10px;white-space:pre-wrap;word-wrap:break-word}' +
    '.rhchat-v{align-self:flex-end;color:#fff}.rhchat-t{align-self:flex-start;background:#fff;border:1px solid #d0d7de}' +
    '.rhchat-e{padding:6px 10px;color:#b42318;font-size:12px}.rhchat-ok{padding:12px;color:#05603a}' +
    '.rhchat-i{display:flex;gap:6px;padding:8px;border-top:1px solid #d0d7de;background:#fff}' +
    '.rhchat-i textarea{flex:1;resize:none;height:40px;border:1px solid #d0d7de;border-radius:8px;padding:6px 8px;font:inherit;color:inherit}' +
    '.rhchat-i button,.rhchat-f button{border:0;border-radius:8px;color:#fff;padding:8px 14px;font:inherit;cursor:pointer}' +
    '.rhchat-c{display:flex;gap:6px;padding:8px 8px 0;background:#fff}.rhchat-c input{flex:1;min-width:0;border:1px solid #d0d7de;border-radius:8px;padding:6px 8px;font:inherit}' +
    '.rhchat-f{display:flex;flex-direction:column;gap:8px;padding:10px;overflow-y:auto;background:#fff}.rhchat-f input,.rhchat-f textarea{border:1px solid #d0d7de;border-radius:8px;padding:6px 8px;font:inherit;color:inherit}.rhchat-f label{display:flex;gap:6px;align-items:center}' +
    '.rhchat-hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}.rhchat-i .rhchat-ab{background:none;border:1px solid #d0d7de;border-radius:8px;padding:6px 8px;font-size:16px;cursor:pointer;color:inherit}.rhchat-i .rhchat-ab.rec{background:#b42318;color:#fff}' +
    '.rhchat-s{align-self:center;max-width:90%;padding:4px 8px;font-size:12px;color:#57606a;text-align:center}.rhchat-off{padding:6px 10px;font-size:12px;background:#fff8c5;color:#4d2d00}.rhchat-cf{display:flex;flex-direction:column;gap:6px;padding:6px 8px 0;background:#fff}.rhchat-cf input{border:1px solid #d0d7de;border-radius:8px;padding:6px 8px;font:inherit}';
  document.head.appendChild(css);

  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  var mode = CFG.mode === 'email_sms' || CFG.mode === 'all_in_one' ? CFG.mode : 'chat';
  var btn = null;
  if (!inline) {
    btn = el('button', 'rhchat-b' + (CFG.label ? ' lab' : ''), CFG.label || '\\u{1F4AC}'); btn.type = 'button'; btn.setAttribute('aria-label', CFG.label || 'Open chat'); btn.style.background = CFG.color;
  }
  var panel = el('div', 'rhchat-p' + (inline ? ' in' : '')); panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'Chat');
  var head = el('div', 'rhchat-h', CFG.greeting); head.style.background = CFG.color;
  panel.appendChild(head);
  var panes = {};

  // ---- chat pane ----
  var list = el('div', 'rhchat-l'); list.setAttribute('aria-live', 'polite');
  var err = el('div', 'rhchat-e'); err.style.display = 'none';
  var who = el('div', 'rhchat-c'); var nm = el('input'); nm.placeholder = 'Name (optional)'; nm.maxLength = 80; nm.setAttribute('autocomplete', 'name');
  var em = el('input'); em.placeholder = 'Email (optional)'; em.maxLength = 254; em.type = 'email'; em.setAttribute('autocomplete', 'email'); who.appendChild(nm); who.appendChild(em);
  if (CFG.visitor_name) nm.value = CFG.visitor_name; if (CFG.visitor_email) em.value = CFG.visitor_email;
  var hp = el('input', 'rhchat-hp'); hp.tabIndex = -1; hp.setAttribute('autocomplete', 'off'); hp.setAttribute('aria-hidden', 'true');
  var row = el('div', 'rhchat-i'); var ta = el('textarea'); ta.placeholder = 'Type a message'; ta.maxLength = 2000; ta.setAttribute('aria-label', 'Message');
  var send = el('button', null, 'Send'); send.type = 'button'; send.style.background = CFG.color; row.appendChild(ta); row.appendChild(send);
  // W2.2 D-A2-078: attach a picture or document, or record a voice note (the microphone is asked for only after the visitor presses it).
  var fileIn = null, mic = null, clip = null;
  if (CFG.files && mode !== 'email_sms') {
    fileIn = el('input'); fileIn.type = 'file'; fileIn.accept = 'image/png,image/jpeg,image/gif,image/webp,application/pdf,.doc,.docx,.xlsx'; fileIn.style.display = 'none'; fileIn.setAttribute('aria-label', 'Attach a file');
    clip = el('button', 'rhchat-ab', '\\u{1F4CE}'); clip.type = 'button'; clip.setAttribute('aria-label', 'Attach a file'); clip.title = 'Attach a picture or document';
    row.appendChild(clip); row.appendChild(fileIn);
    if (CFG.voice && window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      mic = el('button', 'rhchat-ab', '\\u{1F3A4}'); mic.type = 'button'; mic.setAttribute('aria-label', 'Record a voice note'); mic.title = 'Record a voice note'; row.appendChild(mic);
    }
  }
  var cfIn = {};
  var cfBox = el('div', 'rhchat-cf');
  CFG.fields.forEach(function (f) { var i = el('input'); i.placeholder = f.label; i.maxLength = 200; cfIn[f.key] = i; cfBox.appendChild(i); });
  function answers() { var o = {}; Object.keys(cfIn).forEach(function (k) { if (cfIn[k].value.trim()) o[k] = cfIn[k].value.trim(); }); return o; }
  var offBar = el('div', 'rhchat-off'); offBar.style.display = 'none';
  if (CFG.intro) list.appendChild(el('div', 'rhchat-s', CFG.intro));
  if (mode !== 'email_sms') {
    var chatPane = el('div', 'rhchat-pane'); chatPane.appendChild(offBar); chatPane.appendChild(list); chatPane.appendChild(err); if (!visitor) { chatPane.appendChild(who); if (CFG.fields.length) chatPane.appendChild(cfBox); } chatPane.appendChild(hp); chatPane.appendChild(row);
    panes.chat = chatPane;
  }

  // ---- contact form pane: how should we reply ----
  if (mode === 'email_sms' || mode === 'all_in_one') {
    var form = el('div', 'rhchat-f rhchat-pane');
    var fn = el('input'); fn.placeholder = 'Your name'; fn.maxLength = 80; fn.setAttribute('autocomplete', 'name');
    var fe = el('input'); fe.placeholder = 'Email'; fe.type = 'email'; fe.maxLength = 254; fe.setAttribute('autocomplete', 'email');
    if (CFG.visitor_name) fn.value = CFG.visitor_name; if (CFG.visitor_email) fe.value = CFG.visitor_email;
    var fp = el('input'); fp.placeholder = 'Phone'; fp.type = 'tel'; fp.maxLength = 24; fp.setAttribute('autocomplete', 'tel');
    var how = el('div'); how.appendChild(el('div', null, 'Reply to me by:'));
    var r1 = el('label'); var i1 = el('input'); i1.type = 'radio'; i1.name = 'rhhow' + CFG.token; i1.checked = true; r1.appendChild(i1); r1.appendChild(document.createTextNode('Email'));
    var r2 = el('label'); var i2 = el('input'); i2.type = 'radio'; i2.name = 'rhhow' + CFG.token; r2.appendChild(i2); r2.appendChild(document.createTextNode('Text message'));
    how.appendChild(r1); how.appendChild(r2);
    var fm = el('textarea'); fm.placeholder = 'How can we help?'; fm.rows = 4; fm.maxLength = 1900;
    var fhp = el('input', 'rhchat-hp'); fhp.tabIndex = -1; fhp.setAttribute('autocomplete', 'off'); fhp.setAttribute('aria-hidden', 'true');
    var ferr = el('div', 'rhchat-e'); ferr.style.display = 'none';
    var fok = el('div', 'rhchat-ok'); fok.style.display = 'none';
    var fsend = el('button', null, 'Send'); fsend.type = 'button'; fsend.style.background = CFG.color;
    [fn, fe, fp, how].forEach(function (n) { form.appendChild(n); });
    var cfForm = {};
    CFG.fields.forEach(function (f) { var i = el('input'); i.placeholder = f.label; i.maxLength = 200; cfForm[f.key] = i; form.appendChild(i); });
    [fm, fhp, ferr, fok, fsend].forEach(function (n) { form.appendChild(n); });
    if (CFG.intro) form.insertBefore(el('div', null, CFG.intro), form.firstChild);
    if (CFG.note) form.insertBefore(el('div', null, CFG.note), fn);
    panes.form = form;
    fsend.addEventListener('click', function () {
      var viaText = i2.checked, text = fm.value.trim();
      ferr.style.display = 'none';
      if (!text) { ferr.textContent = 'Tell us how we can help.'; ferr.style.display = 'block'; return; }
      if (!fe.value.trim() && !fp.value.trim()) { ferr.textContent = 'Add an email or a phone number so we can reply.'; ferr.style.display = 'block'; return; }
      if (viaText && !fp.value.trim()) { ferr.textContent = 'Add a phone number to get a text message.'; ferr.style.display = 'block'; return; }
      if (!viaText && !fe.value.trim()) { ferr.textContent = 'Add an email to get an email reply.'; ferr.style.display = 'block'; return; }
      fsend.disabled = true;
      post('messages', { visitor: '', body: '[Prefers a reply by ' + (viaText ? 'text message' : 'email') + '] ' + text, name: fn.value, email: fe.value, phone: fp.value, website: fhp.value, page: location.href, form: true, fields: (function () { var o = {}; Object.keys(cfForm).forEach(function (k) { if (cfForm[k].value.trim()) o[k] = cfForm[k].value.trim(); }); return o; })() })
        .then(function (r) {
          fsend.disabled = false;
          if (!r.ok) { ferr.textContent = r.body.message || r.body.error || 'Could not send. Please try again.'; ferr.style.display = 'block'; return; }
          fm.value = ''; fok.textContent = CFG.thanks || ('Thank you. We will reply by ' + (viaText ? 'text message' : 'email') + '.'); fok.style.display = 'block'; ga('form');
        }).catch(function () { fsend.disabled = false; ferr.textContent = 'Could not send. Please try again.'; ferr.style.display = 'block'; });
    });
  }

  // ---- tabs (all-in-one) ----
  var order = mode === 'email_sms' ? ['form'] : mode === 'all_in_one' ? ['chat', 'form'] : ['chat'];
  var tabbar = null;
  function pick(name) {
    Object.keys(panes).forEach(function (k) { panes[k].classList.toggle('cur', k === name); });
    if (tabbar) Array.prototype.forEach.call(tabbar.querySelectorAll('button'), function (b) { b.classList.toggle('cur', b.getAttribute('data-p') === name); });
  }
  if (mode === 'all_in_one') {
    tabbar = el('div', 'rhchat-t2');
    [['chat', 'Chat'], ['form', 'Message us']].forEach(function (t) { var b = el('button', null, t[1]); b.type = 'button'; b.setAttribute('data-p', t[0]); b.addEventListener('click', function () { pick(t[0]); }); tabbar.appendChild(b); });
    if (/^https:\\/\\//.test(CFG.booking_url)) { var bk = el('a', null, 'Book a time'); bk.href = CFG.booking_url; bk.target = '_blank'; bk.rel = 'noopener'; tabbar.appendChild(bk); }
    if (/^\\+?[0-9().\\-\\s]{7,24}$/.test(CFG.phone)) { var ph = el('a', null, 'Call'); ph.href = 'tel:' + CFG.phone.replace(/[^0-9+]/g, ''); tabbar.appendChild(ph); }
    var wa = String(CFG.whatsapp_phone || '').replace(/[^0-9]/g, '');
    if (/^\\+?[0-9().\\-\\s]{7,24}$/.test(CFG.sms_phone)) { var sm = el('a', null, 'Text us'); sm.href = 'sms:' + CFG.sms_phone.replace(/[^0-9+]/g, ''); tabbar.appendChild(sm); }
    if (wa.length >= 7) { var wl = el('a', null, 'WhatsApp'); wl.href = 'https://wa.me/' + wa; wl.target = '_blank'; wl.rel = 'noopener'; tabbar.appendChild(wl); }
    [['facebook_url', 'Facebook'], ['instagram_url', 'Instagram']].forEach(function (t) { if (/^https:\\/\\//.test(CFG[t[0]])) { var a = el('a', null, t[1]); a.href = CFG[t[0]]; a.target = '_blank'; a.rel = 'noopener'; tabbar.appendChild(a); } });
    panel.appendChild(tabbar);
  }
  order.forEach(function (k) { panel.appendChild(panes[k]); });
  pick(order[0]);
  if (inline) mount.appendChild(panel); else { document.body.appendChild(btn); document.body.appendChild(panel); }

  function show(m) {
    if (seen[m.id]) return; seen[m.id] = true; if (m.id > lastId) lastId = m.id;
    var b = el('div', 'rhchat-m ' + (m.from === 'visitor' ? 'rhchat-v' : 'rhchat-t'), m.body);
    if (m.from === 'visitor') b.style.background = CFG.color;
    list.appendChild(b); list.scrollTop = list.scrollHeight;
    if (m.from === 'team') { beep(); emit('message', m); }
  }
  function fail(t) { err.textContent = t; err.style.display = t ? 'block' : 'none'; }
  function post(path, data) {
    return fetch(base + '/wc/' + CFG.token + '/' + path, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); });
  }
  function poll() {
    if (!visitor || !open || mode === 'email_sms') return;
    post('poll', { visitor: visitor, after: lastId }).then(function (r) { if (r.ok && r.body.messages) r.body.messages.forEach(show); }).catch(function () {});
  }
  function onSend() {
    var text = ta.value.trim(); if (!text) return;
    send.disabled = true; fail('');
    post('messages', { visitor: visitor, body: text, name: nm.value, email: em.value, website: hp.value, page: location.href, fields: answers() })
      .then(function (r) {
        send.disabled = false;
        if (!r.ok) { fail(r.body.message || r.body.error || 'Could not send. Please try again.'); return; }
        ta.value = '';
        if (r.body.visitor && r.body.visitor !== visitor) { visitor = r.body.visitor; save(KEY, visitor); ga('start'); if (who.parentNode) who.parentNode.removeChild(who); if (cfBox.parentNode) cfBox.parentNode.removeChild(cfBox); }
        if (r.body.message) show({ id: r.body.message.id, from: 'visitor', body: text });
        poll();
      }).catch(function () { send.disabled = false; fail('Could not send. Please try again.'); });
  }
  // ---- files and voice notes ----
  function sendFile(blob, name, voice) {
    fail('');
    function up() {
      var fileUrl = base + '/wc/' + CFG.token + '/file?name=' + encodeURIComponent(name);
      return fetch(fileUrl, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-RH-Visitor': visitor }, body: blob })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, body: j }; }); })
        .then(function (r) {
          if (!r.ok) { fail(r.body.message || r.body.error || 'Could not send the file. Please try again.'); return; }
          if (r.body.message) show({ id: r.body.message.id, from: 'visitor', body: r.body.label || (voice ? 'Voice note' : name) });
          poll();
        });
    }
    var first = visitor ? Promise.resolve(true) : post('messages', { visitor: '', body: voice ? 'Sent a voice note' : 'Sent a file', name: nm.value, email: em.value, website: hp.value, page: location.href, fields: answers() }).then(function (r) {
      if (!r.ok) { fail(r.body.message || r.body.error || 'Could not send. Please try again.'); return false; }
      if (r.body.visitor) { visitor = r.body.visitor; save(KEY, visitor); ga('start'); if (who.parentNode) who.parentNode.removeChild(who); if (cfBox.parentNode) cfBox.parentNode.removeChild(cfBox); }
      if (r.body.message) show({ id: r.body.message.id, from: 'visitor', body: voice ? 'Sent a voice note' : 'Sent a file' });
      return true;
    });
    return first.then(function (ok) { return ok ? up() : null; }).catch(function () { fail('Could not send the file. Please try again.'); });
  }
  if (clip) {
    clip.addEventListener('click', function () { fileIn.click(); });
    fileIn.addEventListener('change', function () {
      var f = fileIn.files && fileIn.files[0]; fileIn.value = '';
      if (!f) return;
      if (f.size > 5 * 1024 * 1024) { fail('Files can be up to 5 MB.'); return; }
      sendFile(f, f.name, false);
    });
  }
  if (mic) {
    var rec = null, chunks = [], stopTimer = null;
    mic.addEventListener('click', function () {
      if (rec) { rec.stop(); return; }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        chunks = []; rec = new MediaRecorder(stream);
        rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
        rec.onstop = function () {
          clearTimeout(stopTimer); stream.getTracks().forEach(function (t) { t.stop(); });
          var type = (rec.mimeType || 'audio/webm').split(';')[0]; rec = null; mic.classList.remove('rec'); mic.textContent = '\\u{1F3A4}';
          var blob = new Blob(chunks, { type: type });
          if (blob.size > 5 * 1024 * 1024) { fail('That recording is too long. Keep voice notes short.'); return; }
          if (blob.size > 0) sendFile(blob, 'Voice note', true);
        };
        rec.start(); mic.classList.add('rec'); mic.textContent = '\\u25A0';
        stopTimer = setTimeout(function () { if (rec) rec.stop(); }, 120000);
      }).catch(function () { fail('The microphone is not available. Check the browser permission.'); });
    });
  }
  send.addEventListener('click', onSend);
  ta.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); } });
  // ---- public JavaScript API, GA4 events, sound, office hours, counts ----
  var handlers = {};
  function emit(name, data) { (handlers[name] || []).slice().forEach(function (fn) { try { fn(data); } catch (e) {} }); try { window.dispatchEvent(new CustomEvent('rhchat:' + name, { detail: { token: CFG.token, data: data || null } })); } catch (e) {} }
  function ga(kind) {
    if (!CFG.ga4) return;
    var name = CFG.ga[kind]; if (!name) return;
    try { if (typeof window.gtag === 'function') window.gtag('event', name, { widget: CFG.token }); else { window.dataLayer = window.dataLayer || []; window.dataLayer.push({ event: name, widget: CFG.token }); } } catch (e) {}
  }
  var ac = null;
  function beep() {
    if (!CFG.sound) return;
    try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); var o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = 880; g.gain.value = 0.05; o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.15); } catch (e) {}
  }
  function counted(kind) { post('event', { kind: kind }).catch(function () {}); }
  function applyHours() {
    var isOpen = officeOpen(CFG.office, Date.now());
    if (isOpen) { offBar.style.display = 'none'; return; }
    offBar.textContent = CFG.offline_message || 'We are away right now. Leave a message and we will reply when we are back.'; offBar.style.display = 'block';
  }
  function setOpen(on) {
    if (inline || !btn) return;
    on = !!on; if (on === open) return;
    open = on; panel.classList.toggle('on', open); btn.setAttribute('aria-label', open ? 'Close chat' : (CFG.label || 'Open chat'));
    if (open) { applyHours(); poll(); timer = setInterval(poll, 4000); if (panes.chat) ta.focus(); counted('open'); ga('open'); emit('open'); }
    else { if (timer) { clearInterval(timer); timer = null; } emit('close'); }
  }
  var api = {
    token: CFG.token,
    open: function () { setOpen(true); }, close: function () { setOpen(false); }, toggle: function () { setOpen(!open); },
    isActive: function () { return !!open; },
    isOnline: function () { return officeOpen(CFG.office, Date.now()); },
    setLabel: function (t) { CFG.label = String(t || '').slice(0, 30); if (btn) { btn.textContent = CFG.label || '\\u{1F4AC}'; btn.className = 'rhchat-b' + (CFG.label ? ' lab' : ''); btn.setAttribute('aria-label', open ? 'Close chat' : (CFG.label || 'Open chat')); } },
    on: function (name, fn) { if (typeof fn === 'function') (handlers[name] = handlers[name] || []).push(fn); },
    off: function (name, fn) { handlers[name] = (handlers[name] || []).filter(function (f) { return f !== fn; }); }
  };
  window.rhChat = window.rhChat || { widgets: {} };
  window.rhChat.widgets[CFG.token] = api;
  ['open', 'close', 'toggle', 'isActive', 'isOnline', 'setLabel', 'on', 'off'].forEach(function (k) { window.rhChat[k] = api[k]; });
  if (inline) { applyHours(); poll(); timer = setInterval(poll, 4000); }
  else btn.addEventListener('click', function () { setOpen(!open); });
  counted('load');
  try { if (typeof window.rhChatOnLoad === 'function') window.rhChatOnLoad(api); } catch (e) {}
  emit('loaded');
})();
`;
}

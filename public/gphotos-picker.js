// Google Photos import buttons (photo-inbox, 2026-10-23). Any <button data-gphotos-start data-project [data-job]
// [data-next]> starts a Picker session (POST /api/v1/field/gphotos/sessions); the Google Photos picker opens in a new
// tab (opened during the click so a popup blocker lets it through), then this page polls the session and shows the
// copy progress in [data-gphotos-status]. Not connected yet: the page goes through Google's consent screen and comes
// back with ?gphotos=start, which shows the button again (a picker window may only open on a click).
(() => {
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  async function call(method, url, body) {
    const res = await fetch(url, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json', 'X-CSRF-Token': csrf() }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null; try { json = await res.json(); } catch { /* none */ }
    if (!res.ok) throw new Error((json && (json.message || json.error)) || `Request failed (${res.status})`);
    return json;
  }
  const statusEl = () => document.querySelector('[data-gphotos-status]');
  const say = (html) => { const el = statusEl(); if (!el) return; el.hidden = !html; el.textContent = ''; if (html instanceof Node) el.appendChild(html); else el.textContent = html || ''; };
  const wait = ms => new Promise(r => setTimeout(r, ms));

  async function follow(project, sessionId, firstMs, win) {
    let ms = firstMs || 4000; let lastDone = -1;
    for (let i = 0; i < 2000; i++) {
      await wait(ms);
      let out;
      try { out = await call('GET', `/api/v1/field/gphotos/sessions/${sessionId}?project=${encodeURIComponent(project)}`); }
      catch (e) { say(`Google Photos: ${e.message}`); await wait(5000); continue; }
      const s = out.session; ms = out.poll_ms || 3000;
      if (s.status === 'picking') { say('Waiting for you to pick photos in the Google Photos tab, then press Done there.'); continue; }
      if (s.status === 'importing') {
        if (s.done + s.failed !== lastDone) { lastDone = s.done + s.failed; say(`Copying from Google Photos: ${s.done + s.failed} of ${s.total}${s.failed ? ` (${s.failed} could not be copied)` : ''}. You can keep working; this runs on the server.`); }
        continue;
      }
      try { if (win && !win.closed) win.close(); } catch { /* other origin */ }
      if (s.status === 'done') {
        const a = document.createElement('a');
        a.href = s.job_id ? `/field/photos?project=${project}&job=${s.job_id}` : `/field/photo-inbox?project=${project}&folder=${s.folder_id}`;
        a.textContent = 'Show them';
        const box = document.createElement('span');
        box.append(`Copied ${s.done} photo${s.done === 1 ? '' : 's'} from Google Photos${s.failed ? `; ${s.failed} could not be copied` : ''}${s.error ? ` (${s.error})` : ''}. `, a);
        say(box);
        document.dispatchEvent(new CustomEvent('gphotos:done', { detail: s }));
      } else say(s.error || `Google Photos import ${s.status}.`);
      return s;
    }
    return null;
  }

  async function start(btn) {
    const project = btn.dataset.project;
    // Opened inside the click, so a popup blocker allows it; pointed at the picker once the session exists.
    let win = null;
    try { win = window.open('about:blank', '_blank'); } catch { win = null; }
    btn.disabled = true; say('Opening Google Photos...');
    try {
      const out = await call('POST', `/api/v1/field/gphotos/sessions?project=${encodeURIComponent(project)}`, { job_id: btn.dataset.job || undefined, next: btn.dataset.next || undefined });
      if (out.state === 'needs_connect') { if (win) win.close(); say('Connecting Google Photos...'); location.href = out.connect_url; return; }
      if (win) { win.location.href = out.picker_uri; }
      else {
        const a = document.createElement('a'); a.href = out.picker_uri; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open Google Photos';
        const box = document.createElement('span'); box.append('Your browser blocked the new tab. ', a, ' and pick your photos there.'); say(box);
      }
      await follow(project, out.session.id, out.poll_ms, win);
    } catch (e) { if (win) win.close(); say(e.message); }
    finally { btn.disabled = false; }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gphotos-start]');
    if (btn) { e.preventDefault(); start(btn); return; }
    const off = e.target.closest('[data-gphotos-disconnect]');
    if (off) {
      e.preventDefault();
      call('DELETE', `/api/v1/field/gphotos/account?project=${encodeURIComponent(off.dataset.project)}`).then(() => say('Google Photos disconnected for your login.'), err => say(err.message));
    }
  });
  // Back from the consent screen: drop ?gphotos=... from the address so a reload does not show the banner again.
  try { const u = new URL(location.href); if (u.searchParams.has('gphotos')) { u.searchParams.delete('gphotos'); history.replaceState(null, '', u.toString()); } } catch { /* old browser */ }
})();

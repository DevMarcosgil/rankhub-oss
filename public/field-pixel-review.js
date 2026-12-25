import { alignmentWall, capturePixelFloor, checkOutline, drawOutline, MAX_CORNERS, MAX_ROOMS, newRoom, outlineScan, validPoint } from './field-pixel-roomscan.js';
import { floorsFromScan } from './field-roomscan.js';

function readCopy(text, id) {
  try {
    if (!text || text.length > 400000) return null;
    const s = JSON.parse(text);
    const valid = r => r && typeof r.closed === 'boolean' && typeof r.name === 'string' && r.name.length <= 80 &&
      (r.heightM === null || Number.isFinite(r.heightM) && r.heightM > 0 && r.heightM <= 50) &&
      Array.isArray(r.corners) && r.corners.length <= MAX_CORNERS && r.corners.every(validPoint);
    if (s.version === 1 && s.id === id && /^[a-z0-9-]{36}$/.test(id) && Number.isFinite(s.started) &&
        Array.isArray(s.rooms) && s.rooms.length && s.rooms.length <= MAX_ROOMS && s.rooms.every(valid)) return s;
  } catch { /* Ignore an unreadable local copy; other scans can still be recovered. */ }
  return null;
}

export async function installPixelScan({ scope, project, openScan, closeScan, place, saveDraft, el }) {
  const $ = id => document.getElementById('px-' + id);
  const dialog = $('review'), open = $('open'), status = $('status'), saved = $('saved');
  if (!dialog || !open || scope.error || !Number.isSafeInteger(project) || project < 1) return;
  const prefix = ['rankhub.pixel.v1', scope.accountId, scope.workspaceId, project, scope.estimateId, ''].join('/');
  const copies = new Map(), memoryOnly = new Set();
  let scan = null, lastStored = null, camera = false, busy = false, support = false;
  let persistent = true;
  function loadCopies() {
    try {
      const present = new Set();
      for (let i=0; i<localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const id = key.slice(prefix.length), copy = readCopy(localStorage.getItem(key), id);
        if (copy) { present.add(id); if (!memoryOnly.has(id)) copies.set(id, copy); }
      }
      for (const id of copies.keys()) if (!present.has(id) && !memoryOnly.has(id)) copies.delete(id);
    } catch { persistent = false; }
  }
  function checkpoint() {
    if (!scan) return true;
    const hasCorners = scan.rooms.some(r => r.corners.length);
    try {
      const previous = localStorage.getItem(prefix + scan.id);
      if (!hasCorners && previous === lastStored) {
        if (previous !== null) localStorage.removeItem(prefix + scan.id);
        lastStored = null; copies.delete(scan.id); memoryOnly.delete(scan.id); return true;
      }
      if (previous !== lastStored) {
        // Another tab edited or deleted the same recovery copy. Preserve both people's work.
        if (previous) { const other = readCopy(previous, scan.id); if (other) copies.set(scan.id, other); }
        else copies.delete(scan.id);
        memoryOnly.delete(scan.id);
        scan.id = crypto.randomUUID(); lastStored = null;
        if (!hasCorners) return true;
      }
      const text = JSON.stringify(scan);
      localStorage.setItem(prefix + scan.id, text);
      lastStored = text;
      persistent = true; memoryOnly.delete(scan.id);
    } catch { persistent = false; memoryOnly.add(scan.id); }
    copies.set(scan.id, scan);
    if (!persistent) status.textContent = 'Device storage is unavailable. Save the measurements to this estimate before leaving.';
    return persistent;
  }
  function selectCopy(copy) {
    scan = copy || null;
    lastStored = null;
    if (copy) {
      try {
        lastStored = localStorage.getItem(prefix + copy.id);
        if (!memoryOnly.has(copy.id)) scan = readCopy(lastStored, copy.id);
      } catch { persistent = false; }
    }
  }
  function render() {
    const list = [...copies.values()].sort((a,b) => b.started-a.started);
    saved.replaceChildren();
    for (const item of list) {
      const count = item.rooms.filter(r => r.corners.length).length;
      saved.append(new Option(new Date(item.started).toLocaleString() + ' · ' + count + (count===1 ? ' room' : ' rooms'), item.id));
    }
    saved.value = scan?.id || '';
    $('saved-label').hidden = !list.length;
    const rooms = $('rooms'); rooms.replaceChildren();
    for (const [i,r] of (scan?.rooms || []).entries()) {
      if (!r.corners.length) continue;
      const panel = el('fieldset', {}, el('legend', {}, 'Room ' + (i+1)));
      const plan = el('canvas', { width:140, height:90, 'aria-label':r.closed ? 'Closed outline' : 'Unfinished outline' });
      panel.append(plan); drawOutline(plan, r);
      const name = el('input', { maxlength:80, type:'text' }); name.value = r.name;
      name.addEventListener('input', () => { r.name = name.value; checkpoint(); });
      const height = el('input', { type:'number', step:'any', min:0.01, max:164, inputmode:'decimal', placeholder:'Measured height in feet' });
      if (r.heightM != null) height.value = String(Number((r.heightM/.3048).toFixed(3)));
      height.addEventListener('input', () => {
        const ft = height.valueAsNumber;
        r.heightM = ft > 0 && ft <= 164 ? ft * .3048 : null; checkpoint();
      });
      panel.append(el('label', {}, 'Room name', name), el('label', {}, 'Ceiling height (ft)', height));
      panel.append(el('p', {}, r.corners.length + ' corners · ' + (r.closed ? 'Closed outline' : 'Unfinished walls')));
      if (!r.closed) {
        const close = el('button', { type:'button', class:'sk-btn' }, 'Close outline');
        close.disabled = r.corners.length < 3;
        close.onclick = () => {
          const problem = checkOutline(r.corners);
          if (problem) { status.textContent = problem; return; }
          r.closed = true; checkpoint(); render();
        };
        const draft = el('button', { type:'button', class:'sk-btn' }, 'Save unfinished walls to estimate');
        draft.disabled = r.corners.length < 2;
        draft.onclick = async () => {
          if (busy) return;
          setBusy(true);
          try {
            const result = await saveDraft('px-' + scan.id + '-' + (i+1), r.name.trim() || 'Room ' + (i+1), outlineScan(r));
            status.textContent = result ? 'Unfinished walls saved in Scan drafts.' : 'Draft save failed. The device copy is still available.';
          } catch (e) { status.textContent = e.message; }
          finally { setBusy(false); }
        };
        const actions = el('div', { class:'px-actions' }, close, draft);
        if (i > 0 && i === scan.rooms.length - 1) {
          const discard = el('button', { type:'button', class:'sk-btn' }, 'Discard unfinished room');
          discard.onclick = () => {
            if (!window.confirm('Discard the marked corners of this unfinished room from the device scan?')) return;
            scan.rooms.pop(); checkpoint(); status.textContent = ''; render();
          };
          actions.append(discard);
        }
        panel.append(actions);
      }
      rooms.append(panel);
    }
    $('place').hidden = !scan?.rooms.some(r => r.closed);
    $('delete').hidden = !scan || !copies.has(scan.id);
    $('start').disabled = !support || busy;
    $('resume').hidden = !support || !scan || scan.placed || !alignmentWall(scan.rooms);
  }
  function setBusy(value) {
    busy = value;
    // Keep the reviewed scan and its server response together.
    for (const child of dialog.children) if (child !== status) child.inert = value;
  }
  loadCopies();
  try { support = !!window.isSecureContext && !!await navigator.xr?.isSessionSupported('immersive-ar'); } catch { support = false; }
  const android = navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent);
  if (!android && !support && !copies.size) return;
  open.hidden = false;
  $('support').textContent = support ? '' : 'To use the camera, open this estimate in Chrome on an AR-compatible Android phone with Google Play Services for AR.';
  open.onclick = () => {
    if (!openScan()) return;
    loadCopies();
    selectCopy([...copies.values()].sort((a,b) => b.started-a.started)[0]);
    status.textContent = persistent ? '' : 'Device storage is unavailable. Save this scan before leaving.';
    render(); dialog.showModal();
  };
  const dismiss = () => { dialog.close(); closeScan(); };
  $('dismiss').onclick = dismiss;
  dialog.addEventListener('cancel', e => { e.preventDefault(); if (!busy) dismiss(); });
  saved.onchange = () => { selectCopy(copies.get(saved.value)); status.textContent = ''; render(); };
  $('delete').onclick = () => {
    if (!scan || !window.confirm('Delete this device scan? Rooms already saved in the estimate stay there.')) return;
    try {
      if (localStorage.getItem(prefix + scan.id) !== lastStored) { status.textContent = 'This copy changed in another tab. Reopen the scanner first.'; return; }
      localStorage.removeItem(prefix + scan.id);
    } catch { status.textContent = 'Device storage could not be updated.'; return; }
    copies.delete(scan.id); memoryOnly.delete(scan.id); selectCopy([...copies.values()].at(-1)); status.textContent = ''; render();
  };
  $('place').onclick = () => {
    try {
      const closed = scan.rooms.filter(r => r.closed);
      if (!closed.length) return;
      const pending = scan.rooms.find(r => r.corners.length && !r.closed);
      if (pending) throw Error((pending.name || 'A room') + ' is still unfinished. Close its outline or discard that room before placing the floor.');
      const floor = floorsFromScan({ rooms: closed.map(outlineScan) });
      if (floor.error || floor.rooms.length !== closed.length) throw Error(floor.error || floor.warnings.join(' '));
      if (scan.placed && !window.confirm('Place this scan again? It was previously placed on a Sketch.')) return;
      if (!place(floor)) { status.textContent = 'Wait for the current Sketch save, then try again.'; return; }
      scan.placed = true; checkpoint(); dismiss();
    } catch (e) { status.textContent = e.message; }
  };
  async function startCamera(resume) {
    if (camera || !support) return;
    camera = true;
    const previous = scan;
    const wall = resume && scan && !scan.placed ? alignmentWall(scan.rooms) : null;
    if (resume && !wall) { camera = false; return; }
    if (!resume) {
      scan = { version:1, id:crypto.randomUUID(), started:Date.now(), rooms:[newRoom(1)] }; lastStored = null;
    }
    status.textContent = ''; dialog.close();
    let message;
    try {
      message = await capturePixelFloor($('overlay'), scan, checkpoint, wall);
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError') message = 'Camera or AR permission was denied. Allow access in Chrome and try again.';
      else if (e.name === 'NotSupportedError') message = 'This browser could not start surface tracking with camera controls. Check Google Play Services for AR and try Chrome.';
      else message = 'The camera could not continue. ' + (e.message || 'Try again.');
    } finally {
      camera = false;
      if (!scan.rooms.some(r => r.corners.length)) selectCopy(previous);
      else if (!resume) checkpoint();
      status.textContent = [message, !persistent ? 'Device storage is unavailable. Save before leaving this page.' : ''].filter(Boolean).join(' ');
      render(); dialog.showModal();
    }
  }
  $('start').onclick = () => startCamera(false);
  $('resume').onclick = () => startCamera(true);
}

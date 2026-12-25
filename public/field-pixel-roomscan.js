// Guided WebXR measurements. All saved points are [x, y, z] in metres in one AR session.
import { simpleOutline } from './field-roomscan.js';

export const MAX_CORNERS = 64;
export const MAX_ROOMS = 24;
export const validPoint = p => Array.isArray(p) && p.length === 3 && p.every(n => Number.isFinite(n) && Math.abs(n) <= 10000);

export function checkOutline(points) {
  if (!Array.isArray(points) || points.length < 3) return 'Mark at least three floor corners.';
  if (points.length > MAX_CORNERS || !points.every(validPoint)) return 'The room contains invalid corners.';
  const outline = points.map(([x,,z]) => [x,z]);
  if (!simpleOutline(outline)) return 'The outline crosses, overlaps, or has no area. Undo a corner and try again.';
  return '';
}

export function outlineScan(room) {
  if (!Array.isArray(room.corners) || room.corners.length > MAX_CORNERS || !room.corners.every(validPoint)) throw Error('Invalid floor corners.');
  if (room.closed) {
    const problem = checkOutline(room.corners);
    if (problem) throw Error(problem);
    if (!Number.isFinite(room.heightM) || room.heightM <= 0 || room.heightM > 50) throw Error('Enter the measured ceiling height for ' + room.name + '.');
  }
  const height = room.heightM ?? 0; // Zero means unmeasured in an open draft. It never enters a closed room.
  const count = room.closed ? room.corners.length : room.corners.length - 1;
  const walls = [];
  for (let i = 0; i < count; i++) {
    const [x,y,z] = room.corners[i];
    const [bx,by,bz] = room.corners[(i + 1) % room.corners.length];
    const width = Math.hypot(bx-x, bz-z);
    if (width < .08) throw Error('Two corners are too close. Undo the extra corner.');
    const dx = (bx-x)/width, dz = (bz-z)/width;
    walls.push({ id: 'wall-' + (i+1), dims: [width, height, 0],
      t: [dx,0,dz,0, 0,1,0,0, -dz,0,dx,0, (x+bx)/2,(y+by+height)/2,(z+bz)/2,1] });
  }
  return { name: room.name, units: 'meters', walls };
}

export function targetPoint(pose, viewerY, floorY, ceiling) {
  const m = pose?.transform?.matrix;
  if (!m || pose.emulatedPosition || !Number.isFinite(viewerY) || !Number.isFinite(m[5]) || Math.abs(m[5]) < .9) return null;
  const point = [m[12], m[13], m[14]];
  if (!validPoint(point)) return null;
  const y = point[1];
  if (ceiling) return floorY != null && y > viewerY + .1 && y > floorY + .4 ? point : null;
  return y < viewerY - .1 && (floorY == null || Math.abs(y - floorY) <= .15) ? point : null;
}

// A horizontal rigid transform recovers the old floor frame after Chrome starts a new session.
export function alignmentWall(rooms) {
  for (const room of [...rooms].reverse()) {
    let best = .65, edge = null;
    const n = room.corners.length;
    for (let a=0; a < (room.closed ? n : n-1); a++) {
      const b = (a+1) % n, p = room.corners[a], q = room.corners[b];
      const length = Math.hypot(q[0]-p[0], q[2]-p[2]);
      if (length > best) { best = length; edge = { room, name:room.name, a, b }; }
    }
    if (edge) return edge;
  }
  return null;
}

export function alignToWall(wall, first, second) {
  const a = wall.room.corners[wall.a], b = wall.room.corners[wall.b];
  const x = second[0]-first[0], z = second[2]-first[2], length = Math.hypot(x,z);
  const dx = b[0]-a[0], dz = b[2]-a[2], saved = Math.hypot(dx,dz);
  if (length < .5 || Math.abs(saved-length) > Math.min(.20, Math.max(.08, saved*.03))) return null;
  const cos = (x*dx+z*dz)/(length*saved), sin = (x*dz-z*dx)/(length*saved);
  return ([px,py,pz]) => [a[0]+cos*(px-first[0])-sin*(pz-first[2]), a[1]+py-first[1], a[2]+sin*(px-first[0])+cos*(pz-first[2])];
}

export function drawOutline(canvas, room, wall = null) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0,0,w,h);
  const points = room.corners;
  if (!points.length) return;
  const xs = points.map(p => p[0]), zs = points.map(p => p[2]);
  const minX = Math.min(...xs), minZ = Math.min(...zs);
  const dx = Math.max(...xs)-minX, dz = Math.max(...zs)-minZ;
  const scale = Math.min((w-20)/Math.max(dx,.1), (h-20)/Math.max(dz,.1));
  const screen = points.map(([x,,z]) => [(w-dx*scale)/2+(x-minX)*scale, (h-dz*scale)/2+(z-minZ)*scale]);
  ctx.beginPath(); ctx.moveTo(...screen[0]);
  for (const p of screen.slice(1)) ctx.lineTo(...p);
  if (room.closed) { ctx.closePath(); ctx.fillStyle = '#244860'; ctx.fill(); }
  ctx.lineWidth = 3; ctx.strokeStyle = '#d7eefb'; ctx.stroke();
  for (const [x,y] of screen) { ctx.beginPath(); ctx.arc(x,y,4,0,2*Math.PI); ctx.fillStyle = '#fff'; ctx.fill(); }
  if (wall) {
    ctx.font = 'bold 15px sans-serif'; ctx.textBaseline = 'middle';
    for (const [index, label] of [[wall.a,'A'],[wall.b,'B']]) {
      const [x,y] = screen[index];
      ctx.fillStyle = '#a5f4d8'; ctx.fillRect(x-7,y-9,14,18);
      ctx.fillStyle = '#102a3a'; ctx.fillText(label,x-5,y);
    }
  }
}

export const newRoom = index => ({ name: 'Room ' + index, corners: [], closed: false, heightM: null });

export async function capturePixelFloor(overlay, scan, checkpoint, alignment = null) {
  const get = id => overlay.querySelector('[data-ar="' + id + '"]');
  overlay.hidden = false;
  let session;
  try {
    session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test', 'dom-overlay'], domOverlay: { root: overlay },
    });
  } catch (error) { overlay.hidden = true; throw error; }
  let wall = alignment, first = null, transform = null, elevationOffset = 0;
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  let stopped = false, message = '', target = null, lastHit = 0, hitSource;
  const events = new AbortController();
  const on = (element, type, fn) => element.addEventListener(type, fn, { signal: events.signal });
  function stop(reason = '') {
    if (stopped) return;
    message = reason;
    stopped = true;
    // The platform may have ended the session itself between the click and end().
    session.end().catch(() => {}).finally(finish);
  }
  on(session, 'end', () => { stopped = true; finish(); });
  const room = () => scan.rooms.at(-1);
  const aim = get('aim'), mark = get('mark'), hint = get('hint'), note = get('note');
  function updateRoom() {
    const r = room(), n = r.corners.length;
    target = null; lastHit = 0; mark.disabled = true; aim.classList.remove('on-target');
    if (wall) {
      const label = first ? 'B' : 'A', number = (first ? wall.b : wall.a) + 1;
      get('count').textContent = wall.name + ' · match corner ' + number + ' (' + label + ')';
      mark.textContent = 'Mark ' + label;
      get('undo').disabled = !first; get('close').hidden = true; get('next').hidden = true;
      drawOutline(get('plan'), wall.room, wall);
      return;
    }
    get('count').textContent = r.name + ' · ' + n + (n === 1 ? ' corner' : ' corners');
    mark.textContent = r.closed ? 'Measure ceiling' : 'Mark corner';
    get('undo').disabled = !n;
    get('close').hidden = r.closed; get('close').disabled = n < 3;
    get('next').hidden = !r.closed || scan.rooms.length >= MAX_ROOMS;
    drawOutline(get('plan'), r);
  }
  function changed(text) {
    note.textContent = text;
    get('storage').hidden = checkpoint();
    updateRoom();
  }
  try {
    note.textContent = wall ? 'Aim at the two labeled corners of the saved wall, in order.' : ''; hint.textContent = 'Move the phone slowly to find the floor.';
    get('storage').hidden = true; updateRoom();
    on(overlay, 'beforexrselect', e => e.preventDefault());
    on(get('end'), 'click', () => stop());
    on(session, 'visibilitychange', () => { if (session.visibilityState === 'hidden') stop('Camera paused. Review the corners you marked.'); });
    const canvas = document.createElement('canvas');
    on(canvas, 'webglcontextlost', () => stop('Camera tracking stopped. Review the corners you marked.'));
    const gl = canvas.getContext('webgl', { alpha: true, xrCompatible: true, antialias: false });
    if (!gl) throw Error('Chrome could not open the AR drawing surface.');
    await gl.makeXRCompatible();
    if (stopped) return message;
    const layer = new XRWebGLLayer(session, gl);
    session.updateRenderState({ baseLayer: layer });
    const space = await session.requestReferenceSpace('local');
    on(space, 'reset', () => stop('Tracking restarted. Your earlier corners are available for review.'));
    const viewer = await session.requestReferenceSpace('viewer');
    hitSource = await session.requestHitTestSource({ space: viewer });
    if (stopped) return message;
    on(mark, 'click', () => {
      if (!target || performance.now()-lastHit > 250 || session.visibilityState !== 'visible') return;
      const r = room();
      if (wall) {
        if (!first) {
          first = target; note.textContent = 'Now aim at corner B of the same wall.';
        } else {
          transform = alignToWall(wall, first, target);
          if (!transform) {
            first = null; note.textContent = 'That distance differs from the saved wall. Mark A and B again.';
          } else {
            elevationOffset = transform([0,0,0])[1]; wall = null;
            note.textContent = 'Wall matched. Continue from the last marked corner.';
          }
        }
        updateRoom(); return;
      }
      if (r.closed) {
        r.heightM = target[1] - r.corners[0][1];
        changed('Ceiling ' + (r.heightM/.3048).toFixed(2) + ' ft. Add a room or review the scan.'); return;
      }
      if (r.corners.length >= MAX_CORNERS) { note.textContent = 'Corner limit reached. Close this room.'; return; }
      if (r.corners.some(p => Math.hypot(p[0]-target[0],p[2]-target[2]) < .08)) {
        note.textContent = 'Corner already marked. Use Close outline at the last corner.'; return;
      }
      const previous = r.corners.at(-1);
      const length = previous ? Math.hypot(previous[0]-target[0], previous[2]-target[2])/.3048 : null;
      r.corners.push(target);
      changed(length == null ? 'First corner marked.' : 'Last wall: ' + length.toFixed(2) + ' ft.');
    });
    on(get('undo'), 'click', () => {
      if (wall) { first = null; note.textContent = 'Mark corner A again.'; updateRoom(); return; }
      const r = room();
      if (r.closed) { r.closed = false; r.heightM = null; } else r.corners.pop();
      changed('Mark the next floor corner.');
    });
    on(get('close'), 'click', () => {
      const error = checkOutline(room().corners);
      if (error) { note.textContent = error; return; }
      room().closed = true; changed('Aim at the ceiling, or enter its height during review.');
    });
    on(get('next'), 'click', () => {
      if (!room().closed || scan.rooms.length >= MAX_ROOMS) return;
      scan.rooms.push(newRoom(scan.rooms.length+1)); changed('Walk to the next room and mark its first corner.');
    });
    function frameCallback(time, frame) {
      if (stopped) return;
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
        gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT);
        const view = frame.getViewerPose(space), r = room();
        const floor = wall ? first?.[1] : (r.corners.length ? r.corners[0][1] - elevationOffset : null);
        const ceiling = !wall && r.closed;
        target = null;
        if (view && !view.emulatedPosition && session.visibilityState === 'visible') {
          for (const hit of frame.getHitTestResults(hitSource)) {
            target = targetPoint(hit.getPose(space), view.transform.position.y, floor, ceiling);
            if (target) { if (transform) target = transform(target); break; }
          }
        }
        if (target) lastHit = performance.now();
        mark.disabled = !target; aim.classList.toggle('on-target', !!target);
        const text = target ? (ceiling ? 'Ceiling found' : 'Floor found · aim at a corner') :
          (ceiling ? 'Aim at a flat ceiling, or review to enter its height.' : 'Move slowly and aim where the wall meets the floor.');
        if (hint.textContent !== text) hint.textContent = text;
        session.requestAnimationFrame(frameCallback);
      } catch { stop('Tracking stopped. Review the corners you marked.'); }
    }
    session.requestAnimationFrame(frameCallback);
    await finished;
    return message;
  } finally {
    events.abort();
    try { hitSource?.cancel(); } catch { /* Already cancelled by the XR runtime. */ }
    if (!stopped) { try { await session.end(); } catch { /* Already ended. */ } }
    overlay.hidden = true;
  }
}

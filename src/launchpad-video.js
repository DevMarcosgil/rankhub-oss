// Launchpad guided videos (GHL-003, migration 307). An owner attaches a tutorial video to a Launchpad step; a step shows a
// Watch button and the video plays in a small floating window (public/launchpad.js) while the person keeps working. The player
// address is worked out HERE from a validated link, so the browser never builds an embed from arbitrary text. Nothing is seeded.
import { q, one } from './db.js';

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_ID = /^\d{6,12}$/;

/** Pure. Returns { kind: 'embed' | 'file', src } or null. Only https; YouTube, Vimeo, or a direct .mp4 / .webm / .m4v file. */
export function videoEmbed(link) {
  const s = String(link ?? '').trim();
  if (!s || s.length > 500 || /[\s\u0000-\u001f]/.test(s)) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') { const id = u.pathname.slice(1); return YT_ID.test(id) ? { kind: 'embed', src: `https://www.youtube-nocookie.com/embed/${id}` } : null; }
  if (host === 'youtube.com' || host === 'm.youtube.com') {
    const id = u.pathname === '/watch' ? u.searchParams.get('v') : (/^\/(embed|shorts)\/([^/]+)$/.exec(u.pathname) || [])[2];
    return id && YT_ID.test(id) ? { kind: 'embed', src: `https://www.youtube-nocookie.com/embed/${id}` } : null;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const id = (/^\/(?:video\/)?(\d+)$/.exec(u.pathname) || [])[1];
    return id && VIMEO_ID.test(id) ? { kind: 'embed', src: `https://player.vimeo.com/video/${id}` } : null;
  }
  if (/\.(mp4|webm|m4v)$/i.test(u.pathname)) return { kind: 'file', src: u.toString() };
  return null;
}

const MAX_PER_STEP = 5;
const MAX_TOTAL = 60;

export async function videosFor(scope) {
  const rows = await q('SELECT id, step_key, title, url FROM launchpad_videos WHERE workspace_id = ? AND project_id = ? ORDER BY id LIMIT 200', [scope.workspaceId, scope.projectId]);
  const by = {};
  for (const r of rows) {
    const e = videoEmbed(r.url);
    if (!e) continue;
    (by[r.step_key] ||= []).push({ id: Number(r.id), title: r.title, kind: e.kind, src: e.src });
  }
  return by;
}

export async function addVideo(scope, userId, input, validKeys) {
  const key = String(input.step_key || '');
  if (!validKeys.includes(key)) throw Object.assign(new Error('Pick a step from the list.'), { status: 400, scoring: true });
  const title = String(input.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!title) throw Object.assign(new Error('Give the video a title.'), { status: 400, scoring: true });
  if (!videoEmbed(input.url)) throw Object.assign(new Error('Use an https link to a YouTube or Vimeo video, or to a .mp4 / .webm file.'), { status: 400, scoring: true });
  const per = Number((await one('SELECT COUNT(*) AS n FROM launchpad_videos WHERE workspace_id = ? AND project_id = ? AND step_key = ?', [scope.workspaceId, scope.projectId, key]))?.n || 0);
  const all = Number((await one('SELECT COUNT(*) AS n FROM launchpad_videos WHERE workspace_id = ? AND project_id = ?', [scope.workspaceId, scope.projectId]))?.n || 0);
  if (per >= MAX_PER_STEP || all >= MAX_TOTAL) throw Object.assign(new Error('That is as many videos as a step or a project can hold.'), { status: 409, scoring: true });
  const r = await q('INSERT INTO launchpad_videos (workspace_id, project_id, step_key, title, url, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, key, title, String(input.url).trim(), userId || null]);
  return { id: r.insertId };
}

export async function deleteVideo(scope, id) {
  const r = await q('DELETE FROM launchpad_videos WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) throw Object.assign(new Error('Video not found.'), { status: 404, scoring: true });
  return { ok: true };
}

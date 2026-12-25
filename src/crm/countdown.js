// GHL parity lane 12 (2026-10-19, migration 296), Countdown timers: saved timers, the public image / JSON / page script, and the
// embed snippets. The same saved timer feeds an email block and a page, so both always show the same time left.
//   image   GET /cd/<token>.gif?k=<viewer key>   an animated GIF (src/crm/countdown-gif.js), one frame per second for a minute
//   json    GET /cd/<token>.json?k=<viewer key>  { remaining_ms, ended, ... } for a page script
//   script  GET /cd/<token>.js                   writes a live text countdown into <span data-rh-countdown="<token>">
// A token reads exactly one timer and nothing else. k is the message's own click token (emails) or a random key the page
// script keeps in the visitor's browser; it only matters for "time from first view" timers.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail, str, idOf, activity } from './store.js';
import { renderCountdown } from './countdown-gif.js';
import { remainingFor, normalizeTimer, embedSnippets, KIND_LABELS } from './countdown-rules.js';

export const TOKEN_RE = /^[a-f0-9]{32}$/;
const VIEWER_RE = /^[a-f0-9]{32}$/;
const MAX_VIEWS_PER_TIMER = 200000;

export const timerOut = (t) => ({
  id: Number(t.id), name: t.name, kind: t.kind, kind_label: KIND_LABELS[t.kind], token: t.token, ends_at: t.ends_at ? new Date(t.ends_at).toISOString() : null,
  duration_min: t.duration_min == null ? null : Number(t.duration_min), recur_unit: t.recur_unit, recur_time: t.recur_time, recur_dow: t.recur_dow == null ? null : Number(t.recur_dow),
  tz: t.tz, width: Number(t.width), bg_color: t.bg_color, text_color: t.text_color, label_color: t.label_color, show_days: !!Number(t.show_days), expired_text: t.expired_text,
  archived: !!t.archived_at, created_at: t.created_at,
});
export async function listTimers(scope, { archived = false } = {}) {
  const rows = await q(`SELECT * FROM crm_countdown_timers WHERE workspace_id=? AND project_id=? AND archived_at IS ${archived ? 'NOT ' : ''}NULL ORDER BY id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
  const now = new Date();
  return rows.map((t) => ({ ...timerOut(t), remaining_ms: remainingFor(t, now, null), snippets: embedSnippets(config.appUrl, t) }));
}
export async function readTimer(scope, id) {
  const t = await one('SELECT * FROM crm_countdown_timers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Timer'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Timer not found');
  return t;
}
export async function saveTimer(scope, input) {
  const v = normalizeTimer(input, { str });
  const cols = ['name', 'kind', 'ends_at', 'duration_min', 'recur_unit', 'recur_time', 'recur_dow', 'tz', 'width', 'bg_color', 'text_color', 'label_color', 'show_days', 'expired_text'];
  const args = cols.map((c) => v[c]);
  if (input.timer_id) {
    const r = await q(`UPDATE crm_countdown_timers SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, idOf(input.timer_id, 'Timer'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Timer not found');
    return { id: Number(input.timer_id) };
  }
  const token = crypto.randomBytes(16).toString('hex');
  const r = await q(`INSERT INTO crm_countdown_timers (workspace_id, project_id, token, created_by, ${cols.join(', ')}) VALUES (?,?,?,?,${cols.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, token, scope.userId ?? null, ...args]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'countdown.created',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, v.name]);
  return { id: Number(r.insertId), token };
}
// Archiving keeps the timer so an email already sent still shows its ended state instead of a broken image.
export async function archiveTimer(scope, input) {
  const on = ['0', 'false', 'off', false, 0].includes(input.archived) ? null : new Date();
  const r = await q('UPDATE crm_countdown_timers SET archived_at=? WHERE id=? AND workspace_id=? AND project_id=?', [on, idOf(input.timer_id, 'Timer'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Timer not found');
  return { archived: !!on };
}
// The email block asks for the image address of timer N for one message.
export function emailImageUrl(token, viewerKey) { return `${config.appUrl}/cd/${token}.gif${VIEWER_RE.test(String(viewerKey || '')) ? `?k=${viewerKey}` : ''}`; }
export async function tokenOf(scope, timerId) {
  const t = await one('SELECT token FROM crm_countdown_timers WHERE id=? AND workspace_id=? AND project_id=?', [Number(timerId), scope.workspaceId, scope.projectId]);
  return t ? t.token : null;
}

// ---------------------------------------------------------------- public reads
async function timerByToken(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  // A token names one timer; archived timers still answer (with their ended state) so sent emails do not break.
  return one('SELECT * FROM crm_countdown_timers WHERE token=?', [String(token)]);
}
// First sight of a viewer starts a from-first-view timer. Capped so a stream of made-up keys cannot grow the table.
async function firstSeen(t, viewerKey, now) {
  if (t.kind !== 'duration' || !VIEWER_RE.test(String(viewerKey || ''))) return null;
  const row = await one('SELECT first_seen_at FROM crm_countdown_views WHERE timer_id=? AND viewer_key=? AND workspace_id=?', [t.id, viewerKey, t.workspace_id]);
  if (row) return new Date(row.first_seen_at);
  const n = await one('SELECT COUNT(*) AS n FROM crm_countdown_views WHERE timer_id=? AND workspace_id=?', [t.id, t.workspace_id]);
  if (Number(n.n) >= MAX_VIEWS_PER_TIMER) return null;
  await q('INSERT IGNORE INTO crm_countdown_views (timer_id, viewer_key, workspace_id, first_seen_at) VALUES (?,?,?,?)', [t.id, viewerKey, t.workspace_id, now.toISOString().slice(0, 23).replace('T', ' ')]);
  const again = await one('SELECT first_seen_at FROM crm_countdown_views WHERE timer_id=? AND viewer_key=? AND workspace_id=?', [t.id, viewerKey, t.workspace_id]);
  return again ? new Date(again.first_seen_at) : null;
}
export async function stateFor(token, viewerKey, now = new Date()) {
  const t = await timerByToken(token);
  if (!t) return null;
  const remaining = remainingFor(t, now, await firstSeen(t, viewerKey, now));
  return { timer: t, remaining_ms: remaining };
}
export async function imageFor(token, viewerKey, now = new Date()) {
  const s = await stateFor(token, viewerKey, now);
  if (!s) return null;
  const t = s.timer;
  return renderCountdown(s.remaining_ms, { width: Number(t.width), bg: t.bg_color, text: t.text_color, label: t.label_color, showDays: !!Number(t.show_days), expiredText: t.expired_text });
}
export async function jsonFor(token, viewerKey, now = new Date()) {
  const s = await stateFor(token, viewerKey, now);
  if (!s) return null;
  return { remaining_ms: Math.max(0, s.remaining_ms), ended: s.remaining_ms <= 0, expired_text: s.timer.expired_text, show_days: !!Number(s.timer.show_days), server_time: now.toISOString() };
}
// The page script: no dependency, writes "2d 03h 04m 05s" into every span that names this token. The viewer key is made once
// and kept in this browser; the time left is fetched from RankHub once, then counted down locally.
export function pageScript(token, baseUrl = config.appUrl) {
  const root = String(baseUrl).replace(/\/$/, '');
  return `(function(){var T=${JSON.stringify(token)},R=${JSON.stringify(root)};
var key;try{key=localStorage.getItem('rh_cd_'+T);if(!key){key=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(function(b){return('0'+b.toString(16)).slice(-2)}).join('');localStorage.setItem('rh_cd_'+T,key);}}catch(e){key='';}
var els=document.querySelectorAll('[data-rh-countdown="'+T+'"]');if(!els.length)return;
fetch(R+'/cd/'+T+'.json'+(key?'?k='+key:'')).then(function(r){return r.json()}).then(function(s){
var end=Date.now()+s.remaining_ms;
function p(n){return('0'+n).slice(-2)}
function draw(){var ms=Math.max(0,end-Date.now()),t=Math.floor(ms/1000),d=Math.floor(t/86400),h=Math.floor(t%86400/3600),m=Math.floor(t%3600/60),sec=t%60;
var txt=ms<=0?s.expired_text:(s.show_days?d+'d ':'')+p(s.show_days?h:h+d*24)+'h '+p(m)+'m '+p(sec)+'s';
els.forEach(function(e){e.textContent=txt});if(ms>0)setTimeout(draw,250)}
draw()}).catch(function(){});})();`;
}

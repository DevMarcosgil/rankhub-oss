// D-A5-048 + D-A5-112 (GHL parity W9.4, Batch T): Meta pixels. A pixel can be recorded from the Ad Manager (an id
// the owner already has) or created there: with the Meta credential saved, creating asks Graph for a real pixel on
// the ad account and stores the returned id; without it the record stays local and says so. D-A5-112 reads the
// project's pixel from here and puts the base code on published site and funnel pages (src/sites/serve.js), with
// Lead fired on a form submit and Purchase on a page that marks itself as the paid page. Behind CRM_ADS_PIXEL.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';
import * as creds from './creds.js';

export const pixelOn = () => config.crm?.adsPixel === true;
const need = () => { if (!pixelOn()) fail(404, 'Not available on this server.', 'not_found'); };
export const validPixelId = (v) => /^\d{5,25}$/.test(String(v || '').trim());

export async function savePixel(scope, { name, pixel_id } = {}) {
  need();
  const label = String(name || '').trim().slice(0, 120);
  if (!label) fail(400, 'Name the pixel.');
  if (!validPixelId(pixel_id)) fail(400, 'A Meta pixel id is digits only.');
  const r = await q('INSERT INTO ad_pixels (workspace_id, project_id, name, pixel_id, status, created_by) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name)',
    [scope.workspaceId, scope.projectId, label, String(pixel_id).trim(), 'local', scope.userId ?? null]);
  return { id: r.insertId, name: label, pixel_id: String(pixel_id).trim(), status: 'local' };
}

/** Create a pixel at Meta from the Ad Manager. Needs the ads credential; without it nothing is created anywhere and
 *  the record is kept local with the reason. */
export async function createPixel(scope, { name } = {}, { http = globalThis.fetch } = {}) {
  need();
  const label = String(name || '').trim().slice(0, 120);
  if (!label) fail(400, 'Name the pixel.');
  const c = creds.metaCreds();
  if (!c) {
    const prior = await one('SELECT id FROM ad_pixels WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, label]);
    if (prior) return { id: Number(prior.id), name: label, status: 'local', note: `Recorded locally only: connect Meta (${creds.NEEDS.meta.envVar}) to create the pixel on the ad account.` };
    const r = await q('INSERT INTO ad_pixels (workspace_id, project_id, name, pixel_id, status, created_by) VALUES (?,?,?,?,"local",?)', [scope.workspaceId, scope.projectId, label, '', scope.userId ?? null]);
    return { id: r.insertId, name: label, status: 'local', note: `Recorded locally only: connect Meta (${creds.NEEDS.meta.envVar}) to create the pixel on the ad account.` };
  }
  const res = await http(`https://graph.facebook.com/v21.0/act_${c.adAccountId}/adspixels`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ name: label }) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) throw Object.assign(new Error(`Meta ${res.status}: ${String(json?.error?.message || JSON.stringify(json)).replace(c.token, '[token]').slice(0, 300)}`), { code: 'meta_error' });
  const r = await q('INSERT INTO ad_pixels (workspace_id, project_id, name, pixel_id, external_id, status, created_by) VALUES (?,?,?,?,?,"created",?) ON DUPLICATE KEY UPDATE external_id=VALUES(external_id), status="created", name=VALUES(name)',
    [scope.workspaceId, scope.projectId, label, String(json.id), String(json.id), scope.userId ?? null]);
  return { id: r.insertId, name: label, pixel_id: String(json.id), status: 'created' };
}

export async function listPixels(scope) {
  need();
  return q('SELECT id, name, pixel_id, external_id, status, created_at FROM ad_pixels WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 50', [scope.workspaceId, scope.projectId]);
}

/** The project's pixel for published pages (no flag check: the caller gates). Null when none is recorded. */
export async function projectPixel(scope) {
  const r = await one("SELECT pixel_id FROM ad_pixels WHERE workspace_id=? AND project_id=? AND pixel_id<>'' ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId]);
  return r && validPixelId(r.pixel_id) ? String(r.pixel_id) : null;
}

/** Pure: the Meta Pixel base code for one pixel id. PageView always; Lead when a form on the page is submitted;
 *  Purchase when the page marks itself with <meta name="rh-pixel-event" content="Purchase"> (the paid page). */
export function pixelSnippet(pixelId) {
  if (!validPixelId(pixelId)) return '';
  const id = String(pixelId).trim();
  return `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${id}');fbq('track','PageView');document.addEventListener('submit',function(){try{fbq('track','Lead')}catch(e){}},{capture:true});(function(){var m=document.querySelector('meta[name="rh-pixel-event"]');if(m&&m.getAttribute('content')==='Purchase'){try{fbq('track','Purchase')}catch(e){}}})();</script><noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=${id}&ev=PageView&noscript=1"></noscript>`;
}

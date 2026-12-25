// src/integrations/apns.js — Apple Push Notification service sender for the iPhone app (spec §4; migration 262).
// HTTP/2 to Apple with token-based auth: an ES256 JWT signed by the .p8 key (src/integrations/apns-config.js), cached 40
// minutes (Apple: refresh between 20 and 60). node:http2 + node:crypto only; no third party. Tests swap the transport
// with setApnsTransport() so Apple is never called. The payload text is already masked by src/crm/push.js payloadFor().
import crypto from 'node:crypto';
import http2 from 'node:http2';

export const HOSTS = { production: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com' };
export const MAX_PAYLOAD = 4096;
const REMOVE = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);
const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

let jwtCache = null;
export function resetApnsJwtCache() { jwtCache = null; }
export function apnsJwt({ teamId, keyId, privateKeyPem }, now = Date.now()) {
  const key = `${teamId}:${keyId}`;
  if (jwtCache && jwtCache.key === key && now >= jwtCache.at && now - jwtCache.at < 40 * 60000) return jwtCache.token;
  const head = b64u({ alg: 'ES256', kid: keyId });
  const claims = b64u({ iss: teamId, iat: Math.floor(now / 1000) });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: privateKeyPem, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  jwtCache = { key, at: now, token: `${head}.${claims}.${sig}` };
  return jwtCache.token;
}

export function validDeviceToken(t) { return typeof t === 'string' && /^[0-9a-f]{64,200}$/i.test(t); }

export function buildPayload({ title = 'RankHub', body = '', url = '', tag = '' } = {}) {
  const safeUrl = typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !/[\\\r\n]/.test(url) ? url.slice(0, 500) : '';
  const out = { aps: { alert: { title: clean(title, 120) || 'RankHub', body: clean(body, 240) }, sound: 'default' }, url: safeUrl };
  if (tag) out.aps['thread-id'] = clean(tag, 64);
  while (Buffer.byteLength(JSON.stringify(out)) > MAX_PAYLOAD && out.aps.alert.body) out.aps.alert.body = out.aps.alert.body.slice(0, -20);
  return out;
}

function http2Transport({ host, path, headers, body }) {
  return new Promise((resolve) => {
    let settled = false; let session;
    const done = (r) => { if (settled) return; settled = true; try { session?.close(); } catch { /* closed */ } resolve(r); };
    try { session = http2.connect(`https://${host}`); } catch (e) { done({ status: 0, reason: clean(e?.message, 120) }); return; }
    session.on('error', (e) => done({ status: 0, reason: clean(e?.message, 120) }));
    session.setTimeout(10000, () => done({ status: 0, reason: 'timeout' }));
    const req = session.request({ ':method': 'POST', ':path': path, 'content-type': 'application/json', ...headers });
    let status = 0; let data = '';
    req.on('response', (h) => { status = Number(h[':status']) || 0; });
    req.setEncoding('utf8');
    req.on('data', (c) => { if (data.length < 2000) data += c; });
    req.on('end', () => { let reason = ''; try { reason = data ? String(JSON.parse(data).reason || '') : ''; } catch { reason = clean(data, 120); } done({ status, reason }); });
    req.on('error', (e) => done({ status: 0, reason: clean(e?.message, 120) }));
    req.end(body);
  });
}
let transport = http2Transport;
export function setApnsTransport(fn) { transport = fn || http2Transport; }

export async function sendApns({ token, environment = 'production' } = {}, payload, cfg, { collapseId = '' } = {}) {
  if (!validDeviceToken(token)) return { status: 400, reason: 'BadDeviceToken', remove: true };
  const headers = {
    authorization: `bearer ${apnsJwt(cfg)}`,
    'apns-topic': cfg.bundleId,
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400),
  };
  if (collapseId) headers['apns-collapse-id'] = String(collapseId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const r = await transport({ host: HOSTS[environment] || HOSTS.production, path: `/3/device/${token}`, headers, body: JSON.stringify(payload || {}) })
    .catch((e) => ({ status: 0, reason: clean(e?.message, 120) }));
  const status = Number(r?.status) || 0; const reason = String(r?.reason || '');
  if (status === 403 && reason === 'ExpiredProviderToken') resetApnsJwtCache();
  return { status, reason, remove: status === 410 || REMOVE.has(reason) };
}

// src/integrations/fcm.js — Firebase Cloud Messaging sender for the Android app (migration 920), the counterpart of
// src/integrations/apns.js. HTTP v1 API with a service-account OAuth2 token: an RS256 JWT signed by the service
// account key (src/integrations/fcm-config.js) is exchanged at Google's token endpoint and cached ~50 minutes.
// node:https + node:crypto only; no third party. Tests swap the transport with setFcmTransport() so Google is never
// called. The payload text is already masked by src/crm/push.js payloadFor().
import crypto from 'node:crypto';
import https from 'node:https';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const REMOVE_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

// FCM registration tokens are opaque and case-sensitive: an instance id, a colon, then the token body. Roughly
// 140-250 chars today; the push_devices column holds 512 (migration 920).
export function validFcmToken(t) { return typeof t === 'string' && /^[A-Za-z0-9_\-:.]{80,512}$/.test(t); }

export function buildFcmMessage(token, { title = 'RankHub', body = '', url = '', tag = '' } = {}, { collapseKey = '' } = {}) {
  const safeUrl = typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !/[\\\r\n]/.test(url) ? url.slice(0, 500) : '';
  const data = {};
  if (safeUrl) data.url = safeUrl;
  if (tag) data.tag = clean(tag, 64);
  const android = { priority: 'HIGH', notification: { sound: 'default' } };
  if (collapseKey) android.collapse_key = clean(collapseKey, 64);
  return { message: { token, notification: { title: clean(title, 120) || 'RankHub', body: clean(body, 240) }, data, android } };
}

export function serviceAccountJwt({ clientEmail, privateKeyPem }, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const head = b64u({ alg: 'RS256', typ: 'JWT' });
  const claims = b64u({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64url');
  return `${head}.${claims}.${sig}`;
}

function httpsTransport({ method, url, headers, body }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    let req;
    try {
      req = https.request(url, { method, headers, timeout: 10000 }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (data.length < 8192) data += c; });
        res.on('end', () => { let json = null; try { json = data ? JSON.parse(data) : null; } catch { /* keep text */ } done({ status: Number(res.statusCode) || 0, json, text: clean(data, 200) }); });
      });
    } catch (e) { done({ status: 0, text: clean(e?.message, 120) }); return; }
    req.on('timeout', () => { req.destroy(); done({ status: 0, text: 'timeout' }); });
    req.on('error', (e) => done({ status: 0, text: clean(e?.message, 120) }));
    req.end(body);
  });
}
let transport = httpsTransport;
export function setFcmTransport(fn) { transport = fn || httpsTransport; }

let tokenCache = null;
export function resetFcmTokenCache() { tokenCache = null; }
export async function fcmAccessToken(cfg, now = Date.now()) {
  if (tokenCache && tokenCache.key === cfg.clientEmail && now < tokenCache.until) return tokenCache.token;
  const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAccountJwt(cfg, now) }).toString();
  const r = await transport({ method: 'POST', url: TOKEN_URL, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  const token = r?.json?.access_token;
  if (Number(r?.status) !== 200 || typeof token !== 'string' || !token) throw new Error(`FCM token exchange failed (HTTP ${Number(r?.status) || 0})`);
  const ttl = Math.min(Math.max(Number(r.json.expires_in) || 3600, 60), 3600);
  tokenCache = { key: cfg.clientEmail, token, until: now + (ttl - 60) * 1000 };
  return token;
}

export async function sendFcm({ token } = {}, payload, cfg, { collapseKey = '' } = {}) {
  if (!validFcmToken(token)) return { status: 400, reason: 'InvalidRegistrationToken', remove: true };
  let access;
  try { access = await fcmAccessToken(cfg); } catch (e) { return { status: 0, reason: clean(e?.message, 120), remove: false }; }
  const r = await transport({
    method: 'POST',
    url: `https://fcm.googleapis.com/v1/projects/${cfg.projectId}/messages:send`,
    headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
    body: JSON.stringify(buildFcmMessage(token, payload, { collapseKey })),
  }).catch((e) => ({ status: 0, text: clean(e?.message, 120) }));
  const status = Number(r?.status) || 0;
  const errStatus = String(r?.json?.error?.status || '');
  const errCode = String((r?.json?.error?.details || []).find((d) => d && typeof d.errorCode === 'string')?.errorCode || '');
  const reason = status >= 200 && status < 300 ? '' : (errCode || errStatus || clean(r?.text, 120));
  if (status === 401) resetFcmTokenCache(); // stale access token: the next send exchanges a fresh one
  return { status, reason, remove: status === 404 || errStatus === 'UNREGISTERED' || REMOVE_CODES.has(errCode) };
}

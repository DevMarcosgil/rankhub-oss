// Assets: every deployed website and profile, seeded from data/assets.json, editable by the owner.
// Credential columns hold NAMES only. Status (HTTP status + title) is fetched on demand and cached one day.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { q, one } from '../db.js';
import { getPage, titleOf, pool } from './fetcher.js';

export const TYPES = ['website', 'gbp', 'facebook', 'instagram', 'tiktok', 'linkedin', 'youtube', 'ghl', 'etsy', 'meta-app', 'other'];
export const FLAGS = ['active', 'fenced', 'unresolved', 'retired'];
export const CACHE_SECONDS = 86400;

export function loadSeed(file = path.join(config.root, 'data', 'assets.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** INSERT IGNORE by slug: never overwrites an edit made in the app. Returns the number added. */
export async function seedAssets({ seed = loadSeed() } = {}) {
  let added = 0;
  for (const a of seed.assets) {
    const r = await q('INSERT IGNORE INTO assets (slug, name, type, url, handle, cid, brand, managed_by, credential, platform, note, status_flag, audit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [a.slug, a.name, a.type, a.url || null, a.handle || null, a.cid || null, a.brand || null, a.managed_by || null, a.credential || null, a.platform || null, a.note || null, a.status_flag || 'active', a.audit || null]);
    if (r.affectedRows) added++;
  }
  return added;
}

let seeded = false;
export async function ensureSeeded() {
  if (seeded) return;
  const n = await one('SELECT COUNT(*) AS n FROM assets');
  if (!Number(n?.n)) await seedAssets();
  seeded = true;
}
export function resetSeededFlag() { seeded = false; }

export async function listAssets() {
  await ensureSeeded();
  return q('SELECT * FROM assets ORDER BY FIELD(type, "website", "gbp", "facebook", "instagram", "tiktok", "linkedin", "youtube", "ghl", "etsy", "meta-app", "other"), name');
}
export async function getAsset(idOrSlug) {
  await ensureSeeded();
  return /^\d+$/.test(String(idOrSlug)) ? one('SELECT * FROM assets WHERE id = ?', [Number(idOrSlug)]) : one('SELECT * FROM assets WHERE slug = ?', [String(idOrSlug)]);
}

/** True when the text looks like credential NAMES (ENV_VAR_STYLE tokens and notes), not a value. */
export function credentialNamesOnly(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/\b(?:sk-[A-Za-z0-9]|bearer\s|eyj[A-Za-z0-9]|pit-[0-9a-f]{6}|rh_[A-Za-z0-9]{8}|xox[bp]-|ghp_|AKIA[0-9A-Z]{8})/i.test(s)) return false;
  for (const raw of s.split(/[,;\n]/)) {
    const t = raw.replace(/\([^)]*\)/g, '').trim();
    if (!t) continue;
    for (const w of t.split(/\s+/)) {
      if (/^[A-Z][A-Z0-9_*\/]*$/.test(w)) continue;          // ENV_NAME, ENV_*, NAME/TOKEN
      if (/^[a-z][a-z-]{0,19}$/i.test(w)) continue;           // ordinary short word in a note
      if (/[A-Za-z]/.test(w) && /\d/.test(w) && w.length >= 16) return false; // mixed letters+digits blob: looks like a value
      if (w.length >= 24) return false;
    }
  }
  return true;
}

const slugify = (s) => String(s || '').toLowerCase().replace(/^https?:\/\//, '').replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);

/** Validates and saves (insert when no id). Returns { ok, error?, id? }. */
export async function saveAsset(f, id = null) {
  const name = String(f.name || '').trim().slice(0, 191);
  if (!name) return { ok: false, error: 'Name is required.' };
  const type = TYPES.includes(f.type) ? f.type : 'other';
  const url = String(f.url || '').trim().slice(0, 512);
  if (url && !/^https?:\/\/[^\s]+$/i.test(url)) return { ok: false, error: 'URL must start with http:// or https://.' };
  const credential = String(f.credential || '').trim().slice(0, 512);
  if (!credentialNamesOnly(credential)) return { ok: false, error: 'The credential field takes NAMES only (for example WP_APPPASS_X). It looks like a secret value, so nothing was saved.' };
  const flag = FLAGS.includes(f.status_flag) ? f.status_flag : 'active';
  const cid = String(f.cid || '').replace(/\D/g, '').slice(0, 32) || null;
  const audit = f.audit === 'site' || f.audit === 'gbp' ? f.audit : (type === 'website' && url ? 'site' : type === 'gbp' && cid ? 'gbp' : null);
  const vals = [name, type, url || null, String(f.handle || '').trim().slice(0, 255) || null, cid, String(f.brand || '').trim().slice(0, 191) || null, String(f.managed_by || '').trim().slice(0, 512) || null, credential || null, String(f.platform || '').trim().slice(0, 64) || null, String(f.note || '').trim().slice(0, 2000) || null, flag, audit];
  if (id) {
    const r = await q('UPDATE assets SET name=?, type=?, url=?, handle=?, cid=?, brand=?, managed_by=?, credential=?, platform=?, note=?, status_flag=?, audit=? WHERE id = ?', [...vals, id]);
    return r.affectedRows || (await getAsset(id)) ? { ok: true, id } : { ok: false, error: 'Asset not found.' };
  }
  const slug = slugify(f.slug || url || name) || `asset-${Date.now()}`;
  if (await one('SELECT id FROM assets WHERE slug = ?', [slug])) return { ok: false, error: `An asset with the slug "${slug}" already exists. Edit it instead.` };
  const r = await q('INSERT INTO assets (slug, name, type, url, handle, cid, brand, managed_by, credential, platform, note, status_flag, audit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [slug, ...vals]);
  return { ok: true, id: r.insertId };
}

export async function latestCheck(assetId, kind = 'status') {
  const r = await one('SELECT id, checked_at, result, TIMESTAMPDIFF(SECOND, checked_at, NOW()) AS age FROM asset_checks WHERE asset_id = ? AND kind = ? ORDER BY id DESC LIMIT 1', [assetId, kind]);
  if (!r) return null;
  let result = r.result; if (typeof result === 'string') { try { result = JSON.parse(result); } catch { result = null; } }
  return { id: r.id, checkedAt: r.checked_at, ageSeconds: Number(r.age), result: result || {} };
}
export async function recordCheck(assetId, kind, result) {
  await q('INSERT INTO asset_checks (asset_id, kind, result) VALUES (?, ?, ?)', [assetId, kind, JSON.stringify(result)]);
}

/** Latest check per asset for a kind, as a Map(assetId -> check). */
export async function latestChecks(kind = 'status') {
  const rows = await q('SELECT c.asset_id, c.checked_at, c.result, TIMESTAMPDIFF(SECOND, c.checked_at, NOW()) AS age FROM asset_checks c JOIN (SELECT asset_id, MAX(id) AS mid FROM asset_checks WHERE kind = ? GROUP BY asset_id) m ON m.mid = c.id', [kind]);
  const out = new Map();
  for (const r of rows) { let res = r.result; if (typeof res === 'string') { try { res = JSON.parse(res); } catch { res = {}; } } out.set(r.asset_id, { checkedAt: r.checked_at, ageSeconds: Number(r.age), result: res || {} }); }
  return out;
}

export const canFetch = (a) => a.type === 'website' && a.status_flag !== 'fenced' && a.status_flag !== 'retired' && /^https?:\/\//i.test(a.url || '');

/** One status check (HTTP status + title). Cached one day unless force. Never touches fenced assets. */
export async function checkStatus(asset, { fetch: f, force = false } = {}) {
  if (!canFetch(asset)) return { skipped: true, reason: asset.status_flag === 'fenced' ? 'fenced: no actions' : asset.url ? 'not a website' : 'no URL', cached: false };
  if (!force) {
    const last = await latestCheck(asset.id, 'status');
    if (last && last.ageSeconds < CACHE_SECONDS) return { ...last.result, cached: true, checkedAt: last.checkedAt };
  }
  const page = await getPage(asset.url, { fetch: f, timeoutMs: 9000 });
  const result = { status: page.status, title: page.error ? null : titleOf(page.html), error: page.error, finalUrl: page.finalUrl, ms: page.ms, redirected: page.redirected };
  await recordCheck(asset.id, 'status', result);
  return { ...result, cached: false, checkedAt: new Date() };
}

export async function checkAllStatus(assets, opts = {}) {
  return pool(assets.filter(canFetch), 6, async (a) => ({ id: a.id, result: await checkStatus(a, opts) }));
}

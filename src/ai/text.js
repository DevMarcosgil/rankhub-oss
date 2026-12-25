// AI Employee helpers with no database and no network: chunking, retrieval ranking, HTML to text, the brand check, hand-off
// words, intent parsing and cost maths. Everything here is deterministic so tests can pin it.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

// ---------- chunking ----------
export const CHUNK_TARGET = 900;
export const MAX_SOURCE_CHARS = 200000;

export function normalizeText(raw) {
  return String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

// Splits on blank lines, then packs paragraphs up to the target. A paragraph longer than the target is cut at sentence ends.
export function chunkText(raw, target = CHUNK_TARGET) {
  const text = normalizeText(raw).slice(0, MAX_SOURCE_CHARS);
  if (!text) return [];
  const pieces = [];
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= target) { pieces.push(p); continue; }
    let cur = '';
    for (const s of p.split(/(?<=[.!?])\s+/)) {
      if (s.length > target) { if (cur) { pieces.push(cur); cur = ''; } for (let i = 0; i < s.length; i += target) pieces.push(s.slice(i, i + target)); continue; }
      if (cur && cur.length + s.length + 1 > target) { pieces.push(cur); cur = s; } else cur = cur ? `${cur} ${s}` : s;
    }
    if (cur) pieces.push(cur);
  }
  const out = []; let cur = '';
  for (const p of pieces) {
    if (cur && cur.length + p.length + 2 > target) { out.push(cur); cur = p; } else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

// ---------- retrieval (BM25 over the project's own chunks) ----------
const STOP = new Set('a an and are as at be but by can do does for from had has have how i if in is it its me my of on or our so than that the their them then there these they this to us was we were what when where which who why will with you your'.split(' '));
export function tokenize(s) {
  return String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t)).map((t) => (t.length > 4 && t.endsWith('s') ? t.slice(0, -1) : t));
}
// chunks: [{ id, body, ... }]. Returns the best `limit` with a score, highest first; a chunk with no query term scores 0 and is dropped.
export function rankChunks(query, chunks, { limit = 4, k1 = 1.4, b = 0.75 } = {}) {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !chunks.length) return [];
  const docs = chunks.map((c) => { const t = tokenize(c.body); const tf = new Map(); for (const w of t) tf.set(w, (tf.get(w) || 0) + 1); return { c, tf, len: t.length || 1 }; });
  const avg = docs.reduce((a, d) => a + d.len, 0) / docs.length || 1;
  const df = new Map(); for (const w of q) df.set(w, docs.filter((d) => d.tf.has(w)).length);
  const N = docs.length;
  const scored = docs.map((d) => {
    let score = 0; let matched = 0;
    for (const w of q) {
      const f = d.tf.get(w) || 0; if (!f) continue;
      matched++;
      const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.len / avg))));
    }
    return { ...d.c, score: Math.round(score * 1000) / 1000, coverage: Math.round((matched / q.length) * 100) / 100 };
  }).filter((x) => x.score > 0);
  scored.sort((a, b2) => b2.score - a.score || (a.id > b2.id ? 1 : -1));
  return scored.slice(0, limit);
}
// A question is "answered" when some passage contains at least half of its distinct meaningful words; below that it goes on the
// knowledge-gaps report. The threshold is simple on purpose and the retrieval tester shows each hit's coverage.
export const GAP_COVERAGE = 0.5;
export const isGap = (hits) => !hits.length || Math.max(...hits.map((h) => h.coverage ?? 0)) < GAP_COVERAGE;

// ---------- HTML to text ----------
export function htmlToText(html) {
  let s = String(html ?? '');
  s = s.replace(/<(script|style|noscript|svg|template|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Math.min(Number(n), 0x10ffff)));
  return normalizeText(s.split('\n').map((l) => l.trim()).join('\n'));
}
export function titleOfHtml(html) { const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? '')); return m ? htmlToText(m[1]).slice(0, 160) : ''; }
// Same-host links only, no fragments, no files, de-duplicated, in page order.
export function sameHostLinks(html, baseUrl, limit = 50) {
  const out = []; const seen = new Set(); let base;
  try { base = new URL(baseUrl); } catch { return out; }
  for (const m of String(html ?? '').matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)[^"']*["']/gi)) {
    let u; try { u = new URL(m[1], base); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || u.host !== base.host) continue;
    if (/\.(jpe?g|png|gif|webp|svg|pdf|zip|css|js|ico|mp4|mp3|xml)$/i.test(u.pathname)) continue;
    u.hash = ''; const href = u.toString();
    if (seen.has(href) || href === base.toString()) continue;
    seen.add(href); out.push(href); if (out.length >= limit) break;
  }
  return out;
}

// ---------- brand check ----------
// Standing brand rules (OUTPUT.md): no profanity, religion or politics in anything a customer may read. The word lists are the
// ones prePublishQA uses (data/rules/social-posting-laws.json). A hit holds the text; it is never silently rewritten.
let lists = null;
function brandLists() {
  if (lists) return lists;
  try { lists = JSON.parse(fs.readFileSync(path.join(config.root, 'data', 'rules', 'social-posting-laws.json'), 'utf8')).lists || {}; } catch { lists = {}; }
  return lists;
}
const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function brandHits(text, l = brandLists()) {
  const t = String(text ?? '').toLowerCase(); const hits = [];
  for (const [kind, words] of [['profanity', l.profanity], ['religion', l.religion], ['politics', l.politics]]) {
    for (const w of words || []) {
      const x = String(w).toLowerCase().trim(); if (!x) continue;
      if (new RegExp(`(^|[^a-z0-9])${esc(x)}([^a-z0-9]|$)`, 'i').test(t)) hits.push({ kind, word: x });
    }
  }
  return hits;
}
export const brandOk = (text, l) => brandHits(text, l).length === 0;
export function resetBrandListsForTest() { lists = null; }

// ---------- hand-off words ----------
export const DEFAULT_HANDOFF = ['human', 'real person', 'speak to someone', 'talk to someone', 'manager', 'lawyer', 'attorney', 'sue', 'complaint', 'cancel my', 'refund'];
export const STOP_WORDS = ['stop', 'unsubscribe', 'opt out', 'optout', 'do not text', "don't text", 'do not contact', 'remove me'];
const has = (text, w) => new RegExp(`(^|[^a-z0-9])${esc(w.toLowerCase())}([^a-z0-9]|$)`).test(String(text ?? '').toLowerCase());
export function handoffReason(text, custom = '') {
  const own = String(custom || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const w of STOP_WORDS) if (has(text, w)) return { kind: 'stop', word: w };
  for (const w of [...DEFAULT_HANDOFF, ...own]) if (has(text, w)) return { kind: 'handoff', word: w };
  return null;
}

// ---------- model output parsing ----------
export function parseJsonLoose(text) {
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  for (const c of [fenced?.[1], text]) {
    if (!c) continue;
    const start = Math.min(...['{', '['].map((ch) => { const i = c.indexOf(ch); return i < 0 ? Infinity : i; }));
    if (!Number.isFinite(start)) continue;
    const end = Math.max(c.lastIndexOf('}'), c.lastIndexOf(']'));
    if (end <= start) continue;
    try { return JSON.parse(c.slice(start, end + 1)); } catch { /* next */ }
  }
  return null;
}
// Picks one of `labels` from a model answer: an exact (case-insensitive) match on the first line wins, then a whole-word
// match anywhere; otherwise null so the caller can take its default path.
export function pickLabel(answer, labels) {
  const list = (labels || []).map((l) => String(l).trim()).filter(Boolean);
  const first = String(answer ?? '').trim().split('\n')[0].trim().replace(/^["'`*\s]+|["'`*.\s]+$/g, '').toLowerCase();
  const exact = list.find((l) => l.toLowerCase() === first);
  if (exact) return exact;
  const hit = list.filter((l) => new RegExp(`(^|[^a-z0-9])${esc(l.toLowerCase())}([^a-z0-9]|$)`).test(String(answer ?? '').toLowerCase()));
  return hit.length === 1 ? hit[0] : null;
}

// ---------- money (integer micro-dollars) ----------
// price = USD per million tokens. tokens x price = millionths of a dollar exactly.
export function costMicro(inputTokens, outputTokens, price) {
  if (!price) return null;
  const i = Number(inputTokens); const o = Number(outputTokens);
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return null;
  return Math.round(i * price.input + o * price.output);
}
export const microToCents = (m) => Math.ceil(Number(m || 0) / 10000);
export function withMarkup(micro, bp) { const b = Math.max(0, Math.min(100000, Number(bp) || 0)); return Math.round(Number(micro || 0) * (10000 + b) / 10000); }
export const money = (micro) => `$${(Number(micro || 0) / 1e6).toFixed(4)}`;

// ---------- claims check ----------
// A customer-facing draft may state a dollar amount, a phone number or a web address only if it appears in the text the model
// was given (knowledge passages, the owner's instructions, the customer's own words, the booking link). Anything else is a
// number the model made up, so the draft is held. Returns [] when every one is supported.
export function unsupportedClaims(reply, allowed) {
  const out = []; const text = String(reply ?? ''); const al = String(allowed ?? '').toLowerCase(); const alNoComma = al.replace(/,/g, ''); const alDigits = al.replace(/\D/g, '');
  for (const m of text.matchAll(/\$\s?\d[\d,]*(?:\.\d{1,2})?/g)) { const n = m[0].replace(/[^\d.]/g, ''); if (!alNoComma.includes(n)) out.push({ kind: 'price', text: m[0] }); }
  for (const m of text.matchAll(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)) { const d = m[0].replace(/\D/g, '').slice(-10); if (!alDigits.includes(d)) out.push({ kind: 'phone', text: m[0] }); }
  for (const m of text.matchAll(/https?:\/\/[^\s)]+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|pro|co|us|io|info|biz|app|dev|ky)\b/gi)) {
    const host = m[0].toLowerCase().replace(/[.,;]+$/, '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    if (host && !al.includes(host)) out.push({ kind: 'link', text: m[0] });
  }
  return out;
}

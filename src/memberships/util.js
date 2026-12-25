// src/memberships/util.js - pure helpers for the memberships area (GHL parity wave 2, lane 10). No database, no clock reads
// except where a `now` is passed in, so every rule here has a plain unit test (test/memberships.pure.test.js).
import crypto from 'node:crypto';
import { CrmError } from '../crm/store.js';

export const bad = (message, status = 400) => { throw new CrmError(status, message); };
export const jsonCol = (v, dflt = []) => { if (v == null || v === '') return dflt; try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return dflt; } };
export const clip = (v, max, label = 'Value', { min = 0 } = {}) => {
  if (v == null) v = '';
  if (typeof v !== 'string' && typeof v !== 'number') bad(`${label} must be text`);
  const s = String(v).replace(/\r\n/g, '\n').trim();
  if (s.length < min) bad(`${label} is required`);
  if (s.length > max) bad(`${label} is too long (${max} characters at most)`);
  return s;
};
export const idOf = (v, label = 'Record') => { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) bad(`${label} is invalid`); return n; };
export const optId = (v, label) => (v == null || v === '' ? null : idOf(v, label));
export const flag = (v) => (v === true || v === 1 || v === '1' || v === 'true' || v === 'on' ? 1 : 0);
export const optInt = (v, label, { min = 0, max = 3650 } = {}) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) bad(`${label} must be a whole number from ${min} to ${max}`);
  return n;
};
export function optDay(v, label = 'Date') {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) bad(`${label} must be a real date (YYYY-MM-DD)`);
  return s;
}
// A link a learner's browser will open or frame: https only, no embedded password, no script scheme.
export function httpsUrl(v, label = 'Address', { optional = true } = {}) {
  const s = String(v ?? '').trim();
  if (!s) { if (optional) return null; bad(`${label} is required`); }
  let u;
  try { u = new URL(s); } catch { bad(`${label} must be a full web address starting with https://`); }
  if (u.protocol !== 'https:' || u.username || u.password || s.length > 500) bad(`${label} must be an https:// address`);
  return u.toString();
}
// The access window (GHL parity W8.1 D-A4-117, migration 423): a grant counts only inside its own starts_at and ends_at. NULL on either
// side = no limit on that side. This is checked whether or not the window flag is on, so a window already set keeps applying.
// Every query that asks "does this member hold this offer now" names the mem_access row as `a` and uses this text.
export const LIVE_GRANT = '(a.starts_at IS NULL OR a.starts_at <= NOW(3)) AND (a.ends_at IS NULL OR a.ends_at > NOW(3))';
// Course tags (GHL parity W8.1 D-A4-106): lower case, up to 10 per course, 40 characters each.
export const MAX_TAGS = 10;
export function tagList(v) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(',');
  const out = [];
  for (const item of raw) {
    const s = String(item ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!s) continue;
    if (s.length > 40 || !/^[\p{L}\p{N}][\p{L}\p{N} &+.-]*$/u.test(s)) bad(`Tag "${s.slice(0, 40)}" must start with a letter or number and use letters, numbers, spaces, & + . or -`);
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > MAX_TAGS) bad(`A course takes up to ${MAX_TAGS} tags`);
  return out;
}
export const colorOf = (v, dflt = '#1f3a5f') => { const s = String(v ?? '').trim(); if (!s) return dflt; if (!/^#[0-9a-fA-F]{6}$/.test(s)) bad('Colour must look like #1f3a5f'); return s.toLowerCase(); };
export const enumOf = (v, list, label, dflt) => { const s = String(v ?? '').trim() || dflt; if (!list.includes(s)) bad(`${label} must be one of ${list.join(', ')}`); return s; };

// ---------- drip ----------
// A rule is { days, on }: days after the member got access, or a calendar day (UTC midnight). A lesson inside a section is open
// only when BOTH rules allow it, so the later moment wins. No rule at all = open from the moment of access.
export function dripMoment(rule, grantedAt) {
  const out = [];
  if (rule?.days != null && rule.days !== '') out.push(new Date(new Date(grantedAt).getTime() + Number(rule.days) * 86400000));
  if (rule?.on) out.push(new Date(`${String(rule.on instanceof Date ? rule.on.toISOString() : rule.on).slice(0, 10)}T00:00:00Z`));
  return out;
}
export function availableAt(rules, grantedAt) {
  const all = rules.flatMap((r) => dripMoment(r, grantedAt)).filter((d) => !Number.isNaN(d.getTime()));
  if (!all.length) return new Date(new Date(grantedAt).getTime());
  return new Date(Math.max(...all.map((d) => d.getTime())));
}
export const isOpen = (rules, grantedAt, now = new Date()) => availableAt(rules, grantedAt).getTime() <= new Date(now).getTime();

// ---------- community levels ----------
// Likes earn points; points turn into levels 1 to 9. The thresholds are this product's own design choice, not a copy of anyone's table.
export const LEVEL_POINTS = [0, 5, 15, 30, 50, 80, 120, 170, 230];
export const POINTS = { like_received: 1, post: 2, comment: 1 };
export const levelFor = (points) => { let lv = 1; LEVEL_POINTS.forEach((t, i) => { if (Number(points) >= t) lv = i + 1; }); return lv; };

// ---------- quiz grading ----------
export const QUESTION_TYPES = ['choice', 'multi', 'truefalse'];
export function validateQuestions(raw) {
  const list = typeof raw === 'string' ? (() => { try { return JSON.parse(raw || '[]'); } catch { return bad('Questions must be valid JSON'); } })() : raw;
  if (!Array.isArray(list) || !list.length || list.length > 60) bad('A quiz needs 1 to 60 questions');
  const keys = new Set();
  return list.map((q, i) => {
    if (!q || typeof q !== 'object') bad(`Question ${i + 1} is not valid`);
    const key = String(q.key || `q${i + 1}`);
    if (!/^[a-z][a-z0-9_]{0,29}$/.test(key) || keys.has(key)) bad(`Question ${i + 1} needs its own short identifier`);
    keys.add(key);
    const type = enumOf(q.type, QUESTION_TYPES, `Question ${i + 1} type`, 'choice');
    const label = clip(q.label, 300, `Question ${i + 1}`, { min: 1 });
    const options = type === 'truefalse' ? ['True', 'False'] : (Array.isArray(q.options) ? q.options.map((o) => clip(o, 200, `Question ${i + 1} choice`, { min: 1 })) : []);
    if (type !== 'truefalse' && (options.length < 2 || options.length > 12)) bad(`Question ${i + 1} needs 2 to 12 choices`);
    const correct = [...new Set((Array.isArray(q.correct) ? q.correct : [q.correct]).map(Number))].sort((a, b) => a - b);
    if (!correct.length || correct.some((n) => !Number.isInteger(n) || n < 0 || n >= options.length)) bad(`Question ${i + 1} needs its correct answer marked`);
    if (type !== 'multi' && correct.length !== 1) bad(`Question ${i + 1} has exactly one correct answer`);
    const points = q.points == null || q.points === '' ? 1 : Number(q.points);
    if (!Number.isInteger(points) || points < 1 || points > 100) bad(`Question ${i + 1} points must be 1 to 100`);
    return { key, type, label, options, correct, points };
  });
}
// answers: { [key]: index | [indexes] }. A missing answer is wrong. Returns whole-number percent and per-question marks.
export function gradeQuiz(questions, answers, passPct) {
  const given = answers && typeof answers === 'object' ? answers : {};
  let earned = 0; let total = 0;
  const marks = questions.map((q) => {
    total += q.points;
    const raw = given[q.key];
    const picked = [...new Set((Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw]).map(Number))].filter((n) => Number.isInteger(n)).sort((a, b) => a - b);
    const right = picked.length === q.correct.length && picked.every((n, i) => n === q.correct[i]);
    if (right) earned += q.points;
    return { key: q.key, right };
  });
  const score_pct = total ? Math.round((earned / total) * 100) : 0;
  return { score_pct, earned, total, passed: score_pct >= Number(passPct), marks };
}

// ---------- certificates ----------
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
export function newCredentialCode() {
  const bytes = crypto.randomBytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`.replace(/-/g, '');
}
export const CODE_RE = /^[A-HJ-NP-Z2-9]{16}$/;
export const mergeWords = (text, vars) => String(text ?? '').replace(/\{\{\s*(member|course|date)\s*\}\}/g, (m, k) => String(vars[k] ?? ''));

// ---------- the member login link ----------
export const LINK_RE = /^[a-f0-9]{32}$/;
export const MAX_LINK_DAYS = 180;
export const linkExpiry = (days, now = new Date()) => {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LINK_DAYS) bad(`A login link lives 1 to ${MAX_LINK_DAYS} days`);
  return new Date(new Date(now).getTime() + n * 86400000);
};

// Plain text from staff or members becomes safe paragraphs in the page; the views print it with <%= %>, which escapes it. This only
// trims and caps, so no markup survives anywhere.
export const paragraphs = (text) => String(text ?? '').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);

// ---------- caption tracks (W8.1 D-A4-102, Batch P) ----------
// A caption track is WebVTT text a person pastes or uploads: it must start with the WEBVTT header and carry at least one
// timing line (00:00.000 --> 00:00.000). Anything else is refused at save time, so the member page never serves a broken track.
export const MAX_VTT_CHARS = 200000;
export function validVtt(v) {
  const s = String(v ?? '').replace(/\r\n/g, '\n');
  if (s.length > MAX_VTT_CHARS) bad(`Caption text is too long (${MAX_VTT_CHARS} characters at most)`);
  if (!/^WEBVTT/.test(s.trimStart())) bad('Caption text must be WebVTT (it starts with WEBVTT)');
  if (!/\d{2}:\d{2}(:\d{2})?\.\d{3}\s+-->\s+\d{2}:\d{2}(:\d{2})?\.\d{3}/.test(s)) bad('Caption text needs at least one timing line like 00:00.000 --> 00:05.000');
  return s;
}
export const captionLang = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(s)) bad('Caption language must be a tag such as en or es');
  return s;
};

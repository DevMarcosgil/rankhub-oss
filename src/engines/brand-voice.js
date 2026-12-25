// Brand voice + claims register for the content generators (Batch W, E90; backlog B47, B80). $0: no API.
// - Brand voice: a short saved description per project (projects.settings.brand_voice), used as the tone when
//   the form leaves Tone blank, and sent to the writer on every draft.
// - Claims register: the known-true public facts in data/facts.json (phones, licences, domains). The writer is
//   told to state only those; every draft is then checked, and anything outside the register is flagged for a
//   human before it goes anywhere (the same facts file the social pre-publish gate uses).
import { q, one } from '../db.js';
import { loadFacts, projectDomain, isRoofingProject as roofingProject, projectLicences, projectStatements } from '../harvest/qa.js';

export const VOICE_MAX = 600;

function settingsOf(project) {
  const s = project?.settings;
  if (!s) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s) || {}; } catch { return {}; }
}

export function voiceOf(project) {
  return String(settingsOf(project).brand_voice || '').trim().slice(0, VOICE_MAX);
}

// Read-modify-write of the settings JSON (works on MySQL and MariaDB; no JSON_SET needed).
export async function saveVoice(projectId, voice) {
  const row = await one('SELECT settings FROM projects WHERE id = ?', [projectId]);
  if (!row) return { ok: false, error: 'Project not found.' };
  const s = settingsOf(row);
  const v = String(voice || '').replace(/\s+/g, ' ').trim().slice(0, VOICE_MAX);
  if (v) s.brand_voice = v; else delete s.brand_voice;
  await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify(s), projectId]);
  return { ok: true, voice: v };
}

const digits = (x) => String(x).replace(/\D/g, '');
const fmtPhone = (p) => { const d = digits(p).slice(-10); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : String(p); };

const domainOf = projectDomain;
// A roofing business: projects.settings.industry says so, or the domain or name is about roofs.
export const isRoofingProject = roofingProject;
// BUG-006: the licences a writer may state for this project. A licence must be a typed record (kind set) whose domains
// list this project's domain; a roofing project only gets licences of kind 'roofing'. Anything else (a bare number,
// another brand's licence, a real estate licence on the roofing site) is never offered to the writer.
export function licencesFor(project, facts = loadFacts()) {
  return projectLicences(project, facts);
}
// FACT-KY: typed true statements for this project's trade and state (e.g. Kentucky issues no state roofing licence).
export function statementsFor(project, facts = loadFacts()) {
  return projectStatements(project, facts).map((st) => st.text);
}
const licenceText = (l) => `${l.label || `${l.kind.replace(/_/g, ' ')} licence`} ${l.number}`;

// The facts the writer may state for this project.
export function claimsRegister(project, facts = loadFacts()) {
  const own = domainOf(project);
  const lic = licencesFor(project, facts);
  return {
    phones: facts.phones.map(fmtPhone),
    licences: lic.map((l) => l.number),
    licenceText: lic.map(licenceText),
    statements: statementsFor(project, facts),
    roofing: isRoofingProject(project),
    website: own,
  };
}

export function registerPrompt(reg) {
  const parts = [];
  parts.push(reg.phones.length ? `phone ${reg.phones.join(' or ')}` : 'no phone number (none is on record; do not write one)');
  if (reg.licences.length) parts.push(`${(reg.licenceText || reg.licences).join(', ')} (state it only as exactly that licence, only where a licence is relevant)`);
  if (reg.website) parts.push(`website ${reg.website}`);
  const noLicence = reg.licences.length ? '' : reg.roofing
    ? ' No roofing licence is on record for this business: never write a licence number and never call the business a licensed roofer or roofing contractor.'
    : ' No licence is on record for this business: never write a licence number.';
  const st = (reg.statements || []).length ? ` True statements you may make where relevant, worded accurately: ${reg.statements.join(' ')}` : '';
  return `Claims register: the only contact and credential facts you may state are ${parts.join('; ')}. Never write any other phone number, licence number, street address, price, statistic, year founded, review count, rating or award. If one is needed, write [confirm: ...] instead.${noLicence}${st}`;
}
const LICENCE_RE = /\b(?:licen[sc]e|lic\.?|krec)\s*(?:no\.?|number|#)?\s*(?:is\s*)?:?\s*#?\s*(\d{4,8})\b|\bours is\s*#?\s*(\d{4,8})\b/gi;
const LICENSED_RE = /\blicen[sc]ed\s+(?:roofer|roofing|contractor)|\broofing\s+licen[sc]e\b/i;

const PHONE_RE = /(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g;
const DOMAIN_RE = /\b(?:https?:\/\/)?((?:[a-z0-9-]+\.)+(?:com|net|org|pro|co|us|io|info|services|biz|app|me|ky))\b/gi;
const RISKY = [
  [/\b(?:since|established|founded)\s+(?:in\s+)?(19|20)\d{2}\b/i, 'year founded'],
  [/\b\d{1,3}\+?\s+years?\s+(?:of\s+)?(?:experience|in business|serving)\b/i, 'years in business'],
  [/\b\d+(?:\.\d+)?\s?%/, 'percentage'],
  [/\$\s?\d[\d,]*(?:\.\d+)?/, 'price'],
  [/\b(?:#\s?1|number one|award[- ]winning|best[- ]rated|top[- ]rated)\b/i, 'superlative / award'],
  [/\b\d(?:\.\d)?\s*(?:stars?|-star)\b|\b\d{2,}\s+(?:five-star\s+)?reviews\b/i, 'rating / review count'],
];

// Flags in a generated draft: anything outside the register, plus claim shapes a human must confirm.
export function claimsCheck(text, reg, facts = loadFacts()) {
  const t = String(text || '');
  const flags = [];
  const okPhones = new Set(reg.phones.map((p) => digits(p).slice(-10)));
  PHONE_RE.lastIndex = 0;
  let m;
  while ((m = PHONE_RE.exec(t))) { const d = `${m[1]}${m[2]}${m[3]}`; if (!okPhones.has(d)) flags.push({ kind: 'phone not in register', text: m[0] }); }
  const okDomains = new Set([...facts.domains, reg.website].filter(Boolean));
  for (const d of t.matchAll(DOMAIN_RE)) { const host = d[1].toLowerCase().replace(/^www\./, ''); if (![...okDomains].some((o) => host === o || host.endsWith(`.${o}`))) flags.push({ kind: 'domain not in register', text: host }); }
  for (const [re, kind] of RISKY) { const hit = t.match(re); if (hit) flags.push({ kind: `${kind}: confirm`, text: hit[0] }); }
  // BUG-006: a licence number this project may not state, and a licensed-roofer claim with no roofing licence on record.
  const okLic = new Set((reg.licences || []).map(String));
  for (const m of t.matchAll(LICENCE_RE)) { const n = m[1] || m[2]; if (!okLic.has(n)) flags.push({ kind: 'licence not in register', text: m[0].trim() }); }
  if (reg.roofing && !(reg.licences || []).length) { const hit = t.match(LICENSED_RE); if (hit) flags.push({ kind: 'licence claim: no roofing licence on record', text: hit[0] }); }
  const placeholders = (t.match(/\[confirm:[^\]]*\]/gi) || []).length;
  return { flags, placeholders };
}

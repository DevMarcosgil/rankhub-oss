// Rule-pack loader. The packs are DATA (data/rules/*.json, built by scripts/build-rules.mjs from the
// JARVIS skill files); this module only reads, validates and indexes them. Nothing here scores anything.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export const PACKS = ['seo-checklist-276', 'paige-gbp-60', 'gbp-bible-B1-B8', 'search-essentials', 'social-posting-laws', 'pre-publish-qa'];
const REQUIRED = ['id', 'text', 'source', 'severity', 'automatable'];
const SEVERITIES = new Set(['blocker', 'risk', 'warning', 'info', 'note']);
const MODES = new Set(['crawler', 'gsc', 'dataforseo', 'manual', 'qa', 'db']);

let cache = null;
export const rulesDir = () => path.join(config.root, 'data', 'rules');

/** Validates one pack object; returns a list of problems (empty = valid). */
export function validatePack(pack, name = pack?.pack) {
  const problems = [];
  if (!pack || typeof pack !== 'object') return [`${name}: not an object`];
  if (!Array.isArray(pack.rules) || !pack.rules.length) return [`${name}: no rules`];
  const seen = new Set();
  for (const r of pack.rules) {
    for (const k of REQUIRED) if (r[k] == null || r[k] === '') problems.push(`${name}/${r.id || '?'}: missing ${k}`);
    if (seen.has(r.id)) problems.push(`${name}/${r.id}: duplicate id`);
    seen.add(r.id);
    if (r.severity && !SEVERITIES.has(r.severity)) problems.push(`${name}/${r.id}: bad severity ${r.severity}`);
    const a = r.automatable;
    if (a && (!['yes', 'no'].includes(a.automatable) || !MODES.has(a.mode) || !a.ref)) problems.push(`${name}/${r.id}: bad automatable`);
    if (a?.automatable === 'yes' && !a.check) problems.push(`${name}/${r.id}: automatable yes without a check`);
  }
  return problems;
}

export function loadPack(name, { dir = rulesDir(), fresh = false } = {}) {
  if (!fresh && cache?.dir === dir && cache.packs.has(name)) return cache.packs.get(name);
  const file = path.join(dir, `${name}.json`);
  const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = validatePack(pack, name);
  if (problems.length) throw new Error(`rule pack ${name} is invalid: ${problems.slice(0, 5).join('; ')}`);
  pack.byId = new Map(pack.rules.map((r) => [r.id, r]));
  if (!cache || cache.dir !== dir) cache = { dir, packs: new Map() };
  cache.packs.set(name, pack);
  return pack;
}

export function loadAll(opts) {
  return Object.fromEntries(PACKS.map((n) => [n, loadPack(n, opts)]));
}

export function clearCache() { cache = null; }

/** Human summary used by the Poster rules and Agents pages. */
export function summary(opts) {
  return PACKS.map((n) => {
    const p = loadPack(n, opts);
    const auto = p.rules.filter((r) => r.automatable.automatable === 'yes').length;
    return { pack: n, title: p.title, total: p.rules.length, automatable: auto, manual: p.rules.length - auto, source: p.source_skill, version: p.version, note: p.note };
  });
}

export function rulesByIds(packName, ids, opts) {
  const p = loadPack(packName, opts);
  return ids.map((id) => p.byId.get(id)).filter(Boolean);
}

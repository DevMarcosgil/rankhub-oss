// src/api/changelog.js — CompanyCam completion (2026-11-29): the public developer changelog.
// The repo keeps two changelogs (CHANGELOG.md for the platform, docs/CHANGELOG-field.md for the
// Jobs/field app, the latter already rendered for members at Jobs > What's new). API consumers had
// no public equivalent; GET /api/v1/changelog serves both, parsed into sections + bullets and
// capped so the answer stays small. Parsing is pure and pinned by test/api.changelog.pure.test.js.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

const MAX_SECTIONS = 40;
const MAX_BULLETS = 40;
const MAX_BULLET = 600;

// "## [2026.11.29] - title" / "## November 2026: insurance-class estimates" / "## [Unreleased]"
// -> { version, title, bullets }. Text before the first ## is the file's preamble and is skipped.
export function parseChangelog(md) {
  const sections = [];
  let cur = null;
  for (const line of String(md || '').split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      if (cur) sections.push(cur);
      if (sections.length >= MAX_SECTIONS) { cur = null; break; }
      let raw = h[1].trim();
      if (raw.startsWith('[')) { const end = raw.indexOf(']'); if (end > 0) raw = (raw.slice(1, end) + raw.slice(end + 1)).trim(); }
      const split = raw.split(/\s+[-—]\s+|:\s+/);
      cur = { version: split[0].trim(), title: split.slice(1).join(' - ').trim() || null, bullets: [] };
      continue;
    }
    if (!cur) continue;
    const b = /^[-*]\s+(.+)$/.exec(line);
    if (b && cur.bullets.length < MAX_BULLETS) cur.bullets.push(b[1].trim().slice(0, MAX_BULLET));
  }
  if (cur) sections.push(cur);
  return sections.filter(s => s.bullets.length || s.title);
}

function readSections(rel) {
  try { return parseChangelog(fs.readFileSync(path.join(config.root, rel), 'utf8')); }
  catch { return []; }
}

export function developerChangelog() {
  return {
    platform: readSections('CHANGELOG.md'),
    field: readSections('docs/CHANGELOG-field.md'),
  };
}

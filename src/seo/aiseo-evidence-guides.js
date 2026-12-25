import { civilDay } from './aiseo-citation-backup.js';

export const GUIDE_CHOICES = [
  ['storm', 'Storm archive'],
  ['catalog', 'Workbook catalog guide'],
  ['gorge', 'Gorge experience guide'],
  ['claim', 'Claim documentation workflow'],
];
const groupedKinds = new Set(['catalog', 'gorge']);
const groupsByKind = { catalog:'Grade or skill', gorge:'Season or activity' };
const titleFor = Object.fromEntries(GUIDE_CHOICES);
const clean = (v, max) => typeof v === 'string' && v.length <= max && !/[\p{Cc}\p{Cf}]/u.test(v) ? v.trim() : '';

function citation(value) {
  if (!/^https:\/\/[^/?#@\s]+(?=\/|$)/iu.test(value) || /[?#\\\s]/u.test(value)) return '';
  try {
    const url = new URL(value);
    return url.port ? '' : url.href;
  } catch { return ''; }
}

export function draftEvidenceGuide(fields, today = new Date().toISOString().slice(0, 10)) {
  const { kind, reviewed } = fields;
  const title = clean(fields.title, 120);
  const geography = clean(fields.geography, 120);
  const intro = clean(fields.intro, 600);
  const issues = [];
  const grouped = groupedKinds.has(kind);
  const keys = grouped ? ['title', 'detail', 'source', 'asOf', 'group'] : ['title', 'detail', 'source', 'asOf'];
  let input;
  if (typeof fields.entries === 'string' && Buffer.byteLength(fields.entries, 'utf8') <= 20000) {
    try { input = JSON.parse(fields.entries); } catch { /* validation below */ }
  }
  if (!Object.hasOwn(titleFor, kind) || !title || !geography || reviewed !== '1') {
    issues.push('Select a guide, give it a title and audience or area, and confirm the evidence is approved.');
  }
  if (fields.intro && !intro) issues.push('Use one short, plain-text introduction.');
  if (!Array.isArray(input) || !input.length || input.length > 20) issues.push('Paste a JSON array of 1–20 source records.');
  if (issues.length) return { status:'guide-gaps', issues, copy:'' };

  const seen = new Set();
  const entries = [];
  for (const [index, item] of input.entries()) {
    const row = {
      title:clean(item?.title, 120), detail:clean(item?.detail, 1200), source:citation(clean(item?.source, 1000)),
      asOf:civilDay(item?.asOf), group:grouped ? clean(item?.group, 100) : '',
    };
    const key = row.group.toLowerCase() + '\n' + row.title.toLowerCase() + '\n' + row.asOf;
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(name => !keys.includes(name)) ||
        !row.title || !row.detail || !row.source || !row.asOf || row.asOf > today || (grouped && !row.group) || seen.has(key)) {
      issues.push('Record ' + (index + 1) + ' needs distinct evidence, an actual date and a stable HTTPS source.');
      continue;
    }
    seen.add(key);
    entries.push(row);
  }
  if (issues.length) return { status:'guide-gaps', issues, copy:'' };

  if (kind === 'storm') entries.sort((a, b) => a.asOf.localeCompare(b.asOf));
  if (grouped) entries.sort((a, b) => a.group.localeCompare(b.group) || a.title.localeCompare(b.title));
  const blocks = [title, titleFor[kind] + ' | ' + geography, ...(intro ? [intro] : [])];
  let group = '';
  for (const [index, row] of entries.entries()) {
    if (row.group && group !== row.group) {
      group = row.group;
      blocks.push(groupsByKind[kind] + ': ' + group);
    }
    const lead = kind === 'storm' ? row.asOf + ' — ' : kind === 'claim' ? (index + 1) + '. ' : '';
    blocks.push([lead + row.title, row.detail, 'Source: ' + row.source + ' | ' + row.asOf].join('\n'));
  }
  return {
    status:'guide-ready', copy:blocks.join('\n\n'), issues,
    method:'Organizes the facts and source references you entered without fetching the pages.',
    nextAction: kind === 'claim'
      ? 'Have the owner check each cited step against the current policy, carrier instructions and jurisdiction before publication.'
      : 'Open the source references and check dates, permissions and details before using the draft.',
  };
}

import { civilDay } from './aiseo-citation-backup.js';

const PRIVATE_MARKER = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?1[ .-]?)?\(?[2-9]\d{2}\)?[ .-]?\d{3}[ .-]?\d{4}/iu;
const forbidden = /[\p{Cc}\p{Cf}]/u;
const clean = (value, limit) => typeof value === 'string' && value.length <= limit &&
  !forbidden.test(value) && !PRIVATE_MARKER.test(value) ? value.trim() : '';
const questionKey = value => value.normalize('NFKC').toLowerCase().replace(/[?!¿¡]+/gu, '').replace(/\s+/gu, ' ').trim();

export function rankCustomerQuestions(fields) {
  const { kind, reviewed, excerpts } = fields;
  const source = clean(fields.source, 240);
  const period = clean(fields.period, 120);
  const lines = typeof excerpts === 'string' && Buffer.byteLength(excerpts, 'utf8') <= 24000
    ? excerpts.split(/\r?\n/u).filter(line => line.trim())
    : [];
  const issues = [];
  if (!['review', 'call'].includes(kind) || !source || !period || reviewed !== '1') {
    issues.push('Choose a source, enter its date range, and confirm the excerpts are approved and deidentified.');
  }
  if (!lines.length || lines.length > 50) issues.push('Paste between 1 and 50 one-line excerpts with made-up reference keys.');
  if (issues.length) return { status: 'questions-gaps', issues, copy: '' };

  const sightings = new Map();
  const records = new Set();
  for (const [index, line] of lines.entries()) {
    const [id, value, ...extra] = line.split('\t');
    const excerpt = clean(value, 480);
    if (!/^[a-z0-9_-]{1,48}$/iu.test(id) || records.has(id.toLowerCase()) || extra.length || !excerpt) {
      issues.push('Row ' + (index + 1) + ' needs a unique reference and an excerpt without contact details.');
      continue;
    }
    records.add(id.toLowerCase());
    const phrases = excerpt.split(/(?<=[.!?])\s+/u);
    for (const question of phrases) {
      if (question.length < 4 || question.length > 201 || !question.endsWith('?')) continue;
      const key = questionKey(question);
      const item = sightings.get(key) ?? { question, refs: new Set() };
      item.refs.add(id.toLowerCase());
      sightings.set(key, item);
    }
  }
  if (issues.length) return { status: 'questions-gaps', issues, copy: '' };

  const questions = [...sightings.values()].map(item => ({ question: item.question, records: item.refs.size }))
    .sort((a, b) => b.records - a.records || a.question.localeCompare(b.question)).slice(0, 25);
  const count = records.size;
  const copy = questions.length ? [
    (kind === 'call' ? 'Call excerpts' : 'Review excerpts') + ' | ' + period + ' | ' + count + ' records | ' + source,
    ...questions.map(row => row.question + ' (' + row.records + (row.records === 1 ? ' record)' : ' records)')),
  ].join('\n') : '';
  return { status: questions.length ? 'questions-ready' : 'questions-empty', issues, questions, count, copy,
    method: 'Counts distinct records containing an explicit question ending in a question mark. No semantic grouping or inferred questions.',
    nextAction: questions.length ? 'Check the highest-frequency questions for a documented answer, then add verified answers to the canonical FAQ bank.' :
      'Check that your excerpts contain complete customer questions and include their punctuation.',
  };
}

export const PROOF_FIELDS = [
  ['title', 100], ['town', 80], ['symptom', 240], ['cause', 240], ['repair', 320],
  ['material', 80], ['completed', 10], ['source', 240], ['before', 1000], ['after', 1000],
];

function publicPhoto(value) {
  if (!/^https:\/\/[^/?#@\s]+(?:\/|$)/iu.test(value) || /[?#\\\s]/u.test(value)) return null;
  try {
    const photo = new URL(value);
    return photo.port || photo.pathname === '/' ? null : photo.href;
  } catch { return null; }
}

export function buildProofLibrary(fields, today = new Date().toISOString().slice(0, 10)) {
  const { records, reviewed } = fields;
  const query = clean(fields.query || '', 120);
  let input;
  if (typeof records === 'string' && Buffer.byteLength(records, 'utf8') <= 24000) {
    try { input = JSON.parse(records); } catch { /* show one validation message */ }
  }
  const issues = [];
  if (reviewed !== '1') issues.push('Confirm each case is deidentified and approved for use, including its photos.');
  if (!Array.isArray(input) || !input.length || input.length > 20) issues.push('Paste a JSON array of 1–20 approved case records.');
  if (fields.query && !query) issues.push('Use a short search without personal information.');
  if (issues.length) return { status: 'proof-gaps', issues, copy: '' };

  const cases = [];
  for (const [index, row] of input.entries()) {
    const record = Object.fromEntries(PROOF_FIELDS.map(([key, max]) => [key, clean(row?.[key], max)]));
    const before = publicPhoto(record.before);
    const after = publicPhoto(record.after);
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== PROOF_FIELDS.length ||
        Object.values(record).some(value => !value) || !civilDay(record.completed) || record.completed > today ||
        !before || !after || before === after) {
      issues.push('Case ' + (index + 1) + ' needs the specified fields, a real completion date, and distinct public photo links.');
      continue;
    }
    cases.push(record);
  }
  if (issues.length) return { status: 'proof-gaps', issues, copy: '' };

  const tokens = query.toLowerCase().split(/\s+/gu).filter(Boolean);
  const matches = cases.filter(row => {
    const searchable = [row.title, row.town, row.material, row.symptom, row.cause, row.repair].join(' ').toLowerCase();
    return tokens.every(token => searchable.includes(token));
  }).sort((a, b) => b.completed.localeCompare(a.completed));
  const copy = matches.map(row => [
    row.title + ' | ' + row.town + ' | ' + row.completed,
    'What the homeowner noticed: ' + row.symptom,
    'What the field team found: ' + row.cause,
    'Repair documented: ' + row.repair + ' | Material: ' + row.material,
    'Before: ' + row.before, 'After: ' + row.after, 'Evidence: ' + row.source,
  ].join('\n')).join('\n\n');
  return { status: matches.length ? 'proof-ready' : 'proof-empty', issues, count: cases.length, matches, copy,
    method: 'Filters the submitted records by case text. Uses the photos as references and does not retrieve them.',
    nextAction: matches.length ? 'Choose a case to illustrate the symptom and repair on a relevant page. Review photo consent and verify every field before publishing.' :
      'Broaden the search or use a different approved set of cases.',
  };
}

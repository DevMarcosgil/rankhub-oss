const VERSION = 1;
export const FAQ_BANK_MAX_BYTES = 40_000;
export const FAQ_BANK_MAX_ROWS = 12;
export const FAQ_FIELD_LIMITS = Object.freeze({question:240, answer:1350, evidence:300});

const bytes = (value) => Buffer.byteLength(value, 'utf8');
const exactKeys = (value, fields) => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length === fields.length &&
  fields.every((field) => Object.hasOwn(value, field));

const keyFor = (question) => question.normalize('NFKC').toLowerCase()
  .replace(/[’']/gu, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

function normalizedEntry(entry) {
  if (!exactKeys(entry, Object.keys(FAQ_FIELD_LIMITS))) return null;
  const clean = {};
  for (const [field, limit] of Object.entries(FAQ_FIELD_LIMITS)) {
    const value = entry[field];
    if (typeof value !== 'string' || !value.trim() || bytes(value) > limit ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)) return null;
    clean[field] = value.trim();
  }
  if (!keyFor(clean.question) || /[\r\n]/u.test(clean.question)) return null;
  return clean;
}

const invalid = (message, nextAction) => ({
  status:'faq-invalid', entries:[], issues:[message], nextAction,
});

export function manageFaqBank({ projectId, serialized = '', action = 'review', entry, existingQuestion = '' } = {}) {
  const scopedId = String(projectId ?? '');
  if (!/^\d+$/u.test(scopedId)) return invalid('No valid project selected.', 'Select your project and retry.');
  if (typeof serialized !== 'string' || bytes(serialized) > FAQ_BANK_MAX_BYTES) {
    return invalid('The FAQ bank exceeds its size limit or is not text.', 'Paste a smaller bank for this project.');
  }

  let entries = [];
  if (serialized.trim()) {
    let imported;
    try { imported = JSON.parse(serialized); } catch {
      return invalid('This is not valid FAQ bank JSON.', 'Paste the complete bank copy, including its opening and closing braces.');
    }
    if (!exactKeys(imported, ['version','projectId','entries']) || imported.version !== VERSION ||
        !Array.isArray(imported.entries) || imported.entries.length > FAQ_BANK_MAX_ROWS) {
      return invalid('Unsupported bank format, version, or row count.', 'Use an exported FAQ bank with no more than ' + FAQ_BANK_MAX_ROWS + ' entries.');
    }
    if (imported.projectId !== scopedId) {
      return invalid('This FAQ bank belongs to a different project.', 'Switch to that project or paste this project’s bank.');
    }
    const seen = new Set();
    for (const [index, raw] of imported.entries.entries()) {
      const clean = normalizedEntry(raw);
      if (!clean) return invalid('Incomplete or invalid entry at row ' + (index + 1) + '.', 'Correct the question, verified answer, or evidence reference in your source bank.');
      const key = keyFor(clean.question);
      if (seen.has(key)) return invalid('Duplicate canonical question at row ' + (index + 1) + '.', 'Resolve the duplicate in your source bank before generating any copy.');
      seen.add(key);
      entries.push(clean);
    }
  }

  let issue = '';
  const key = typeof existingQuestion === 'string' ? keyFor(existingQuestion.trim()) : '';
  if (action === 'add' || action === 'replace') {
    const candidate = normalizedEntry(entry);
    const selected = action === 'replace' ? entries.findIndex(row => keyFor(row.question) === key) : -1;
    if (!candidate) issue = 'Enter a real question, its confirmed answer, and the evidence reference.';
    else if (action === 'replace' && selected < 0) issue = 'Enter the existing canonical question to replace.';
    else if (entries.some((row, index) => index !== selected && keyFor(row.question) === keyFor(candidate.question))) {
      issue = 'That canonical question already exists. Review the existing answer and use Replace if the verified facts changed.';
    } else if (action === 'add' && entries.length >= FAQ_BANK_MAX_ROWS) {
      issue = 'This bank is at its ' + FAQ_BANK_MAX_ROWS + '-question limit.';
    } else if (action === 'replace') entries[selected] = candidate;
    else entries.push(candidate);
  } else if (action === 'remove') {
    const selected = entries.findIndex(row => keyFor(row.question) === key);
    if (selected < 0) issue = 'Enter the existing canonical question to remove.';
    else entries.splice(selected, 1);
  } else if (action !== 'review') {
    return invalid('Unknown FAQ bank action.', 'Choose a bank action in the form.');
  }

  const bankJson = JSON.stringify({version:VERSION, projectId:scopedId, entries}, null, 2);
  if (bytes(bankJson) > FAQ_BANK_MAX_BYTES) return invalid('The updated bank exceeds its size limit.', 'Shorten an entry before updating the bank.');

  return {
    status:issue ? 'faq-needs-review' : 'faq-ready', bankJson, entries,
    issues:issue ? [issue] : [],
    drafts: {
      website:entries.map(({question,answer}) => question + '\n' + answer).join('\n\n'),
      GBP:entries.map(({question,answer}) => 'Question: ' + question + '\nAnswer: ' + answer).join('\n\n'),
      video:entries.map(({question,answer}) => 'On-screen question: ' + question + '\nSpoken answer: ' + answer).join('\n\n'),
    },
    method:'Compares exact normalized question text and reuses the entered answer verbatim. It does not decide whether different questions mean the same thing or verify your claims.',
    nextAction:issue ? 'Review the issue before reusing the copy. The original bank was kept.' :
      entries.length ? 'Keep one updated bank copy for this project. Put the canonical answer on the site first, then reuse it unchanged in GBP or a video draft after review.' :
        'Add a real question and verify its answer before reusing it.',
  };
}

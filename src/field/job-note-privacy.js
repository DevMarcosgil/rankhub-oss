import { createHmac } from 'node:crypto';
import { config } from '../config.js';
import { captureRequest, NotesError } from '../integrations/polymath.js';
import { maskMoneyText } from './team.js';

function visibleNote(note, folder) {
  const title = maskMoneyText(note.title);
  const body = maskMoneyText(note.body);
  const tags = note.tags.map(maskMoneyText);
  const locked = [];
  if (title !== note.title) locked.push('title');
  if (body !== note.body) locked.push('body');
  if (tags.some((tag, i) => tag !== note.tags[i])) locked.push('tags');
  // Polymath's revision is a hash of the original Markdown, including any hidden amounts.
  // Give the browser an opaque version that we can match against the current upstream document.
  const revision = createHmac('sha256', config.polymath.token)
    .update(['rankhub-job-note', folder, note.id, note.revision].join('\n')).digest('hex');
  return { ...note, title, body, tags, revision, locked_fields: locked };
}

function searchWords(text) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function pageNumber(value, fallback, min, max) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new NotesError(422, 'Choose a valid page size and starting position.');
  }
  return n;
}

async function searchVisibleNumbers(options) {
  // The upstream index contains unmasked prices. Numeric searches and their totals must depend
  // only on what this login can see, even when earlier pages contain only hidden matches.
  const q = options.query.q;
  if (Array.from(q).length > 256) throw new NotesError(422, 'The note search is too long.');
  const terms = searchWords(q);
  const offset = pageNumber(options.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = pageNumber(options.query.limit, 40, 1, 200);
  const candidates = { ...options.query, q: terms.filter(term => !/\d/.test(term)).join(' '), limit: '40' };
  const notes = [];
  let total = 0, scanned = 0, available = Infinity;
  while (scanned < available) {
    const result = await captureRequest({ ...options, query: { ...candidates, offset: String(scanned) } });
    const batch = result.data.notes;
    available = Math.min(available, result.data.total);
    if (!batch.length) break;
    for (const raw of batch) {
      const note = visibleNote(raw, options.folder);
      const words = searchWords([note.title, note.body, ...note.tags].join(' '));
      if (!terms.every(term => words.some(word => word.startsWith(term)))) continue;
      if (total >= offset && notes.length < limit) notes.push(note);
      total++;
    }
    scanned += batch.length;
  }
  return { status: 200, data: { notes, total } };
}

export async function restrictedJobNotes(options) {
  const { folder, id, method, query, input } = options;
  if (method === 'GET' && !id && typeof query.q === 'string' && /\d/.test(query.q)) {
    return searchVisibleNumbers(options);
  }
  if (method === 'PATCH') {
    if (typeof input?.revision !== 'string' || !input.revision) throw new NotesError(400, 'A note revision is required.');
    const original = (await captureRequest({ folder, vault: options.vault, id, method: 'GET' })).data;
    const visible = visibleNote(original, folder);
    if (input.revision !== visible.revision) throw new NotesError(409, 'This note changed. Reload before editing.');
    if (visible.locked_fields.some(key => Object.hasOwn(input, key))) {
      throw new NotesError(403, 'Your role cannot edit a field containing hidden amounts.');
    }
    // The engine checks the original revision atomically, including edits made after our read.
    options = { ...options, input: { ...input, revision: original.revision } };
  }
  const result = await captureRequest(options);
  if (method === 'GET' && !id) {
    return { ...result, data: { ...result.data, notes: result.data.notes.map(note => visibleNote(note, folder)) } };
  }
  return { ...result, data: visibleNote(result.data, folder) };
}

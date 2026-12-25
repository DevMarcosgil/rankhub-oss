import { config } from '../config.js';

export const MAX_IMPORT_BYTES = 128 * 1024 * 1024;
const QUERY_KEYS = ['q', 'limit', 'offset', 'archived', 'status', 'order', 'created_before'];
const NOTE_FIELDS = new Set(['title', 'body', 'tags', 'links', 'archived', 'pinned', 'status']);
const ID = /^[0-9]{14}-[0-9a-f]{24}$/;
const ATTACHMENT = /^[0-9a-f]{64}\.(?:avif|bmp|gif|jpeg|jpg|png|svg|webp|flac|m4a|mp3|ogg|wav|webm|3gp|mkv|mov|mp4|ogv|pdf)$/;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export class NotesError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}
function endpoint(path) {
  let url;
  try { url = new URL(config.polymath.url); } catch { /* missing or invalid configuration */ }
  const localHttp = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (!localHttp && url.protocol !== 'https:') || url.username || url.password || !config.polymath.token) {
    throw new NotesError(503, 'The Polymath connection needs to be configured.');
  }
  return new URL(path, url.origin);
}

export function polymathConfigured() {
  try { endpoint('/api/capture'); return true; }
  catch (error) {
    if (error instanceof NotesError) return false;
    throw error;
  }
}

function notePayload(method, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new NotesError(400, 'Send a note as JSON.');
  const extra = method === 'PATCH' ? 'revision' : 'request_id';
  if (Object.keys(input).some(k => !NOTE_FIELDS.has(k) && k !== extra)) throw new NotesError(400, 'Unrecognized note field.');
  if (method === 'PATCH' && (typeof input.revision !== 'string' || !input.revision)) {
    throw new NotesError(400, 'A note revision is required to save an edit.');
  }
  return JSON.stringify(input);
}

// Count the stream as well as Content-Length. A chunked upload uses exactly the same limit.
async function* limitedArchive(stream) {
  let received = 0;
  for await (const bytes of stream.iterator({ destroyOnReturn: false })) {
    received += bytes.length;
    if (received > MAX_IMPORT_BYTES) throw new NotesError(413, 'Choose a Keep archive under 128 MiB or split the export.');
    yield bytes;
  }
}

const ERRORS = {
  400: 'Polymath could not read the note or archive.',
  404: 'Note not found.',
  409: 'This note has changed. Reload the saved version before editing again.',
  413: 'The note or archive exceeds the import limit.',
  415: 'Upload a Google Keep Takeout ZIP.',
  422: 'Check the note fields or choose a valid Google Keep Takeout ZIP.',
  429: 'Polymath is busy. Try again shortly.',
};

function downloadName(header, fallback) {
  const encoded = /filename\*=UTF-8''([^;\s]+)/i.exec(header || '');
  let name = /filename="([^"]{1,220})"/i.exec(header || '')?.[1];
  if (encoded) {
    try { name = decodeURIComponent(encoded[1]); } catch { return fallback; }
  }
  if (!name || name.length > 220 || /[\\/:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name)) return fallback;
  return name.toLowerCase().endsWith(fallback.slice(fallback.lastIndexOf('.'))) ? name : fallback;
}

async function attachmentBytes(response) {
  if (!response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
    await response.body?.cancel();
    throw new NotesError(502, 'Polymath did not return an attachment.');
  }
  if (Number(response.headers.get('content-length')) > MAX_ATTACHMENT_BYTES) {
    await response.body.cancel();
    throw new NotesError(413, 'The attachment exceeds 25 MiB.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_ATTACHMENT_BYTES) throw new NotesError(413, 'The attachment exceeds 25 MiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function captureRequest({ vault, folder, id, method, query = {}, input, archive, attachment }) {
  if (id !== undefined && !ID.test(id)) throw new NotesError(404, 'Note not found.');
  if (attachment !== undefined && (!id || !ATTACHMENT.test(attachment))) throw new NotesError(404, 'Attachment not found.');
  let suffix = archive ? '/import-keep' : id ? '/' + id : '';
  if (attachment) suffix += '/attachments/' + attachment;
  const url = endpoint('/api/capture' + suffix);
  url.searchParams.set('folder', folder);
  if (method === 'GET' && !id) {
    for (const key of QUERY_KEYS) {
      if (typeof query[key] === 'string') url.searchParams.set(key, query[key]);
    }
  }
  const headers = { authorization: 'Bearer ' + config.polymath.token, 'x-polymath-vault': vault, accept: 'application/json' };
  if (attachment) headers.accept = 'application/octet-stream';
  const options = { method, headers, redirect: 'error', signal: AbortSignal.timeout(archive ? 600000 : 30000) };
  if (archive) {
    headers['content-type'] = 'application/zip';
    options.body = limitedArchive(archive);
    options.duplex = 'half';
  } else if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    options.body = notePayload(method, input);
  }
  try {
    const response = await fetch(url, options);
    if (!response.ok) {
      // Validation details can contain entire note bodies. Never reflect raw provider errors.
      const error = await response.json().catch(() => null);
      if (error?.detail === 'unknown vault' || response.status === 401 || response.status === 403) {
        throw new NotesError(503, 'The Polymath connection or notes vault needs attention.');
      }
      const message = ERRORS[response.status];
      throw new NotesError(message ? response.status : 502, message || 'Polymath could not complete this request.');
    }
    if (attachment) return {
      data: await attachmentBytes(response), filename: downloadName(response.headers.get('content-disposition'), attachment),
    };
    return { status: response.status, data: await response.json() };
  } catch (err) {
    if (err instanceof NotesError) throw err;
    if (err.cause instanceof NotesError) throw err.cause;
    throw new NotesError(options.signal.aborted ? 504 : 502, 'Could not reach Polymath. Your changes may still be pending.');
  }
}

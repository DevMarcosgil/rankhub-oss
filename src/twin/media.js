import { seal, unseal } from '../vault.js';
import { fail } from '../crm/store.js';

const MiB = 1024 * 1024;
const CHUNK = MiB / 2;
const sizes = { clip: 12, extra: 12, voice: 5, movie: 16, short: 10, poster: 2 };
const mimeOf = (kind, data) => {
  if (!Buffer.isBuffer(data) || data.length < 12) fail(400, 'Choose a valid file for ' + kind + '.');
  if (data.length > sizes[kind] * MiB) fail(413, 'The ' + kind + ' file exceeds ' + sizes[kind] + ' MB.');
  const tag = (offset, name) => data.toString('latin1', offset, offset + name.length) === name;
  if (kind === 'voice') {
    if (tag(0, 'RIFF') && tag(8, 'WAVE')) return 'audio/wav';
    if (tag(0, 'ID3') || (data[0] === 255 && (data[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (tag(4, 'ftypM4A ')) return 'audio/mp4';
    fail(400, 'Use a WAV, MP3 or M4A voice sample.');
  }
  if (kind === 'poster') {
    if (tag(0, '\xff\xd8\xff')) return 'image/jpeg';
    if (tag(0, '\x89PNG\r\n\x1a\n')) return 'image/png';
    fail(400, 'Use a JPEG or PNG thumbnail.');
  }
  if (tag(4, 'ftyp') && /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(data.toString('latin1', 8, 12))) return 'video/mp4';
  if ((kind === 'clip' || kind === 'extra') && tag(4, 'ftypqt  ')) return 'video/quicktime';
  fail(400, 'Choose an MP4 video.');
};

export async function readUpload(req) {
  if (!req.isMultipart()) fail(400, 'Choose your files first.');
  const body = Object.create(null);
  const limits = { files: 3, fields: 6, parts: 9, fileSize: 16 * MiB, fieldSize: 250 };
  for await (const part of req.parts({ limits })) {
    const key = part.fieldname;
    if (Object.hasOwn(body, key)) fail(400, 'Duplicate form value.');
    if (part.type === 'file') {
      if (!Object.hasOwn(sizes, key)) fail(400, 'Unexpected file.');
      const data = await part.toBuffer();
      if (part.file.truncated) fail(413, 'File too large.');
      if (key === 'extra' && data.length === 0) continue;
      body[key] = data;
    } else {
      if (!['action', 'id', 'revision', 'consent', '_csrf'].includes(key) || part.valueTruncated) fail(400, 'Unexpected form value.');
      body[key] = part.value;
    }
  }
  return body;
}

function binding(ids, profile, film, kind, index, mime, size) {
  return ['twin-v1', ...ids, profile, film, kind, index, mime, size].join(':');
}

export async function storeFiles(db, ids, profile, film, files) {
  const kinds = film ? ['movie', 'short', 'poster'] : ['clip', 'voice', ...(files.extra ? ['extra'] : [])];
  const inputs = kinds.map(kind => ({ kind, mime: mimeOf(kind, files[kind]), data: files[kind] }));
  // Project row is already locked by the studio transaction. Count each asset once.
  const { used } = await db.get(`SELECT COALESCE(SUM(size_bytes),0) AS used FROM twin_media
    WHERE workspace_id=? AND project_id=? AND owner_id=? AND chunk_no=0`, ids);
  if (Number(used) + inputs.reduce((n, input) => n + input.data.length, 0) > 512 * MiB) {
    fail(413, 'This studio has reached its 512 MB media limit. Download and remove old videos first.');
  }
  for (const { kind, mime, data } of inputs) {
    for (let offset = 0, i = 0; offset < data.length; offset += CHUNK, i++) {
      const bytes = data.subarray(offset, offset + CHUNK).toString('base64');
      const encrypted = seal(bytes, binding(ids, profile, film, kind, i, mime, data.length));
      await db.run(`INSERT INTO twin_media
        (workspace_id,project_id,owner_id,profile_id,film_id,kind,chunk_no,mime,size_bytes,ciphertext)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, [...ids, profile, film, kind, i, mime, data.length, JSON.stringify(encrypted)]);
    }
  }
}

// Limit range reads to the encrypted chunks needed by the mobile video player.
// There is deliberately no download or preview path for enrollment samples.
export async function streamAsset(db, ids, film, req, reply) {
  const kind = req.params.asset;
  if (!['movie', 'short', 'poster'].includes(kind)) fail(404, 'Asset not found.');
  const download = req.query.download === '1';
  if (download && film.status !== 'approved') fail(409, 'Approve the full package before downloading it.');
  if (!['review', 'approved'].includes(film.status)) fail(404, 'Asset not found.');
  const keys = [...ids, film.id, kind];
  const row = await db.get(`SELECT mime,size_bytes FROM twin_media
    WHERE workspace_id=? AND project_id=? AND owner_id=? AND film_id=? AND kind=? AND chunk_no=0`, keys);
  if (!row) fail(404, 'Asset not found.');
  const { mime, size_bytes: size } = row;
  const extension = { 'video/mp4': 'mp4', 'image/jpeg': 'jpg', 'image/png': 'png' }[mime];
  if (!extension) fail(404, 'Asset not found.');
  let start = 0, end = size - 1;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      start = m[1] ? Number(m[1]) : Math.max(size - Number(m[2]), 0);
      if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
    }
    if (!m || start > end) return reply.code(416).header('Content-Range', 'bytes */' + size).send();
    reply.code(206).header('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  }
  const first = Math.floor(start / CHUNK);
  const chunks = await db.all(`SELECT chunk_no,ciphertext FROM twin_media WHERE workspace_id=? AND project_id=?
    AND owner_id=? AND film_id=? AND kind=? AND chunk_no BETWEEN ? AND ? ORDER BY chunk_no`,
  [...keys, first, Math.floor(end / CHUNK)]);
  const data = Buffer.concat(chunks.map(chunk => Buffer.from(unseal(chunk.ciphertext,
    binding(ids, film.profile_id || 0, film.id, kind, chunk.chunk_no, mime, size)), 'base64')));
  const bytes = data.subarray(start - first * CHUNK, end - first * CHUNK + 1);
  if (bytes.length !== end - start + 1) fail(500, 'Incomplete media.');
  reply.type(mime).header('Accept-Ranges', 'bytes').header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Disposition', (download ? 'attachment' : 'inline') + '; filename="twin-' + film.id + '-' + kind + '.' + extension + '"');
  return reply.send(bytes);
}

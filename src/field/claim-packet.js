import { one } from '../db.js';
import { fieldEstimateBrand } from '../crm/doc-brand.js';
import { drainRequest } from './files.js';
import { canRead, documentBytes, listDocuments } from './documents.js';
import { jobPhotos } from './estimate-packet.js';
import { estimatePdfFile, readEstimate } from './estimating.js';
import { readThumb } from './photos.js';
import { countClaimPages, rasterClaimPage } from './plan-raster-thread.js';
import { claimPacketPdf, CLAIM_PACKET_LIMITS as limits, packetError, selectedIds } from './claim-packet-pdf.js';

const scopeArgs = (s, row) => [row.job_id, s.workspaceId, s.projectId];
const isPdf = d => d.mime === 'application/pdf' && Number(d.size_bytes) <= limits.fileBytes;
const unavailable = () => packetError('A selected job file is no longer available. Reload the packet builder and check your selections.', 404);

export async function claimPacketChoices(scope, row, canViewDocuments) {
  const [photos, documents, job] = await Promise.all([
    jobPhotos(scope, row.id),
    canViewDocuments ? listDocuments(scope, { job_id: row.job_id }) : [],
    one('SELECT id, job_code, address FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', scopeArgs(scope, row)),
  ]);
  if (!job) throw unavailable();
  return { photos, documents: documents.filter(isPdf), job, unsupported: documents.filter(d => !isPdf(d)).length };
}

export async function readClaimPacketParts(req) {
  if (!req.isMultipart?.()) throw packetError('Use the packet builder to submit your files.', 415);
  const parts = req.parts({ limits: { files: limits.uploads, fields: limits.photos + limits.documents + 1, fieldSize: 100, fileSize: limits.fileBytes + 1 } });
  const photo = [], document = [], uploads = [];
  let bytes = 0, current;
  try {
    for await (const part of parts) {
      current = part;
      if (part.type !== 'file') {
        if (part.valueTruncated || part.fieldnameTruncated) throw packetError('The packet selection was too long.');
        if (part.fieldname === 'photo') photo.push(part.value);
        else if (part.fieldname === 'document') document.push(part.value);
        else if (part.fieldname !== '_csrf') throw packetError('Unexpected packet field.');
        continue;
      }
      if (part.fieldname !== 'attachment') throw packetError('Unexpected packet file.');
      const name = String(part.filename || '').split(/[\\/]/).pop().slice(0, 180);
      const chunks = []; let fileBytes = 0;
      for await (const chunk of part.file) {
        if ((fileBytes += chunk.length) > limits.fileBytes || (bytes += chunk.length) > limits.inputBytes) throw packetError('The selected uploads exceed the packet size limits.', 413);
        chunks.push(chunk);
      }
      if (part.file.truncated) throw packetError('A PDF is over the 8 MB per-file limit.', 413);
      if (!fileBytes && !name) continue;
      if (!/\.pdf$/i.test(name) || !fileBytes) throw packetError('Supporting files must be non-empty PDFs.');
      uploads.push({ name, bytes: Buffer.concat(chunks, fileBytes) });
    }
  } catch (error) {
    current?.file?.resume();
    drainRequest(req);
    if (error.claimPacket) throw error;
    throw packetError('Could not read the attachments. Check the file count and size limits.', error.statusCode === 413 ? 413 : 400);
  }
  return { photoIds: selectedIds(photo, limits.photos), documentIds: selectedIds(document, limits.documents), uploads };
}

export async function buildClaimPacket(scope, row, selection, canViewDocuments) {
  const { photoIds, documentIds, uploads } = selection;
  if ((documentIds.length || uploads.length) && !canViewDocuments) throw packetError('You do not have access to job documents.', 403);
  if (documentIds.length + uploads.length > limits.documents) throw packetError(`Include at most ${limits.documents} supporting PDFs.`);
  const documents = [];
  let total = uploads.reduce((n, file) => n + file.bytes.length, 0);
  // Freshly scope every submitted ID. The GET options are never a substitute for access checks.
  for (const id of documentIds) {
    const record = await one('SELECT * FROM field_documents WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL',
      [id, ...scopeArgs(scope, row)]);
    if (!record || !canRead(scope, record)) throw unavailable();
    if (!isPdf(record) || total + Number(record.size_bytes) > limits.inputBytes) throw packetError('A selected PDF exceeds the file size limits.', 413);
    const bytes = await documentBytes(record).catch(() => null);
    if (!bytes) throw packetError(`"${record.name}" is unavailable. No packet was produced.`, 404);
    total += bytes.length;
    if (bytes.length > limits.fileBytes || total > limits.inputBytes) throw packetError('The selected documents exceed the packet size limits.', 413);
    documents.push({ name: record.name, bytes });
  }
  const photos = [];
  const photoWhere = "id=? AND job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND kind='photo'";
  for (const id of photoIds) {
    const args = [id, ...scopeArgs(scope, row)];
    const p = await one(`SELECT id, caption, stage, taken_at FROM field_photos WHERE ${photoWhere}`, args);
    if (!p) throw unavailable();
    const thumb = await readThumb(scope, id, { annotated: true }).catch(() => null);
    if (!await one(`SELECT id FROM field_photos WHERE ${photoWhere}`, args)) throw unavailable();
    if (!thumb) throw packetError(`Photo ${photoIds.indexOf(id) + 1} could not be loaded. Remove it or replace it.`, 404);
    photos.push({ ...p, jpeg: thumb.buffer });
  }
  const [estimate, pdf, brand] = await Promise.all([
    readEstimate(scope, row.id),
    estimatePdfFile(scope, row.id),
    fieldEstimateBrand(scope, row.job_id),
  ]);
  if (Number(estimate.estimate.revision) !== Number(row.revision)) throw packetError('The estimate changed. Reload the packet builder and try again.', 409);
  const result = await claimPacketPdf({
    estimatePdf: pdf.bytes, brand, job: estimate.job || {}, insurance: estimate.insurance, estimate: estimate.estimate,
    photos, documents: [...documents, ...uploads], countPages: countClaimPages, raster: rasterClaimPage,
  });
  const current = await one('SELECT revision FROM field_estimates WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [row.id, ...scopeArgs(scope, row)]);
  if (!current || Number(current.revision) !== Number(row.revision)) throw packetError('The estimate changed. Reload the packet builder and try again.', 409);
  return result;
}

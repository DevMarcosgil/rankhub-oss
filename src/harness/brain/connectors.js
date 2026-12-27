// Brain source connectors (Harness Wave 6, spec §3.9). One adapter interface for every
// source type — listFiles(source) → file metadata, fetchFile(source, externalId) → the
// file's extractable content — so the ingest pipeline never knows which source it is
// draining. Adapters:
//   google_drive    — the real Drive adapter: the workspace's own Google connection
//                     (src/integrations/google.js — the owner performed that OAuth
//                     consent as a web action; this adapter only ever reads, and only
//                     inside the source's approved folder scope).
//   upload          — direct uploads: the files ride the source's scope record (the
//                     owner supplied them through the Brain screens / tool payload).
//   rankhub_records — RankHub's own records as a source: CRM documents of the project.
//   video           — a video source: fetch returns transcript segments with timestamp
//                     ranges via the media adapter (learn.js); the pipeline chunks by
//                     segment, never by raw file.
//   fixture (tests) — createFixtureAdapter: the same interface over an in-memory store,
//                     so the whole pipeline is proven without a live Drive account.
import { q } from '../../db.js';
import { conversionKind } from './convert.js';

const adapters = new Map();
export function registerAdapter(type, adapter) {
  if (adapter == null) adapters.delete(String(type));
  else adapters.set(String(type), adapter);
}
export function getAdapter(type) { return adapters.get(String(type)) || null; }
export function adapterTypes() { return [...adapters.keys()]; }

// The fixture adapter: a mutable store of files, exactly the shape a Drive folder
// presents. Tests mutate store entries (change text/modified_at, delete) to prove
// dedupe/versioning/sync behaviour against the real pipeline.
export function createFixtureAdapter(files = []) {
  const store = files.map((f) => ({ ...f }));
  return {
    store,
    async listFiles() {
      return store.map(({ text, buffer, ...meta }) => ({
        ...meta,
        bytes: meta.bytes ?? (buffer ? buffer.length : Buffer.byteLength(String(text || ''))),
      }));
    },
    async fetchFile(source, externalId) {
      const f = store.find((x) => String(x.external_id) === String(externalId));
      if (!f) throw Object.assign(new Error(`fixture file ${externalId} not found`), { code: 'source_file_missing' });
      return { ...f };
    },
  };
}

// ---------------------------------------------------------------- Google Drive
// Read-only by construction: files.list + files.get/export only, inside the approved
// folder scope. The access token comes from the workspace's existing Google connector
// (owner-consented); a workspace without one surfaces needs_connect, never a workaround.
const driveAdapter = {
  async token(workspaceId) {
    const google = await import('../../integrations/google.js');
    const token = await google.accessToken(Number(workspaceId)).catch(() => null);
    if (!token) throw Object.assign(new Error('the workspace has no connected Google account — the owner connects it in Settings first (an owner web action)'), { code: 'needs_connect' });
    return token;
  },
  async listFiles(source) {
    const token = await this.token(source.workspace_id);
    const folders = Array.isArray(source.scope?.folders) && source.scope.folders.length ? source.scope.folders : ['root'];
    const out = [];
    for (const folder of folders) {
      const params = new URLSearchParams({
        q: `'${String(folder).replace(/'/g, '')}' in parents and trashed = false`,
        fields: 'files(id,name,mimeType,modifiedTime,size)',
        pageSize: '200',
      });
      const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw Object.assign(new Error(`Drive list failed (${res.status})`), { code: 'drive_list_failed' });
      const body = await res.json();
      for (const f of body.files || []) {
        out.push({
          external_id: f.id, title: f.name, mime: f.mimeType,
          modified_at: f.modifiedTime, bytes: Number(f.size || 0),
          collection: source.scope?.collection || 'knowledge',
        });
      }
    }
    return out;
  },
  async fetchFile(source, externalId) {
    const token = await this.token(source.workspace_id);
    const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(externalId)}?fields=id,name,mimeType,modifiedTime,size`, { headers: { Authorization: `Bearer ${token}` } });
    if (!metaRes.ok) throw Object.assign(new Error(`Drive file ${externalId} not found`), { code: 'source_file_missing' });
    const meta = await metaRes.json();
    const isGoogleDoc = String(meta.mimeType || '').startsWith('application/vnd.google-apps.');
    const url = isGoogleDoc
      ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(externalId)}/export?mimeType=text/plain`
      : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(externalId)}?alt=media`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw Object.assign(new Error(`Drive download failed (${res.status})`), { code: 'drive_fetch_failed' });
    // Conversion scope (PDF/DOCX/XLSX/PPTX, convert.js): hand the ingest
    // pipeline the raw buffer + needsConversion so the conversion stage can
    // run BEFORE chunk/index/meter. `text` still carries the legacy lossy
    // UTF-8 decode of the same bytes — with the conversion flag off, ingest
    // uses it and behavior is byte-identical to before this stage existed.
    if (!isGoogleDoc && conversionKind({ mime: meta.mimeType, title: meta.name })) {
      const buffer = Buffer.from(await res.arrayBuffer());
      return {
        external_id: meta.id, title: meta.name, mime: meta.mimeType,
        modified_at: meta.modifiedTime, bytes: Number(meta.size || buffer.length),
        collection: source.scope?.collection || 'knowledge',
        text: buffer.toString('utf8'), buffer, needsConversion: true,
      };
    }
    const text = await res.text();
    return {
      external_id: meta.id, title: meta.name, mime: meta.mimeType,
      modified_at: meta.modifiedTime, bytes: Number(meta.size || Buffer.byteLength(text)),
      collection: source.scope?.collection || 'knowledge', text,
    };
  },
};
registerAdapter('google_drive', driveAdapter);

// ---------------------------------------------------------------- uploads
// Direct uploads: the owner supplied the files when connecting the source (the Brain
// screens' upload form / the tool payload); they live on the source's scope record and
// are served through the same interface — no second file store.
const uploadAdapter = {
  filesOf(source) { return Array.isArray(source.scope?.uploads) ? source.scope.uploads : []; },
  async listFiles(source) {
    return this.filesOf(source).map(({ text, content_base64, ...meta }) => ({
      ...meta,
      bytes: meta.bytes ?? (text ? Buffer.byteLength(String(text)) : (content_base64 ? Buffer.from(String(content_base64), 'base64').length : 0)),
    }));
  },
  async fetchFile(source, externalId) {
    const f = this.filesOf(source).find((x) => String(x.external_id) === String(externalId));
    if (!f) throw Object.assign(new Error(`upload ${externalId} not found on this source`), { code: 'source_file_missing' });
    const { content_base64, ...rest } = f;
    // An upload that arrived as bytes (content_base64) with no caller-extracted
    // text routes through the conversion stage exactly like a Drive binary:
    // buffer + needsConversion, with the legacy lossy decode kept as `text`
    // for the flag-off path. An upload WITH caller text is untouched — the
    // caller's extraction wins, conversion never overrides it.
    if (content_base64 && !f.text) {
      const buffer = Buffer.from(String(content_base64), 'base64');
      return { ...rest, text: buffer.toString('utf8'), buffer, needsConversion: true };
    }
    return { ...rest };
  },
};
registerAdapter('upload', uploadAdapter);

// ---------------------------------------------------------------- RankHub records
// The business's own records as a source: CRM documents (estimates, invoices, notes)
// of the source's project, read live at ingest time. Snapshot/sync semantics ride the
// document rows' updated_at as the source modified-at.
const recordsAdapter = {
  async rows(source) {
    return q(`SELECT id, kind, number, title, status, notes, total_cents, updated_at FROM crm_documents
      WHERE workspace_id = ? AND project_id <=> ? ORDER BY id`, [Number(source.workspace_id), source.project_id ?? null]);
  },
  textOf(r) {
    return [r.title || `${r.kind} ${r.number || ''}`.trim(),
      `Kind: ${r.kind}${r.number ? ` ${r.number}` : ''} · Status: ${r.status} · Total: $${(Number(r.total_cents || 0) / 100).toFixed(2)}`,
      r.notes || ''].filter(Boolean).join('\n');
  },
  async listFiles(source) {
    const rows = await this.rows(source);
    return rows.map((r) => ({
      external_id: `crm_document:${r.id}`, title: r.title || `${r.kind} ${r.number || ''}`.trim(),
      mime: 'text/plain', modified_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      bytes: Buffer.byteLength(this.textOf(r)), collection: 'reference',
    }));
  },
  async fetchFile(source, externalId) {
    const id = Number(String(externalId).split(':').pop());
    const rows = await this.rows(source);
    const r = rows.find((x) => Number(x.id) === id);
    if (!r) throw Object.assign(new Error(`record ${externalId} not found`), { code: 'source_file_missing' });
    return {
      external_id: String(externalId), title: r.title || `${r.kind} ${r.number || ''}`.trim(),
      mime: 'text/plain', modified_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      collection: 'reference', text: this.textOf(r),
    };
  },
};
registerAdapter('rankhub_records', recordsAdapter);

// ---------------------------------------------------------------- video
// A video source's files are transcripts, not binaries: the media adapter (learn.js)
// turns a video reference into segments; the pipeline stores the transcript as the
// document body and the segments as its chunks (timestamp-range locators).
const videoAdapter = {
  async listFiles(source) {
    const videos = Array.isArray(source.scope?.videos) ? source.scope.videos : [];
    return videos.map((v) => ({
      external_id: v.external_id || v.video_ref, title: v.title || 'Video',
      mime: 'video/*', modified_at: v.modified_at || null, bytes: 0, collection: 'knowledge', video_ref: v.video_ref || v.external_id,
    }));
  },
  async fetchFile(source, externalId) {
    const videos = Array.isArray(source.scope?.videos) ? source.scope.videos : [];
    const v = videos.find((x) => String(x.external_id || x.video_ref) === String(externalId));
    if (!v) throw Object.assign(new Error(`video ${externalId} not found on this source`), { code: 'source_file_missing' });
    const { transcribeVideo } = await import('./learn.js');
    const media = await transcribeVideo(v.video_ref || v.external_id);
    const text = media.segments.map((s) => s.text).join('\n');
    return {
      external_id: String(externalId), title: v.title || 'Video', mime: 'video/*',
      modified_at: v.modified_at || null, collection: 'knowledge', text,
      segments: media.segments, key_frames: media.key_frames || [],
    };
  },
};
registerAdapter('video', videoAdapter);

// public/photo-queue.js — the iPhone app's photo queue (iOS spec §5, Ruling R12). Each capture is written to the app's
// data directory FIRST, then listed in a small JSON index, then uploaded to /api/v1/field/photos/upload with the device
// token and a client_uuid (the server is idempotent on it, so a retry after a lost response is never a second photo).
// Pure: storage, files and upload are injected (tests use memory + a real server; the app uses capacitorDeps()).
const REJECT = new Set([400, 403, 404, 413, 415, 422]);
// crypto.randomUUID needs a secure context; the bundled page runs on capacitor://localhost, so fall back to
// getRandomValues (available everywhere) formatted as a v4 UUID.
function defaultUuid() {
  if (typeof crypto.randomUUID === 'function') { try { return crypto.randomUUID(); } catch { /* not a secure context */ } }
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function queueStatus(items, empty = 'All photos uploaded') {
  const refused = items.filter(item => item.state === 'rejected').length;
  const waiting = items.length - refused;
  return [waiting && `${waiting} waiting to upload`, refused && `${refused} refused by the server and kept on this device`].filter(Boolean).join('. ') || empty;
}

export function createQueue({ store, files, upload, uuid = defaultUuid, now = () => new Date().toISOString() }) {
  let running = null;
  let writing = Promise.resolve();
  const read = async () => (await store.load()) || [];
  const items = async () => { await writing; return read(); };
  // Uploads can take minutes. Serialize index writes only, so new shots can be saved immediately.
  function update(change) {
    const save = writing.then(async () => store.save(change(await read())));
    writing = save.catch(() => {});
    return save;
  }
  async function add({ base64, mime = 'image/jpeg', projectId, jobId = '', checklistItemId = '', stage = '', caption = '', captionSource = '', lat = null, lng = null, accuracy = null }) {
    const client_uuid = uuid();
    const takenAt = now();
    const filePath = await files.write(`q-${client_uuid}.${mime === 'image/png' ? 'png' : 'jpg'}`, base64);
    const item = { client_uuid, path: filePath, mime, projectId: String(projectId || ''), jobId: String(jobId || ''), checklistItemId: String(checklistItemId || ''), stage, caption, captionSource, lat, lng, accuracy, takenAt, state: 'queued', tries: 0, error: '' };
    await update(list => [...list, item]);
    return item;
  }
  async function run() {
    const out = { sent: 0, kept: 0, rejected: 0, stopped: false };
    const attempted = new Set();
    while (!out.stopped) {
      const batch = (await items()).filter(item => item.state !== 'rejected' && !attempted.has(item.client_uuid));
      if (!batch.length) break;
      for (const item of batch) {
        const id = item.client_uuid;
        attempted.add(id);
        const response = await upload(item).catch(() => ({ status: 0 }));
        const code = Number(response?.status) || 0;
        if (code === 401) { out.stopped = true; break; }
        if (code >= 200 && code < 300) {
          await update(list => list.filter(entry => entry.client_uuid !== id));
          await files.remove(item.path).catch(() => {});
          out.sent++;
        } else {
          const refused = REJECT.has(code);
          if (refused) out.rejected++;
          const changes = refused ? { state: 'rejected', error: String(response?.message || `HTTP ${code}`).slice(0, 200) } : { tries: item.tries + 1 };
          await update(list => list.map(entry => entry.client_uuid === id ? { ...entry, ...changes } : entry));
        }
      }
    }
    out.kept = (await items()).filter(item => item.state !== 'rejected').length;
    return out;
  }
  return {
    add, items,
    pending: async () => (await items()).filter(item => item.state === 'queued').length,
    flush: () => (running = running || run().finally(() => { running = null; })),
  };
}

// The app wiring: Filesystem (DATA dir) for the files and the index, FileTransfer for the multipart upload.
// @capacitor/file-transfer 2.0.6 resolves with { responseCode: string, response } on success and rejects with
// { code, httpStatus?, body? } on a non-2xx answer or a network failure; both become { status, message } here.
export function capacitorDeps(P, N, { token, origin = location.origin }) {
  const fsx = P[N.fs]; const ft = P[N.transfer];
  const INDEX = 'photo-queue.json';
  return {
    store: {
      load: async () => {
        try {
          const { data } = await fsx.readFile({ path: INDEX, directory: 'DATA', encoding: 'utf8' });
          const index = JSON.parse(data);
          if (!Array.isArray(index)) throw Error('Invalid saved photo list');
          return index;
        } catch (error) {
          if (error.code === 'OS-PLUG-FILE-0008' || error.code === 'ENOENT') return [];
          throw error;
        }
      },
      save: async (list) => { await fsx.writeFile({ path: INDEX, data: JSON.stringify(list), directory: 'DATA', encoding: 'utf8' }); },
    },
    files: {
      write: async (name, b64) => (await fsx.writeFile({ path: name, data: b64, directory: 'DATA' })).uri,
      remove: async (uri) => { await fsx.deleteFile({ path: uri }); },
    },
    upload: async (it) => {
      const t = await token();
      if (!t) return { status: 401 };
      const params = { project: it.projectId, client_uuid: it.client_uuid, job_id: it.jobId, checklist_item_id: it.checklistItemId, taken_at: it.takenAt, device: 'iPhone app' };
      if (it.stage) params.stage = it.stage;
      if (it.caption) Object.assign(params, { caption: it.caption, caption_source: it.captionSource || 'typed' });
      if (it.lat != null) Object.assign(params, { lat: String(it.lat), lng: String(it.lng), gps_accuracy_m: String(it.accuracy ?? '') });
      try {
        const r = await ft.uploadFile({ url: `${origin}/api/v1/field/photos/upload?project=${encodeURIComponent(it.projectId)}`, path: it.path, fileKey: 'original', mimeType: it.mime, chunkedMode: false, headers: { Authorization: `Bearer ${t}` }, params });
        return { status: Number(r?.responseCode) || 0, message: String(r?.response || '').slice(0, 200) };
      } catch (e) {
        return { status: Number(e?.httpStatus) || 0, message: String(e?.body || e?.message || '').slice(0, 200) };
      }
    },
  };
}

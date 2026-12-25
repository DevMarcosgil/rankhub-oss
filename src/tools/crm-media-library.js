// GHL parity W5.6 (GHL-744 media library, D-A1-056 share links): the page /crm/media-library. Upload, list, hide a file, make a share
// link (shown once), turn a link off in one click, and the inbox of files clients sent through a link. Registered only when
// CRM_MEDIA_LIBRARY=1 (src/tools/index.js). The rules and storage are in src/crm/media-library.js. The same actions answer through
// the API and MCP run_tool (POST with run true and action): upload takes content_base64 and filename there, the multipart file goes
// through POST /api/v1/crm/media (src/api/media-api.js).
import { registerTool } from './registry.js';
import * as ml from '../crm/media-library.js';
import * as mp from '../crm/media-plus.js';
import { q } from '../db.js';
import * as files from '../field/files.js';
import { config } from '../config.js';
import { contactOwnSql } from '../field/job-access.js';

const tabsOn = () => [['library', 'Library'], ...(config.crm.mediaPlus ? [['hidden', 'Hidden files']] : []), ...(config.crm.mediaContactFiles ? [['contact', 'Contact files']] : []), ['shares', 'Share links'], ['inbox', 'Uploads from clients']];
// Lane L actions. Each function refuses with 404 when its own flag is off, so a call with a flag off changes nothing.
const EXTRA = {
  'create-folder': [mp.createFolder, 'Folder made.', 'library'], 'rename-folder': [mp.renameFolder, 'Folder renamed.', 'library'], 'archive-folder': [mp.archiveFolder, 'Folder hidden. Its files are kept under No folder.', 'library'],
  move: [mp.moveMedia, 'Moved.', 'library'], restore: [mp.restoreMedia, 'File restored to the library only. It is not put back on any share link.', 'hidden'],
  'link-contact': [mp.linkContact, 'File linked to the contact.', 'contact'], 'unlink-contact': [mp.unlinkContact, 'File unlinked from the contact. The library file stays.', 'contact'],
  'save-attachment': [mp.saveAttachment, 'Attachment saved to the contact files.', 'contact'],
};
const DONE = { upload: 'File uploaded.', archive: 'File hidden. Its bytes are kept.', 'revoke-share': 'Link turned off. Nobody with it can see or send files now.', 'mark-reviewed': 'Marked reviewed.' };
const first = (v) => (Array.isArray(v) ? v[0] : v);
const link = (ctx, extra = {}) => `/crm/media-library?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;

registerTool('crm/media-library', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. The media library belongs to a project.' };
  const req = ctx.req;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role, viaApiKey: req.auth?.kind === 'api-key', session: req.auth?.kind === 'session' && !req.auth.internal };
  const vm = { state: 'ok', view: 'crm-media-library', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  let newShare = null;

  if (req.method === 'POST') {
    const action = String(req.query?.action || '');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      if (action === 'upload') {
        const ups = [].concat(body.file ?? []).filter(files.isUpload);
        const up = ups.find((u) => u.buffer?.length > 0) || ups[0]; // the page has a file box and a camera box; one of them is empty
        let r;
        if (up) r = await ml.uploadToLibrary(s, { filename: up.filename, buffer: up.buffer, folderId: first(body.folder_id) });
        else if (typeof body.content_base64 === 'string' && body.content_base64) r = await ml.uploadToLibrary(s, { filename: String(body.filename ?? ''), buffer: Buffer.from(body.content_base64, 'base64'), folderId: first(body.folder_id) });
        else { const e = new Error('Choose a file to upload.'); e.statusCode = 400; e.crm = true; throw e; }
        vm.result = r; vm.flash = DONE.upload; vm.redirect = link(ctx, { tab: 'library', saved: 'upload' });
      } else if (action === 'share') {
        newShare = await ml.createShare(s, { label: body.label, media_ids: body.media_ids, allow_upload: body.allow_upload, expires: body.no_expiry ? 'none' : body.expires, view_only: body.view_only });
        vm.result = newShare; vm.flash = 'Link made. Copy it now: the full address is not shown again.';
      } else if (action === 'revoke-share') {
        vm.result = await ml.revokeShare(s, body.share_id); vm.flash = DONE['revoke-share'];
        vm.redirect = link(ctx, { tab: 'shares' });
      } else if (action === 'archive') {
        vm.result = await ml.archiveMedia(s, body.media_id); vm.flash = DONE.archive;
        vm.redirect = link(ctx, { tab: 'library' });
      } else if (action === 'mark-reviewed') {
        vm.result = await ml.markReviewed(s, body.upload_id); vm.flash = DONE['mark-reviewed'];
        vm.redirect = link(ctx, { tab: 'inbox' });
      } else if (EXTRA[action]) {
        const [fn, msg, back] = EXTRA[action];
        vm.result = await fn(s, body); vm.flash = msg;
        vm.redirect = link(ctx, { tab: back, ...(back === 'contact' && body.contact_id ? { contact: String(body.contact_id) } : {}) });
      } else { vm.statusCode = 400; vm.error = vm.flash = 'Unknown action'; }
    } catch (e) {
      if (!e.crm) throw e;
      vm.statusCode = e.statusCode; vm.error = vm.flash = e.message;
    }
  }

  const TABS = tabsOn();
  const tab = TABS.some(([k]) => k === req.query?.tab) ? req.query.tab : 'library';
  const kind = ml.kindsList().includes(req.query?.kind) ? req.query.kind : '';
  const search = config.crm.mediaPlus ? String(req.query?.q ?? '').slice(0, 80) : '';
  const folder = config.crm.mediaPlus ? String(req.query?.folder ?? '') : '';
  const writer = await ml.canWrite(s);
  const sharer = ml.canShare(s);
  const media = await ml.listMedia(s, { kind, includeClient: writer, search, folder });
  const shares = sharer ? await ml.listShares(s) : [];
  const uploads = writer ? await ml.listUploads(s) : [];
  const plus = {};
  if (config.crm.mediaPlus) { plus.folders = await mp.listFolders(s); if (tab === 'hidden') plus.hidden = await ml.listMedia(s, { archived: true, includeClient: writer }); }
  if (config.crm.mediaContactFiles && tab === 'contact') {
    const cid = Number(req.query?.contact) || 0;
    const own = await contactOwnSql(s, 'c'); // "only my contacts" logins see only their own contacts in the list
    const cs = String(req.query?.cs ?? '').trim().slice(0, 80);
    const like = cs ? `%${cs.replace(/[|%_]/g, '|$&')}%` : null;
    plus.contacts = await q(`SELECT c.id, c.name FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL${own.sql}${like ? " AND (c.name LIKE ? ESCAPE '|' OR c.id=?)" : ''} ORDER BY c.name LIMIT 300`,
      [s.workspaceId, s.projectId, ...own.args, ...(like ? [like, cid] : [])]);
    plus.contactSearch = cs;
    plus.contactFiles = cid ? await mp.contactFiles(s, cid, { search: String(req.query?.q ?? '') }).catch((e) => { if (!e.crm) throw e; return null; }) : null;
    plus.contactId = cid;
  }
  if (config.crm.mediaPrivacy && sharer) {
    plus.access = await mp.accessSummary(s);
    plus.history = req.query?.history ? await mp.accessHistory(s, req.query.history).catch((e) => { if (!e.crm) throw e; return []; }) : null;
    plus.historyId = Number(req.query?.history) || 0;
  }
  const liveShares = shares.filter((x) => !x.revoked_at && (!x.expires_at || new Date(x.expires_at) > new Date())).length;
  const waiting = uploads.filter((u) => !u.reviewed_at).length;
  Object.assign(vm, {
    head: { title: 'Media library', tabs: TABS.map(([k, label]) => ({ label, href: link(ctx, { tab: k }), active: k === tab })), actions: [] },
    kpis: [{ label: 'Files', value: media.length }, { label: 'Live share links', value: liveShares }, { label: 'Client uploads to review', value: waiting }],
    extra: {
      plus, flags: { plus: config.crm.mediaPlus === true, contact: config.crm.mediaContactFiles === true, privacy: config.crm.mediaPrivacy === true }, search, folder, previewable: ml.canPreview,
      tab, kind, media, shares, uploads, writer, sharer, newShare,
      kinds: ml.kindsList(), accept: ml.staffExts().map((e) => `.${e}`).join(','), maxMb: config.files.maxMb, defaultDays: ml.SHARE_DEFAULT_DAYS,
      appUrl: config.appUrl, projectId: ctx.project.id, saved: req.query?.saved || '',
    },
  });
  return vm;
}, { cost: 'local' });

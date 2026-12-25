// src/field/photo-social.js — r13 photos (CC #92/#95): job photos -> social / Google post DRAFTS. Never publishes.
//   pick       the photos: the ones the person picked, or (from a job) its newest before/after pair, else its newest
//              'after' photos, else its newest photos. At most 4, photos only (no video), never trashed, each one read
//              through photos.readPhoto, so an assigned-only login reaches only its own jobs (404 otherwise) and a photo
//              the person cannot see never leaves.
//   caption    Claude writes it from the thumbnails in the project's brand voice with the claims register (only the
//              phone / licence / website facts this project may state), or the person types one (no AI call).
//   gate       prePublishQA with ctx.project (qaContextFor): brand rules (no profanity, religion, politics), claims
//              (a licence another brand holds, e.g. 900100 on Acme Roofing, is blocked), FB-group image rule.
//   image      always attached: a gallery share link (/g/<token>, noindex, revocable) holds exactly the picked photos and
//              the draft's media_url is the first photo's metadata-stripped thumbnail on it. No image = no draft.
//   draft      one social_posts row, status 'draft', scheduled_at NULL (src/tools/social.js intakeDraft), so the
//              social_publish job (scheduled posts only) never touches it. A blocked draft keeps its failing rule ids.
// jobs.edit (making a public share link and a marketing draft is office work; a crew cannot). The AI caption is a POST
// Run only, with its estimated cost shown first; GET never calls the model.
import { config } from '../config.js';
import { one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import * as photos from './photos.js';
import * as share from './share.js';
import * as team from './team.js';
import * as ai from './photo-ai.js';
import { runMetered } from './photo-ai-runs.js';
import { requireJobAccess } from './job-access.js';

export const MAX_SOCIAL_PHOTOS = 4;
export const SOCIAL_CHANNELS = { facebook: 'Facebook Page', fb_group: 'Facebook group', instagram: 'Instagram', gbp: 'Google Business Profile' };
const idsOf = v => [...new Set([].concat(v ?? []).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean))];

export async function pickPhotos(scope, { photo_ids, job_id } = {}) {
  const want = idsOf(photo_ids).map(x => String(idOf(x, 'Photo')));
  if (want.length > MAX_SOCIAL_PHOTOS) fail(400, `Pick at most ${MAX_SOCIAL_PHOTOS} photos for one post.`);
  let ids = want;
  let jobId = null;
  if (!ids.length) {
    if (!job_id) fail(400, 'Pick photos or a job.');
    const job = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(job_id, 'Job'), scope.workspaceId, scope.projectId]);
    if (!job) fail(404, 'Job not found');
    await requireJobAccess(scope, job.id);
    jobId = job.id;
    const pair = (await photos.listPairs(scope, job.id))[0];
    if (pair) ids = [String(pair.before_photo_id), String(pair.after_photo_id)];
    else {
      const after = (await photos.listPhotos(scope, { job_id: job.id, kind: 'photo', stage: 'after', limit: MAX_SOCIAL_PHOTOS })).items;
      const list = after.length ? after : (await photos.listPhotos(scope, { job_id: job.id, kind: 'photo', limit: MAX_SOCIAL_PHOTOS })).items;
      ids = list.map(p => String(p.id));
    }
  }
  const out = [];
  for (const id of ids) {
    const p = await photos.readPhoto(scope, id); // 404 for a photo this login may not see
    if (!want.length && (p.deleted_at || p.kind !== 'photo' || !p.has_thumb)) continue; // picked from the job: skip, do not fail
    if (p.deleted_at) fail(409, `Photo #${p.id} is in the trash.`);
    if (p.kind !== 'photo') fail(400, `#${p.id} is a video; social drafts take photos.`);
    if (!p.has_thumb) fail(409, `Photo #${p.id} has no thumbnail yet, so it cannot be attached.`);
    out.push(p);
  }
  if (!out.length) fail(404, 'No photos on this job to post.');
  return { photos: out, job_id: jobId ?? out[0].job_id ?? null };
}

export function estimate(n) { return ai.estimateCost('social', { photos: n }); }

// input: { photo_ids | job_id, channel, caption? (typed: no AI call), project (the ctx project row) }
// deps: { client } for tests. Returns { draft_id, status, gate: { ok, failing, blocks }, caption, media_url, cost_usd? }.
export async function draftFromPhotos(scope, input = {}, deps = {}) {
  await team.requirePerm(scope, 'jobs.edit', 'Making a social draft from job photos');
  const project = input.project;
  if (!project || Number(project.id) !== Number(scope.projectId)) fail(400, 'Pick a project.');
  const channel = Object.hasOwn(SOCIAL_CHANNELS, String(input.channel || '')) ? String(input.channel) : 'facebook';
  const { photos: picked } = await pickPhotos(scope, input);
  let text = String(input.caption ?? '').trim().slice(0, 2000);
  let usage = null;
  if (!text) {
    const voice = await import('../engines/brand-voice.js');
    const out = await runMetered(() => ai.socialCaption(scope, { photos: picked, channel, voice: voice.voiceOf(project), register: voice.registerPrompt(voice.claimsRegister(project)), place: project.location_name || '', ...(deps.client ? { deps: { client: deps.client, store: photos } } : {}) }));
    if (out.state === 'needs') return out;
    text = out.text; usage = out.usage;
  }
  const link = await share.createShareLink(scope, { kind: 'gallery', photo_ids: picked.map(p => p.id), title: `Social draft (${SOCIAL_CHANNELS[channel]})`, created_by: scope.userId });
  const mediaUrl = `${config.appUrl}/g/${link.token}/thumb/${picked[0].id}`;
  const [{ prePublishQA }, { qaContextFor }] = await Promise.all([import('../harvest/qa.js'), import('../harvest/qa-db.js')]);
  const ctx = await qaContextFor({ projectId: scope.projectId, workspaceId: scope.workspaceId });
  const gate = prePublishQA({ channel, text, mediaUrl, profile: `project:${scope.projectId}` }, ctx);
  const social = await import('../tools/social.js');
  const note = gate.ok ? 'drafted from job photos; review before scheduling' : `blocked by publish gate: ${gate.failing.join(', ')}`;
  const draft = await social.intakeDraft({ projectId: scope.projectId, channel, body: text, mediaUrl, source: 'field_photos', sourceRef: `photos:${picked.map(p => p.id).join(',')};share:${link.id}`, note });
  return { draft_id: draft.id, status: draft.status, channel, caption: text, media_url: mediaUrl, photo_ids: picked.map(p => Number(p.id)), share_id: Number(link.id),
    gate: { ok: gate.ok, failing: gate.failing, blocks: gate.blocks.map(b => ({ id: b.id, message: b.message })), warnings: gate.warnings.map(w => ({ id: w.id, message: w.message })) },
    ...(usage ? { usage, cost_usd: ai.usageCost(usage) } : {}) };
}

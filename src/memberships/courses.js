// src/memberships/courses.js - courses, categories, lessons, drip, progress, quizzes, assignments, certificates and badges
// (GHL parity wave 2, lane 10, migrations 284 + 285). Staff write content; members read it through src/memberships/portal.js.
//
// Rules that hold everywhere in this file:
//   * every query names workspace_id and project_id from the scope, and a member can only reach a course through an active grant (access.js);
//   * a lesson is open when its own drip rule AND its section's AND its parent section's all allow it (src/memberships/util.js availableAt);
//   * a change that a workflow can start from raises its event inside the same transaction (src/crm/events.js emitEvent);
//   * nothing is emailed: a result email is a draft in Conversations (src/memberships/mail.js).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one } from '../db.js';
import { tx, txRetry, activity, createContact } from '../crm/store.js';
import { emitEvent } from '../crm/events.js';
import { notify } from './members.js';
import { draftEmail } from './mail.js';
import { config } from '../config.js';
import {
  bad, clip, idOf, optId, flag, optInt, optDay, httpsUrl, enumOf, colorOf, jsonCol, availableAt, validateQuestions, gradeQuiz, newCredentialCode, mergeWords, LIVE_GRANT, tagList, validVtt, captionLang,
} from './util.js';
import { parseLayout, layoutJson, frameOf } from './cert-layout.js';
import { queueMoneyMessage } from '../crm/pay-messages.js';
import { addMember, settings as portalSettings } from './members.js';

export const COURSE_STATUSES = ['draft', 'published', 'archived'];
export const LESSON_KINDS = ['text', 'video', 'embed', 'file', 'assignment', 'quiz'];
// D-A4-113 (Batch C): a lesson's comments mode - on (anyone who can open the lesson), locked (read, no new
// comments) or off (no comment section at all). Read and written only with CRM_MEMBERSHIP_LESSON_COMMENTS on.
export const COMMENT_MODES = ['off', 'on', 'locked'];
export const LESSON_COMMENTS_PER_DAY = 60; // the same daily cap community comments use (D-A4-113 names it)
// D-A4-109 (Batch C): a credential's expiry from its issue day and the design's valid days. Pure.
export const credentialExpiry = (issuedAt, validDays) => (validDays ? new Date(new Date(issuedAt).getTime() + Number(validDays) * 86400000) : null);
export const credentialExpired = (cred, now = new Date()) => !!(cred?.expires_at && new Date(cred.expires_at).getTime() <= new Date(now).getTime());
const NEEDS_URL = new Set(['video', 'embed', 'file']);
const here = path.dirname(fileURLToPath(import.meta.url));
let templateCache = null;
export const quizTemplates = () => (templateCache ||= JSON.parse(fs.readFileSync(path.join(here, '../../data/quiz-templates.json'), 'utf8')).templates);
// S-204 (Batch P): the four certificate design starters, as data. Read only with CRM_MEMBERSHIP_CERT_STARTERS on.
let starterCache = null;
export const certStarters = () => (starterCache ||= JSON.parse(fs.readFileSync(path.join(here, '../../data/cert-starters.json'), 'utf8')).starters);
// Batch P lesson kinds, each behind its own flag: 'page' (GHL-214) shows one of the project's site pages; 'audio' (D-A4-107) plays a sound file.
export const lessonKinds = () => [...LESSON_KINDS, ...(config.crm.membershipLessonPages ? ['page'] : []), ...(config.crm.membershipLessonAudio ? ['audio'] : [])];
const needsUrl = (kind) => NEEDS_URL.has(kind) || (kind === 'audio' && config.crm.membershipLessonAudio);

const own = (scope) => [scope.workspaceId, scope.projectId];

// ---------- courses ----------
export async function readCourseRow(scope, id, db = null) {
  const sql = 'SELECT * FROM mem_courses WHERE id=? AND workspace_id=? AND project_id=?';
  const a = [idOf(id, 'Course'), ...own(scope)];
  const c = db ? await db.get(sql, a) : await one(sql, a);
  if (!c) bad('Course not found', 404);
  return c;
}
async function templateOk(db, scope, id) {
  if (id == null) return null;
  const t = await db.get('SELECT id FROM mem_cert_templates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, ...own(scope)]);
  if (!t) bad('Certificate template not found', 404);
  return id;
}
async function offerOk(db, scope, id) {
  if (id == null) return null;
  const o = await db.get('SELECT id FROM mem_offers WHERE id=? AND workspace_id=? AND project_id=?', [id, ...own(scope)]);
  if (!o) bad('Offer not found', 404);
  return id;
}
export async function saveCourse(scope, input = {}) {
  return tx(async (db) => {
    const row = {
      title: clip(input.title, 160, 'Title', { min: 1 }),
      description: clip(input.description, 4000, 'Description') || null,
      cover_url: httpsUrl(input.cover_url, 'Cover image link'),
      welcome_badge: flag(input.welcome_badge),
      certificate_template_id: await templateOk(db, scope, optId(input.certificate_template_id, 'Certificate template')),
      upsell_offer_id: await offerOk(db, scope, optId(input.upsell_offer_id, 'Upsell offer')),
    };
    // D-A4-105 (Batch C, flag on only): the optional price on the course form, checked like an offer's price.
    const priceId = config.crm.membershipOfferCheckout && input.price_id !== undefined ? optId(input.price_id, 'Price') : undefined;
    if (priceId && !(await db.get('SELECT 1 AS x FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=?', [priceId, ...own(scope)]))) bad('Price not found', 404);
    if (input.id) {
      const c = await readCourseRow(scope, input.id, db);
      await db.run('UPDATE mem_courses SET title=?, description=?, cover_url=?, welcome_badge=?, certificate_template_id=?, upsell_offer_id=? WHERE id=? AND workspace_id=? AND project_id=?',
        [row.title, row.description, row.cover_url, row.welcome_badge, row.certificate_template_id, row.upsell_offer_id, c.id, ...own(scope)]);
      // D-A4-108 (Batch P, flag on only): the course flow settings ride along; with the flag off they are never written.
      if (config.crm.membershipCourseFlow && (input.auto_next !== undefined || input.in_order !== undefined)) {
        await db.run('UPDATE mem_courses SET auto_next=?, in_order=? WHERE id=? AND workspace_id=? AND project_id=?',
          [input.auto_next === undefined ? Number(c.auto_next || 0) : flag(input.auto_next), input.in_order === undefined ? Number(c.in_order || 0) : flag(input.in_order), c.id, ...own(scope)]);
      }
      if (priceId !== undefined) await (await import('./purchase.js')).syncCourseOffer(db, scope, { id: Number(c.id), title: row.title }, priceId);
      return { id: Number(c.id) };
    }
    const r = await db.run('INSERT INTO mem_courses (workspace_id, project_id, title, description, cover_url, welcome_badge, certificate_template_id, upsell_offer_id, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [...own(scope), row.title, row.description, row.cover_url, row.welcome_badge, row.certificate_template_id, row.upsell_offer_id, scope.userId ?? null]);
    if (config.crm.membershipCourseFlow && (input.auto_next !== undefined || input.in_order !== undefined)) {
      await db.run('UPDATE mem_courses SET auto_next=?, in_order=? WHERE id=? AND workspace_id=? AND project_id=?', [flag(input.auto_next), flag(input.in_order), r.insertId, ...own(scope)]);
    }
    if (priceId !== undefined) await (await import('./purchase.js')).syncCourseOffer(db, scope, { id: Number(r.insertId), title: row.title }, priceId);
    await activity(db, scope, 'membership.course_created', r.insertId, row.title);
    return { id: Number(r.insertId) };
  });
}
export async function setCourseStatus(scope, input = {}) {
  const c = await readCourseRow(scope, input.course_id);
  const status = enumOf(input.status, COURSE_STATUSES, 'Status');
  if (status === 'published') {
    const n = await one('SELECT COUNT(*) AS n FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? AND published=1', [c.id, ...own(scope)]);
    if (!Number(n.n)) bad('Add at least one published lesson before publishing the course', 409);
  }
  await q('UPDATE mem_courses SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, c.id, ...own(scope)]);
  return { id: Number(c.id), status };
}
// tag (W8.1 D-A4-106, flag on only): list just the courses carrying this tag.
export async function listCourses(scope, { tag = '' } = {}) {
  const t = config.crm.membershipCourseTags && String(tag || '').trim() ? tagList([tag])[0] : '';
  const rows = await q(`SELECT c.*,
      (SELECT COUNT(*) FROM mem_lessons l WHERE l.course_id=c.id AND l.workspace_id=c.workspace_id AND l.published=1) AS lessons,
      (SELECT COUNT(*) FROM mem_categories k WHERE k.course_id=c.id AND k.workspace_id=c.workspace_id) AS categories,
      (SELECT COUNT(DISTINCT a.member_id) FROM mem_access a JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id WHERE oc.course_id=c.id AND a.workspace_id=c.workspace_id AND a.status='active' AND ${LIVE_GRANT}) AS learners,
      (SELECT COUNT(*) FROM mem_course_progress p WHERE p.course_id=c.id AND p.workspace_id=c.workspace_id AND p.completed_at IS NOT NULL) AS finished
    FROM mem_courses c WHERE c.workspace_id=? AND c.project_id=?${t ? ' AND c.id IN (SELECT course_id FROM mem_course_tags WHERE workspace_id=? AND project_id=? AND tag=?)' : ''} ORDER BY c.id DESC`, t ? [...own(scope), ...own(scope), t] : own(scope));
  const tags = await tagsByCourse(scope, rows.map((c) => c.id));
  return rows.map((c) => ({ ...c, id: Number(c.id), lessons: Number(c.lessons), categories: Number(c.categories), learners: Number(c.learners), finished: Number(c.finished), ...(config.crm.membershipCourseTags ? { tags: tags.get(Number(c.id)) || [] } : {}) }));
}
// ---------- course tags (W8.1 D-A4-106, flag on only to write) ----------
export async function tagsByCourse(scope, courseIds) {
  const out = new Map();
  if (!config.crm.membershipCourseTags || !courseIds.length) return out;
  const rows = await q(`SELECT course_id, tag FROM mem_course_tags WHERE workspace_id=? AND project_id=? AND course_id IN (${courseIds.map(() => '?').join(',')}) ORDER BY tag`, [...own(scope), ...courseIds]);
  for (const r of rows) { const k = Number(r.course_id); if (!out.has(k)) out.set(k, []); out.get(k).push(r.tag); }
  return out;
}
// Replaces the course's whole tag set. Tags are lower-cased and checked by util.js tagList.
export async function saveCourseTags(scope, input = {}) {
  if (!config.crm.membershipCourseTags) bad('Course tags are not turned on for this install.', 403);
  return tx(async (db) => {
    const c = await readCourseRow(scope, input.course_id, db);
    const tags = tagList(input.tags);
    await db.run('DELETE FROM mem_course_tags WHERE course_id=? AND workspace_id=? AND project_id=?', [c.id, ...own(scope)]);
    for (const t of tags) await db.run('INSERT INTO mem_course_tags (workspace_id, project_id, course_id, tag) VALUES (?,?,?,?)', [...own(scope), c.id, t]);
    return { course_id: Number(c.id), tags };
  });
}

// The whole course for the staff editor: sections with their lessons (and quiz summary), in order.
export async function readCourse(scope, id) {
  const course = await readCourseRow(scope, id);
  const cats = await q('SELECT * FROM mem_categories WHERE course_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [course.id, ...own(scope)]);
  const lessons = await q('SELECT l.*, qz.id AS quiz_id, qz.pass_pct, qz.max_attempts, qz.email_learner FROM mem_lessons l LEFT JOIN mem_quizzes qz ON qz.lesson_id=l.id AND qz.workspace_id=l.workspace_id WHERE l.course_id=? AND l.workspace_id=? AND l.project_id=? ORDER BY l.position, l.id', [course.id, ...own(scope)]);
  const byCat = new Map();
  for (const l of lessons) { if (!byCat.has(Number(l.category_id))) byCat.set(Number(l.category_id), []); byCat.get(Number(l.category_id)).push({ ...l, id: Number(l.id) }); }
  const tree = cats.map((k) => ({ ...k, id: Number(k.id), parent_id: k.parent_id == null ? null : Number(k.parent_id), lessons: byCat.get(Number(k.id)) || [] }));
  return { course: { ...course, id: Number(course.id) }, categories: tree, lesson_count: lessons.length };
}

// ---------- categories ----------
async function categoryRow(db, scope, id, courseId = null) {
  const k = await db.get('SELECT * FROM mem_categories WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Section'), ...own(scope)]);
  if (!k || (courseId != null && Number(k.course_id) !== Number(courseId))) bad('Section not found', 404);
  return k;
}
export async function saveCategory(scope, input = {}) {
  return tx(async (db) => {
    const course = await readCourseRow(scope, input.course_id, db);
    const parentId = optId(input.parent_id, 'Parent section');
    if (parentId) { const p = await categoryRow(db, scope, parentId, course.id); if (p.parent_id != null) bad('Sections nest one level deep', 409); }
    const row = {
      title: clip(input.title, 160, 'Title', { min: 1 }),
      drip_days: optInt(input.drip_days, 'Release after (days)'),
      drip_on: optDay(input.drip_on, 'Release on'),
      certificate_template_id: await templateOk(db, scope, optId(input.certificate_template_id, 'Certificate template')),
    };
    if (input.id) {
      const k = await categoryRow(db, scope, input.id, course.id);
      if (parentId && Number(parentId) === Number(k.id)) bad('A section cannot sit inside itself', 409);
      await db.run('UPDATE mem_categories SET title=?, drip_days=?, drip_on=?, certificate_template_id=?, parent_id=? WHERE id=? AND workspace_id=? AND project_id=?',
        [row.title, row.drip_days, row.drip_on, row.certificate_template_id, parentId, k.id, ...own(scope)]);
      return { id: Number(k.id) };
    }
    const pos = await db.get('SELECT COALESCE(MAX(position),0)+1 AS p FROM mem_categories WHERE course_id=? AND workspace_id=? AND project_id=?', [course.id, ...own(scope)]);
    const r = await db.run('INSERT INTO mem_categories (workspace_id, project_id, course_id, parent_id, title, position, drip_days, drip_on, certificate_template_id) VALUES (?,?,?,?,?,?,?,?,?)',
      [...own(scope), course.id, parentId, row.title, pos.p, row.drip_days, row.drip_on, row.certificate_template_id]);
    return { id: Number(r.insertId) };
  });
}
export async function deleteCategory(scope, input = {}) {
  return tx(async (db) => {
    const k = await categoryRow(db, scope, input.category_id);
    const l = await db.get('SELECT 1 AS x FROM mem_lessons WHERE category_id=? AND workspace_id=? AND project_id=? LIMIT 1', [k.id, ...own(scope)]);
    const sub = await db.get('SELECT 1 AS x FROM mem_categories WHERE parent_id=? AND workspace_id=? AND project_id=? LIMIT 1', [k.id, ...own(scope)]);
    if (l || sub) bad('Move or delete the lessons and sub-sections inside it first', 409);
    await db.run('DELETE FROM mem_categories WHERE id=? AND workspace_id=? AND project_id=?', [k.id, ...own(scope)]);
    return { deleted: true };
  });
}

// ---------- lessons ----------
export async function lessonRow(db, scope, id) {
  const l = await db.get('SELECT * FROM mem_lessons WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Lesson'), ...own(scope)]);
  if (!l) bad('Lesson not found', 404);
  return l;
}
export async function saveLesson(scope, input = {}) {
  return tx(async (db) => {
    const course = await readCourseRow(scope, input.course_id, db);
    const cat = await categoryRow(db, scope, input.category_id, course.id);
    const kind = enumOf(input.kind, lessonKinds(), 'Lesson type', 'text');
    const media = httpsUrl(input.media_url, 'Link', { optional: !needsUrl(kind) });
    // GHL-214 (Batch P, flag on only): a page lesson names one of this project's site pages, checked on save.
    let sitePageId;
    if (config.crm.membershipLessonPages) {
      if (kind === 'page') {
        const pid = optId(input.site_page_id, 'Site page');
        if (!pid) bad('Choose the site page this lesson shows');
        const p = await db.get('SELECT id FROM site_pages WHERE id=? AND workspace_id=? AND project_id=?', [pid, ...own(scope)]);
        if (!p) bad('Site page not found', 404);
        sitePageId = pid;
      } else sitePageId = null;
    }
    // D-A4-107 (Batch P, flag on only): a thumbnail image for the lesson, shown in the course outline.
    const thumbnail = config.crm.membershipLessonAudio ? httpsUrl(input.thumbnail_url, 'Thumbnail link') : undefined;
    const row = {
      title: clip(input.title, 160, 'Title', { min: 1 }),
      body: clip(input.body, 20000, 'Lesson text') || null,
      drip_days: optInt(input.drip_days, 'Release after (days)'),
      drip_on: optDay(input.drip_on, 'Release on'),
      published: input.published === undefined ? 1 : flag(input.published),
    };
    // W8.1 GHL-209: the certificate an assignment issues when marked passed. Read and written only with its flag on.
    const certId = config.crm.membershipAssignmentCertificate && kind === 'assignment' ? await templateOk(db, scope, optId(input.certificate_template_id, 'Certificate template')) : undefined;
    // D-A4-113 (Batch C, flag on only): the lesson's comments mode. Written only with its flag on.
    const commentsMode = config.crm.membershipLessonComments && input.comments_mode !== undefined ? enumOf(input.comments_mode, COMMENT_MODES, 'Comments mode', 'on') : undefined;
    if (input.id) {
      const l = await lessonRow(db, scope, input.id);
      if (Number(l.course_id) !== Number(course.id)) bad('Lesson not found', 404);
      if (l.kind === 'quiz' && kind !== 'quiz' && await db.get('SELECT 1 AS x FROM mem_quizzes WHERE lesson_id=? AND workspace_id=?', [l.id, scope.workspaceId])) bad('Delete the quiz before changing this lesson type', 409);
      await db.run('UPDATE mem_lessons SET category_id=?, title=?, kind=?, body=?, media_url=?, drip_days=?, drip_on=?, published=? WHERE id=? AND workspace_id=? AND project_id=?',
        [cat.id, row.title, kind, row.body, media, row.drip_days, row.drip_on, row.published, l.id, ...own(scope)]);
      if (certId !== undefined) await db.run('UPDATE mem_lessons SET certificate_template_id=? WHERE id=? AND workspace_id=? AND project_id=?', [certId, l.id, ...own(scope)]);
      if (sitePageId !== undefined) await db.run('UPDATE mem_lessons SET site_page_id=? WHERE id=? AND workspace_id=? AND project_id=?', [sitePageId, l.id, ...own(scope)]);
      if (thumbnail !== undefined) await db.run('UPDATE mem_lessons SET thumbnail_url=? WHERE id=? AND workspace_id=? AND project_id=?', [thumbnail, l.id, ...own(scope)]);
      if (commentsMode !== undefined) await db.run('UPDATE mem_lessons SET comments_mode=? WHERE id=? AND workspace_id=? AND project_id=?', [commentsMode, l.id, ...own(scope)]);
      return { id: Number(l.id) };
    }
    const pos = await db.get('SELECT COALESCE(MAX(position),0)+1 AS p FROM mem_lessons WHERE category_id=? AND workspace_id=? AND project_id=?', [cat.id, ...own(scope)]);
    const r = await db.run('INSERT INTO mem_lessons (workspace_id, project_id, course_id, category_id, title, kind, body, media_url, position, drip_days, drip_on, published) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [...own(scope), course.id, cat.id, row.title, kind, row.body, media, pos.p, row.drip_days, row.drip_on, row.published]);
    if (certId) await db.run('UPDATE mem_lessons SET certificate_template_id=? WHERE id=? AND workspace_id=? AND project_id=?', [certId, r.insertId, ...own(scope)]);
    if (sitePageId) await db.run('UPDATE mem_lessons SET site_page_id=? WHERE id=? AND workspace_id=? AND project_id=?', [sitePageId, r.insertId, ...own(scope)]);
    if (thumbnail) await db.run('UPDATE mem_lessons SET thumbnail_url=? WHERE id=? AND workspace_id=? AND project_id=?', [thumbnail, r.insertId, ...own(scope)]);
    if (commentsMode !== undefined) await db.run('UPDATE mem_lessons SET comments_mode=? WHERE id=? AND workspace_id=? AND project_id=?', [commentsMode, r.insertId, ...own(scope)]);
    return { id: Number(r.insertId) };
  });
}
export async function deleteLesson(scope, input = {}) {
  return tx(async (db) => {
    const l = await lessonRow(db, scope, input.lesson_id);
    if (await db.get('SELECT 1 AS x FROM mem_progress WHERE lesson_id=? AND workspace_id=? LIMIT 1', [l.id, scope.workspaceId])) bad('Learners already have progress on this lesson. Unpublish it instead of deleting.', 409);
    await db.run('DELETE FROM mem_quizzes WHERE lesson_id=? AND workspace_id=? AND project_id=?', [l.id, ...own(scope)]);
    await db.run('DELETE FROM mem_lessons WHERE id=? AND workspace_id=? AND project_id=?', [l.id, ...own(scope)]);
    return { deleted: true };
  });
}
// ---------- caption tracks (W8.1 D-A4-102, Batch P; flag CRM_MEMBERSHIP_LESSON_CAPTIONS) ----------
// One track per language on a lesson. The text is checked as WebVTT on save; the member route serves it back as text/vtt.
export async function saveCaptions(scope, input = {}) {
  if (!config.crm.membershipLessonCaptions) bad('Lesson captions are not turned on for this install.', 403);
  return tx(async (db) => {
    const l = await lessonRow(db, scope, input.lesson_id);
    const list = Array.isArray(input.captions) ? input.captions : [];
    if (list.length > 6) bad('A lesson takes up to 6 caption tracks');
    const seen = new Set();
    const rows = list.map((c) => {
      const language = captionLang(c?.language);
      if (seen.has(language)) bad(`Two caption tracks use ${language}`);
      seen.add(language);
      return { language, label: clip(c?.label, 80, 'Caption label') || language, vtt: validVtt(c?.vtt) };
    });
    await db.run('DELETE FROM mem_lesson_captions WHERE lesson_id=? AND workspace_id=? AND project_id=?', [l.id, ...own(scope)]);
    for (const r of rows) await db.run('INSERT INTO mem_lesson_captions (workspace_id, project_id, lesson_id, language, label, vtt) VALUES (?,?,?,?,?,?)', [...own(scope), l.id, r.language, r.label, r.vtt]);
    return { lesson_id: Number(l.id), captions: rows.length };
  });
}
export async function listCaptions(scope, lessonId) {
  if (!config.crm.membershipLessonCaptions) return [];
  return q('SELECT id, language, label, vtt FROM mem_lesson_captions WHERE lesson_id=? AND workspace_id=? AND project_id=? ORDER BY language', [idOf(lessonId, 'Lesson'), ...own(scope)]);
}
export async function captionFor(scope, lessonId, captionId) {
  const r = await one('SELECT * FROM mem_lesson_captions WHERE id=? AND lesson_id=? AND workspace_id=? AND project_id=?', [idOf(captionId, 'Caption'), idOf(lessonId, 'Lesson'), ...own(scope)]);
  if (!r) bad('Caption not found', 404);
  return r;
}

// Moves a section or lesson one place up or down among its siblings by swapping positions.
export async function moveItem(scope, input = {}) {
  return tx(async (db) => {
    const kind = enumOf(input.kind, ['category', 'lesson'], 'Item');
    const dir = enumOf(input.dir, ['up', 'down'], 'Direction');
    const t = kind === 'category' ? 'mem_categories' : 'mem_lessons';
    const item = await db.get(`SELECT * FROM ${t} WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(input.id, 'Item'), ...own(scope)]);
    if (!item) bad('Item not found', 404);
    const sibWhere = kind === 'category' ? 'course_id=? AND parent_id <=> ?' : 'category_id=?';
    const sibArgs = kind === 'category' ? [item.course_id, item.parent_id] : [item.category_id];
    const sibs = await db.all(`SELECT id, position FROM ${t} WHERE ${sibWhere} AND workspace_id=? AND project_id=? ORDER BY position, id`, [...sibArgs, ...own(scope)]);
    const i = sibs.findIndex((s) => Number(s.id) === Number(item.id));
    const j = dir === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= sibs.length) return { moved: false };
    const order = sibs.map((s) => Number(s.id));
    [order[i], order[j]] = [order[j], order[i]];
    for (let n = 0; n < order.length; n++) await db.run(`UPDATE ${t} SET position=? WHERE id=? AND workspace_id=? AND project_id=?`, [n + 1, order[n], ...own(scope)]);
    return { moved: true };
  });
}

// ---------- quizzes ----------
export async function saveQuiz(scope, input = {}) {
  return tx(async (db) => {
    const l = await lessonRow(db, scope, input.lesson_id);
    if (l.kind !== 'quiz') bad('Set the lesson type to Quiz first', 409);
    const questions = validateQuestions(input.questions);
    const pass = optInt(input.pass_pct ?? 70, 'Pass mark (percent)', { min: 1, max: 100 }) ?? 70;
    const attempts = optInt(input.max_attempts, 'Attempts allowed', { min: 1, max: 100 });
    const title = clip(input.title || l.title, 160, 'Title', { min: 1 });
    const certTemplate = await templateOk(db, scope, optId(input.certificate_template_id, 'Certificate template'));
    await db.run(`INSERT INTO mem_quizzes (workspace_id, project_id, course_id, lesson_id, title, questions, pass_pct, max_attempts, email_learner, certificate_template_id) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE title=VALUES(title), questions=VALUES(questions), pass_pct=VALUES(pass_pct), max_attempts=VALUES(max_attempts), email_learner=VALUES(email_learner), certificate_template_id=VALUES(certificate_template_id)`,
    [...own(scope), l.course_id, l.id, title, JSON.stringify(questions), pass, attempts, flag(input.email_learner), certTemplate]);
    return { lesson_id: Number(l.id), questions: questions.length };
  });
}
export async function applyQuizTemplate(scope, input = {}) {
  const t = quizTemplates().find((x) => x.key === String(input.template || ''));
  if (!t) bad('Quiz template not found', 404);
  return saveQuiz(scope, { lesson_id: input.lesson_id, title: input.title || t.title, questions: t.questions, pass_pct: t.pass_pct, max_attempts: t.max_attempts, email_learner: input.email_learner });
}
export async function quizOf(scope, lessonId, db = null) {
  const sql = 'SELECT * FROM mem_quizzes WHERE lesson_id=? AND workspace_id=? AND project_id=?';
  const a = [lessonId, ...own(scope)];
  const z = db ? await db.get(sql, a) : await one(sql, a);
  return z ? { ...z, questions: jsonCol(z.questions) } : null;
}

// ---------- access and drip ----------
// The member's earliest active grant that includes this course: the moment the drip counts from.
export async function courseGrantedAt(db, scope, memberId, courseId) {
  const r = await db.get(`SELECT MIN(a.granted_at) AS at FROM mem_access a JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id AND oc.project_id=a.project_id
    WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT} AND oc.course_id=?`, [memberId, ...own(scope), courseId]);
  return r?.at ? new Date(r.at) : null;
}
export const hasCourse = async (db, scope, memberId, courseId) => !!(await courseGrantedAt(db, scope, memberId, courseId));
// Everything a member needs to open one lesson, or the reason they cannot. status: 404 not theirs, 423 not released yet.
export async function gate(db, scope, member, lessonId) {
  const lesson = await db.get('SELECT * FROM mem_lessons WHERE id=? AND workspace_id=? AND project_id=? AND published=1', [lessonId, ...own(scope)]);
  if (!lesson) bad('Lesson not found', 404);
  const course = await db.get("SELECT * FROM mem_courses WHERE id=? AND workspace_id=? AND project_id=? AND status='published'", [lesson.course_id, ...own(scope)]);
  if (!course) bad('Lesson not found', 404);
  const grantedAt = await courseGrantedAt(db, scope, member.id, course.id);
  if (!grantedAt) bad('Lesson not found', 404);
  const cat = await db.get('SELECT * FROM mem_categories WHERE id=? AND workspace_id=? AND project_id=?', [lesson.category_id, ...own(scope)]);
  const parent = cat?.parent_id ? await db.get('SELECT * FROM mem_categories WHERE id=? AND workspace_id=? AND project_id=?', [cat.parent_id, ...own(scope)]) : null;
  const when = availableAt([lesson, cat, parent].filter(Boolean).map((r) => ({ days: r.drip_days, on: r.drip_on })), grantedAt);
  // D-A4-108 (Batch P, flag on only): lessons in order. The order is the course's published lessons by position, the same
  // order the member's next-lesson link follows. A lesson is shut until the one before it is finished - enforced here, in
  // the gate every member action passes through, not only on the page.
  let orderBlocked = false;
  if (config.crm.membershipCourseFlow && Number(course.in_order || 0) === 1) {
    const order = await db.all('SELECT id FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? AND published=1 ORDER BY position, id', [course.id, ...own(scope)]);
    const at = order.findIndex((r) => Number(r.id) === Number(lesson.id));
    if (at > 0) {
      const donePrev = await db.get('SELECT 1 AS x FROM mem_progress WHERE member_id=? AND lesson_id=? AND workspace_id=? AND project_id=? AND completed_at IS NOT NULL', [member.id, Number(order[at - 1].id), ...own(scope)]);
      orderBlocked = !donePrev;
    }
  }
  return { lesson, course, cat, parent, grantedAt, availableAt: when, open: when.getTime() <= Date.now() && !orderBlocked, orderBlocked };
}
// The lesson after this one in the course's published order, or null (D-A4-108 auto-next).
export async function nextLessonId(db, scope, courseId, lessonId) {
  const order = await db.all('SELECT id FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? AND published=1 ORDER BY position, id', [courseId, ...own(scope)]);
  const at = order.findIndex((r) => Number(r.id) === Number(lessonId));
  return at >= 0 && order[at + 1] ? Number(order[at + 1].id) : null;
}

// ---------- credentials (certificates and badges) ----------
export async function templateRow(db, scope, id) {
  return id ? db.get('SELECT * FROM mem_cert_templates WHERE id=? AND workspace_id=? AND project_id=?', [id, ...own(scope)]) : null;
}
export async function issueCredential(db, scope, member, { kind = 'certificate', courseId = null, categoryId = null, quizId = null, lessonId = null, templateId = null, title, source = 'auto', dedupeTitle = false }) {
  // D-A4-111 (Batch P): a badge issued by title counts once per member and title, so its "have" check names the title too.
  const have = await db.get(`SELECT * FROM mem_credentials WHERE member_id=? AND workspace_id=? AND project_id=? AND kind=? AND course_id <=> ? AND category_id <=> ? AND quiz_id <=> ? AND lesson_id <=> ? AND revoked_at IS NULL${dedupeTitle ? ' AND title=?' : ''}`,
    [member.id, ...own(scope), kind, courseId, categoryId, quizId, lessonId, ...(dedupeTitle ? [String(title).slice(0, 200)] : [])]);
  if (have) return { ...have, id: Number(have.id), existed: true };
  // D-A4-109 (Batch C, flag on only): the design can say how many days the credential stays valid.
  let expiresAt = null;
  if (config.crm.membershipCertExpiry && templateId) {
    const tpl = await templateRow(db, scope, templateId);
    expiresAt = credentialExpiry(new Date(), tpl?.valid_days);
  }
  let id = null; let code = null;
  for (let i = 0; i < 4 && !id; i++) {
    code = newCredentialCode();
    try {
      const r = await db.run('INSERT INTO mem_credentials (workspace_id, project_id, member_id, kind, course_id, category_id, quiz_id, lesson_id, template_id, title, code, source, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [...own(scope), member.id, kind, courseId, categoryId, quizId, lessonId, templateId, String(title).slice(0, 200), code, source, expiresAt]);
      id = Number(r.insertId);
    } catch (e) { if (e.errno !== 1062) throw e; }
  }
  if (!id) bad('Could not make a unique certificate code. Try again.', 500);
  await notify(db, scope, member.id, { title: kind === 'badge' ? `New badge: ${title}` : `Certificate issued: ${title}`, href: `/credential/${id}`, kind: 'certificate' });
  await activity(db, scope, 'membership.credential_issued', id, `${kind}: ${title}`);
  if (kind === 'certificate' && member.contact_id != null) await emitEvent(db, scope, 'certificates_issued', member.contact_id, { course_id: courseId, category_id: categoryId, credential_id: id, member_id: Number(member.id), code });
  // D-A4-111 (Batch P, flag on only): badges raise their own trigger, the mirror of certificates_issued.
  if (kind === 'badge' && config.crm.membershipBadges && member.contact_id != null) await emitEvent(db, scope, 'badges_issued', member.contact_id, { course_id: courseId, credential_id: id, member_id: Number(member.id), code, title: String(title).slice(0, 200) });
  return { id, code, kind, title, existed: false };
}
// D-A4-111 (Batch P): issue a badge by title (the workflow step's shape). Once per member and title.
export async function issueBadgeByTitle(db, scope, member, { title, courseId = null }) {
  const t = clip(title, 200, 'Badge title', { min: 1 });
  return issueCredential(db, scope, member, { kind: 'badge', courseId, title: t, source: 'workflow', dedupeTitle: true });
}
export async function issueManual(scope, input = {}) {
  return tx(async (db) => {
    const m = await db.get('SELECT * FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.member_id, 'Member'), ...own(scope)]);
    if (!m) bad('Member not found', 404);
    const c = await readCourseRow(scope, input.course_id, db);
    const t = await templateRow(db, scope, optId(input.template_id, 'Template') ?? c.certificate_template_id);
    return issueCredential(db, scope, m, { kind: 'certificate', courseId: c.id, templateId: t?.id ?? null, title: c.title, source: 'staff' });
  });
}
export async function revokeCredential(scope, input = {}) {
  const r = await q('UPDATE mem_credentials SET revoked_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [idOf(input.credential_id, 'Credential'), ...own(scope)]);
  if (!r.affectedRows) bad('Credential not found', 404);
  return { revoked: true };
}
export async function listCredentials(scope, { limit = 200 } = {}) {
  const rows = await q(`SELECT cr.id, cr.kind, cr.title, cr.code, cr.source, cr.issued_at, cr.revoked_at, cr.expires_at, m.display_name AS member FROM mem_credentials cr JOIN mem_members m ON m.id=cr.member_id AND m.workspace_id=cr.workspace_id
    WHERE cr.workspace_id=? AND cr.project_id=? ORDER BY cr.id DESC LIMIT ?`, [...own(scope), Math.min(Number(limit) || 200, 500)]);
  // D-A4-109 (Batch C, flag on only): each row says whether it has expired, and until when it is valid.
  if (config.crm.membershipCertExpiry) for (const r of rows) r.expired = credentialExpired(r);
  return rows;
}
// ---- certificate designer ----
export async function saveTemplate(scope, input = {}) {
  const row = {
    name: clip(input.name, 120, 'Name', { min: 1 }),
    heading: clip(input.heading || 'Certificate of Completion', 120, 'Heading', { min: 1 }),
    body_text: clip(input.body_text || 'This certifies that {{member}} completed {{course}} on {{date}}.', 600, 'Body text', { min: 1 }),
    signer_name: clip(input.signer_name, 120, 'Signer') || null,
    signer_title: clip(input.signer_title, 120, 'Signer title') || null,
    accent: colorOf(input.accent),
  };
  // D-A4-112 + D-A2-108 (Batch P, flag on only): the positioned layout, the frame style and the signature image. The layout
  // is parsed (and so checked) here; the drag editor and the form both save through this one door.
  let layout = config.crm.membershipCertLayout ? {
    layout_json: input.layout_json === undefined ? undefined : layoutJson(parseLayout(input.layout_json || null)),
    frame: input.frame === undefined ? undefined : frameOf(String(input.frame || '')),
    signature_url: input.signature_url === undefined ? undefined : httpsUrl(input.signature_url, 'Signature image link'),
  } : null;
  // D-A4-109 (Batch C, flag on only): how many days a credential from this design stays valid (blank = no expiry).
  if (config.crm.membershipCertExpiry && input.valid_days !== undefined) {
    const days = String(input.valid_days ?? '').trim() === '' ? null : optInt(input.valid_days, 'Valid for (days)', { min: 1, max: 36500 });
    if (layout) layout.valid_days = days; else layout = { valid_days: days };
  }
  if (input.id) {
    const r = await q('UPDATE mem_cert_templates SET name=?, heading=?, body_text=?, signer_name=?, signer_title=?, accent=? WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL',
      [row.name, row.heading, row.body_text, row.signer_name, row.signer_title, row.accent, idOf(input.id, 'Template'), ...own(scope)]);
    if (!r.affectedRows) bad('Template not found', 404);
    if (layout) {
      const sets = []; const args = [];
      for (const [k, v] of Object.entries(layout)) if (v !== undefined) { sets.push(`${k}=?`); args.push(v); }
      if (sets.length) await q(`UPDATE mem_cert_templates SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, idOf(input.id, 'Template'), ...own(scope)]);
    }
    return { id: Number(input.id) };
  }
  const r = await q('INSERT INTO mem_cert_templates (workspace_id, project_id, name, heading, body_text, signer_name, signer_title, accent) VALUES (?,?,?,?,?,?,?,?)',
    [...own(scope), row.name, row.heading, row.body_text, row.signer_name, row.signer_title, row.accent]);
  if (layout) {
    const sets = []; const args = [];
    for (const [k, v] of Object.entries(layout)) if (v !== undefined) { sets.push(`${k}=?`); args.push(v); }
    if (sets.length) await q(`UPDATE mem_cert_templates SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, Number(r.insertId), ...own(scope)]);
  }
  return { id: Number(r.insertId) };
}
// S-204 (Batch P, flag on only): start a design from one of the four starters. The starter fills the design form's words;
// the person renames and adjusts it like any other design.
export async function saveTemplateFromStarter(scope, input = {}) {
  if (!config.crm.membershipCertStarters) bad('Certificate starters are not turned on for this install.', 403);
  const s = certStarters().find((x) => x.key === String(input.starter || ''));
  if (!s) bad('Starter not found', 404);
  return saveTemplate(scope, { name: clip(input.name || s.name, 120, 'Name', { min: 1 }), heading: s.heading, body_text: s.body_text, accent: s.accent });
}
export const listTemplates = (scope) => q('SELECT * FROM mem_cert_templates WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC', own(scope));
export async function archiveTemplate(scope, input = {}) {
  const r = await q('UPDATE mem_cert_templates SET archived_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.template_id, 'Template'), ...own(scope)]);
  if (!r.affectedRows) bad('Template not found', 404);
  return { archived: true };
}
// What a certificate says: the template's words with the member, course and date filled in. Used by the PDF and the verify page.
export async function certificateText(db, scope, cred) {
  const m = await db.get('SELECT display_name FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [cred.member_id, ...own(scope)]);
  const course = cred.course_id ? await db.get('SELECT title FROM mem_courses WHERE id=? AND workspace_id=? AND project_id=?', [cred.course_id, ...own(scope)]) : null;
  const cat = cred.category_id ? await db.get('SELECT title FROM mem_categories WHERE id=? AND workspace_id=? AND project_id=?', [cred.category_id, ...own(scope)]) : null;
  const t = (await templateRow(db, scope, cred.template_id)) || { heading: cred.kind === 'badge' ? 'Badge' : 'Certificate of Completion', body_text: 'This certifies that {{member}} completed {{course}} on {{date}}.', accent: '#1f3a5f', signer_name: null, signer_title: null };
  const date = new Date(cred.issued_at).toISOString().slice(0, 10);
  const out = { heading: t.heading, body: mergeWords(t.body_text, { member: m?.display_name || '', course: cat?.title ? `${cat.title} (${course?.title || ''})` : course?.title || cred.title, date }), accent: t.accent, signer_name: t.signer_name, signer_title: t.signer_title, member: m?.display_name || '', title: cred.title, date, code: cred.code };
  // D-A4-112 + D-A2-108 (Batch P, flag on only): the design's layout, frame and signature image ride along for cert-pdf.js.
  if (config.crm.membershipCertLayout) { out.layout = t.layout_json ? parseLayout(t.layout_json) : null; out.frame = t.frame || null; out.signature_url = t.signature_url || null; }
  // D-A4-109 (Batch C, flag on only): the credential's expiry rides along, so the PDF and the check page can say it.
  if (config.crm.membershipCertExpiry) { out.expires = cred.expires_at ? new Date(cred.expires_at).toISOString().slice(0, 10) : null; out.expired = credentialExpired(cred); }
  return out;
}
// D-A2-108 (Batch P, flag on only): issue a certificate to an email address. The member is found or added for that contact
// email, the credential is issued from the chosen design, and the certificate's public check link is queued through the
// guarded email path (queueMoneyMessage) - while sending is off it lands as a blocked draft, like every customer message.
export async function issueByEmail(scope, input = {}) {
  if (!config.crm.membershipIssueEmail) bad('Issuing by email is not turned on for this install.', 403);
  return tx(async (db) => {
    const t = await templateRow(db, scope, optId(input.template_id, 'Template'));
    if (!t) bad('Choose a certificate design', 400);
    const member = await addMember(scope, { email: input.email, name: input.name || String(input.email || '').split('@')[0] }, db);
    if (member.status !== 'active') bad('That member is blocked', 409);
    const cred = await issueCredential(db, scope, member, { kind: 'certificate', templateId: t.id, title: clip(input.title || t.name, 200, 'Title', { min: 1 }), source: 'staff' });
    let queued = { status: 'skipped', reason: 'no contact' };
    if (member.contact_id != null) {
      const c = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [member.contact_id, ...own(scope)]);
      if (c) {
        const link = `${config.appUrl}/share/verify/${cred.code}`;
        queued = await queueMoneyMessage(db, scope, c, { channel: 'email', subject: `Your certificate: ${cred.title}`, body: `Hi ${member.display_name || c.name || 'there'},\n\nYour certificate "${cred.title}" is ready. Check it here:\n${link}\n\nCertificate code: ${cred.code}` });
      }
    }
    return { credential_id: cred.id, code: cred.code, member_id: member.id, existed: !!cred.existed, email: queued.status };
  });
}

// ---------- progress ----------
async function lessonsOfCategory(db, scope, categoryId) {
  return db.all(`SELECT l.id FROM mem_lessons l WHERE l.workspace_id=? AND l.project_id=? AND l.published=1 AND (l.category_id=? OR l.category_id IN (SELECT k.id FROM mem_categories k WHERE k.parent_id=? AND k.workspace_id=? AND k.project_id=?))`,
    [...own(scope), categoryId, categoryId, ...own(scope)]);
}
async function doneIds(db, scope, memberId, ids) {
  if (!ids.length) return new Set();
  const rows = await db.all(`SELECT lesson_id FROM mem_progress WHERE member_id=? AND workspace_id=? AND project_id=? AND completed_at IS NOT NULL AND lesson_id IN (${ids.map(() => '?').join(',')})`, [memberId, ...own(scope), ...ids]);
  return new Set(rows.map((r) => Number(r.lesson_id)));
}
export async function courseProgress(db, scope, memberId, courseId) {
  const all = await db.all('SELECT id FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? AND published=1', [courseId, ...own(scope)]);
  const done = await doneIds(db, scope, memberId, all.map((l) => Number(l.id)));
  return { total: all.length, done: done.size, pct: all.length ? Math.round((done.size / all.length) * 100) : 0, doneIds: done };
}
// Marks "started" at lesson, section and course level, raising each trigger the first time only.
export async function startLesson(db, scope, member, g) {
  const { lesson, course, cat, parent } = g;
  const ins = await db.run('INSERT IGNORE INTO mem_progress (workspace_id, project_id, member_id, course_id, lesson_id) VALUES (?,?,?,?,?)', [...own(scope), member.id, course.id, lesson.id]);
  if (!ins.affectedRows) return false;
  const ev = (type, payload) => (member.contact_id != null ? emitEvent(db, scope, type, member.contact_id, { member_id: Number(member.id), course_id: Number(course.id), ...payload }) : null);
  const c = await db.run('INSERT IGNORE INTO mem_course_progress (workspace_id, project_id, member_id, course_id) VALUES (?,?,?,?)', [...own(scope), member.id, course.id]);
  if (c.affectedRows) await ev('product_started', {});
  for (const k of [cat, parent].filter(Boolean)) {
    const r = await db.run('INSERT IGNORE INTO mem_category_progress (workspace_id, project_id, member_id, course_id, category_id) VALUES (?,?,?,?,?)', [...own(scope), member.id, course.id, k.id]);
    if (r.affectedRows) await ev('category_started', { category_id: Number(k.id) });
  }
  await ev('lesson_started', { lesson_id: Number(lesson.id), category_id: Number(cat.id) });
  return true;
}
// Completes a lesson (idempotent) and cascades to the section and the course, issuing their certificates.
export async function finishLesson(db, scope, member, g) {
  const { lesson, course, cat, parent } = g;
  await startLesson(db, scope, member, g);
  const r = await db.run('UPDATE mem_progress SET completed_at=NOW(3) WHERE member_id=? AND lesson_id=? AND workspace_id=? AND project_id=? AND completed_at IS NULL', [member.id, lesson.id, ...own(scope)]);
  if (!r.affectedRows) return { completed: false };
  const ev = (type, payload) => (member.contact_id != null ? emitEvent(db, scope, type, member.contact_id, { member_id: Number(member.id), course_id: Number(course.id), ...payload }) : null);
  await ev('lesson_completed', { lesson_id: Number(lesson.id), category_id: Number(cat.id) });
  for (const k of [cat, parent].filter(Boolean)) {
    const ls = (await lessonsOfCategory(db, scope, k.id)).map((l) => Number(l.id));
    const done = await doneIds(db, scope, member.id, ls);
    if (ls.length && done.size === ls.length) {
      const m = await db.run('UPDATE mem_category_progress SET completed_at=NOW(3) WHERE member_id=? AND category_id=? AND workspace_id=? AND project_id=? AND completed_at IS NULL', [member.id, k.id, ...own(scope)]);
      if (m.affectedRows) {
        await ev('category_completed', { category_id: Number(k.id) });
        if (k.certificate_template_id) await issueCredential(db, scope, member, { kind: 'certificate', courseId: course.id, categoryId: k.id, templateId: k.certificate_template_id, title: `${k.title}, ${course.title}` });
      }
    }
  }
  const p = await courseProgress(db, scope, member.id, course.id);
  if (p.total && p.done === p.total) {
    const m = await db.run('UPDATE mem_course_progress SET completed_at=NOW(3) WHERE member_id=? AND course_id=? AND workspace_id=? AND project_id=? AND completed_at IS NULL', [member.id, course.id, ...own(scope)]);
    if (m.affectedRows) {
      await ev('product_completed', {});
      if (course.certificate_template_id) await issueCredential(db, scope, member, { kind: 'certificate', courseId: course.id, templateId: course.certificate_template_id, title: course.title });
      await notify(db, scope, member.id, { title: `You finished ${course.title}`, href: `/course/${course.id}` });
    }
  }
  return { completed: true };
}

// ---------- the member's actions ----------
function locked(g) { bad(g.orderBlocked ? 'Finish the lesson before this one first' : `This lesson opens on ${g.availableAt.toISOString().slice(0, 10)}`, 423); }
export async function openLesson(scope, member, lessonId) {
  return tx(async (db) => {
    const g = await gate(db, scope, member, lessonId);
    if (!g.open) locked(g);
    await startLesson(db, scope, member, g);
    return g;
  });
}
export async function completeLesson(scope, member, lessonId) {
  return tx(async (db) => {
    const g = await gate(db, scope, member, lessonId);
    if (!g.open) locked(g);
    if (g.lesson.kind === 'quiz') bad('Pass the quiz to finish this lesson', 409);
    if (g.lesson.kind === 'assignment') bad('Your teacher marks this lesson after reviewing your answer', 409);
    const out = await finishLesson(db, scope, member, g);
    // D-A4-108 (Batch P, flag on only): auto-next names the next lesson so the page can send the member straight to it.
    if (config.crm.membershipCourseFlow && Number(g.course.auto_next || 0) === 1) out.next_lesson_id = await nextLessonId(db, scope, g.course.id, g.lesson.id);
    return out;
  });
}
// ---------- result emails (Batch C GHL-208; flag CRM_MEMBERSHIP_RESULT_EMAILS) ----------
// Quiz and assignment results go through the guarded queue (queueMoneyMessage): to the learner, and to the optional
// admin address from the portal settings. The admin address is mailed through a contact found or made for it in
// this project, the way every queued message is addressed. While sending is off, each lands as a blocked draft.
export async function queueResultEmails(db, scope, member, { subject, body }) {
  if (member.contact_id == null) return { queued: 0 };
  const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [member.contact_id, ...own(scope)]);
  if (!contact) return { queued: 0 };
  let n = 0;
  const r = await queueMoneyMessage(db, scope, contact, { channel: 'email', subject, body });
  if (r.message_id) n++;
  const admin = (await portalSettings(scope)).result_admin_email;
  if (admin && String(admin).toLowerCase() !== String(contact.email || '').toLowerCase()) {
    let a = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND deleted_at IS NULL', [...own(scope), admin]);
    if (!a) {
      const made = await createContact(db, scope, { name: 'Membership admin', email: admin });
      a = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [made.id ?? made, scope.workspaceId]);
    }
    if (a) { const r2 = await queueMoneyMessage(db, scope, a, { channel: 'email', subject, body }); if (r2.message_id) n++; }
  }
  return { queued: n };
}
export async function attemptsOf(db, scope, quizId, memberId) {
  const r = await db.get('SELECT COUNT(*) AS n, MAX(passed) AS passed, MAX(score_pct) AS best FROM mem_quiz_attempts WHERE quiz_id=? AND member_id=? AND workspace_id=? AND project_id=?', [quizId, memberId, ...own(scope)]);
  return { n: Number(r.n), passed: !!Number(r.passed || 0), best: r.best == null ? null : Number(r.best) };
}
export async function submitQuiz(scope, member, lessonId, answers) {
  return txRetry(async (db) => {
    // Lock this member first, before any consistent read, so a second submit waits and then sees the first attempt.
    await db.get('SELECT id FROM mem_members WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [member.id, ...own(scope)]);
    const g = await gate(db, scope, member, lessonId);
    if (!g.open) locked(g);
    const quiz = await quizOf(scope, g.lesson.id, db);
    if (g.lesson.kind !== 'quiz' || !quiz) bad('Quiz not found', 404);
    const so = await attemptsOf(db, scope, quiz.id, member.id);
    if (quiz.max_attempts != null && so.n >= Number(quiz.max_attempts)) bad('You have used all your attempts on this quiz', 409);
    if (so.passed) bad('You already passed this quiz', 409);
    const result = gradeQuiz(quiz.questions, answers, quiz.pass_pct);
    await db.run('INSERT INTO mem_quiz_attempts (workspace_id, project_id, quiz_id, member_id, answers, score_pct, passed) VALUES (?,?,?,?,?,?,?)',
      [...own(scope), quiz.id, member.id, JSON.stringify(answers && typeof answers === 'object' ? answers : {}), result.score_pct, result.passed ? 1 : 0]);
    await startLesson(db, scope, member, g);
    const msg = result.passed ? `You passed ${quiz.title} with ${result.score_pct}%.` : `You scored ${result.score_pct}% on ${quiz.title}. The pass mark is ${quiz.pass_pct}%.`;
    await notify(db, scope, member.id, { title: result.passed ? 'Quiz passed' : 'Quiz result', body: msg, href: `/lesson/${g.lesson.id}` });
    // GHL-208 (Batch C, flag on only): the result email goes through the guarded queue, learner + optional admin,
    // instead of the draft-only path. The quiz's own email_learner switch still decides whether a result is emailed.
    if (Number(quiz.email_learner) && member.contact_id != null) {
      if (config.crm.membershipResultEmails) await queueResultEmails(db, scope, member, { subject: `Your result: ${quiz.title}`, body: `${msg}\n\nOpen your lesson to review the answers or try again.` });
      else await draftEmail(db, scope, member.contact_id, { subject: `Your result: ${quiz.title}`, body: `${msg}\n\nOpen your lesson to review the answers or try again.` });
    }
    if (result.passed && quiz.certificate_template_id) await issueCredential(db, scope, member, { kind: 'certificate', courseId: g.course.id, quizId: quiz.id, templateId: quiz.certificate_template_id, title: quiz.title });
    if (result.passed) await finishLesson(db, scope, member, g);
    return { ...result, attempts_used: so.n + 1, attempts_left: quiz.max_attempts == null ? null : Number(quiz.max_attempts) - so.n - 1 };
  });
}
export async function submitAssignment(scope, member, lessonId, body) {
  return tx(async (db) => {
    const g = await gate(db, scope, member, lessonId);
    if (!g.open) locked(g);
    if (g.lesson.kind !== 'assignment') bad('This lesson takes no written answer', 409);
    const text = clip(body, 8000, 'Your answer', { min: 1 });
    const open = await db.get("SELECT id FROM mem_submissions WHERE lesson_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status IN ('submitted','passed') LIMIT 1", [g.lesson.id, member.id, ...own(scope)]);
    if (open) bad('You already sent an answer for this lesson', 409);
    const r = await db.run('INSERT INTO mem_submissions (workspace_id, project_id, course_id, lesson_id, member_id, body) VALUES (?,?,?,?,?,?)', [...own(scope), g.course.id, g.lesson.id, member.id, text]);
    await startLesson(db, scope, member, g);
    await activity(db, scope, 'membership.assignment_submitted', r.insertId, `${member.display_name}: ${g.lesson.title}`);
    return { id: Number(r.insertId) };
  });
}
export async function listSubmissions(scope, { status = 'submitted' } = {}) {
  return q(`SELECT s.id, s.status, s.body, s.feedback, s.created_at, m.display_name AS member, l.title AS lesson, c.title AS course FROM mem_submissions s
    JOIN mem_members m ON m.id=s.member_id AND m.workspace_id=s.workspace_id JOIN mem_lessons l ON l.id=s.lesson_id AND l.workspace_id=s.workspace_id JOIN mem_courses c ON c.id=s.course_id AND c.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.status=? ORDER BY s.id DESC LIMIT 200`, [...own(scope), status]);
}
export async function gradeSubmission(scope, input = {}) {
  return tx(async (db) => {
    const s = await db.get('SELECT * FROM mem_submissions WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.submission_id, 'Answer'), ...own(scope)]); // locked: two graders cannot both pass one answer and issue two certificates
    if (!s) bad('Answer not found', 404);
    if (s.status !== 'submitted') bad('That answer was already marked', 409);
    const status = enumOf(input.status, ['passed', 'failed'], 'Verdict');
    const feedback = clip(input.feedback, 2000, 'Feedback') || null;
    await db.run('UPDATE mem_submissions SET status=?, feedback=?, graded_by=?, graded_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [status, feedback, scope.userId ?? null, s.id, ...own(scope)]);
    const member = await db.get('SELECT * FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [s.member_id, ...own(scope)]);
    const lesson = await lessonRow(db, scope, s.lesson_id);
    await notify(db, scope, member.id, { title: status === 'passed' ? `Assignment passed: ${lesson.title}` : `Assignment needs another try: ${lesson.title}`, body: feedback || '', href: `/lesson/${lesson.id}` });
    // GHL-208 (Batch C, flag on only): the graded result also goes through the guarded queue, learner + admin.
    if (config.crm.membershipResultEmails && member.contact_id != null) {
      await queueResultEmails(db, scope, member, { subject: status === 'passed' ? `Assignment passed: ${lesson.title}` : `Assignment needs another try: ${lesson.title}`, body: `${status === 'passed' ? `Your answer to ${lesson.title} was marked passed.` : `Your answer to ${lesson.title} needs another try.`}${feedback ? `\n\nFeedback: ${feedback}` : ''}\n\nOpen your lesson to see more.` });
    }
    if (status === 'passed') {
      // W8.1 GHL-209 (flag on only): the assignment's own certificate design, if the lesson has one.
      if (config.crm.membershipAssignmentCertificate && lesson.certificate_template_id != null) {
        const t = await templateRow(db, scope, lesson.certificate_template_id);
        if (t) await issueCredential(db, scope, member, { kind: 'certificate', courseId: lesson.course_id, lessonId: lesson.id, templateId: t.id, title: lesson.title, source: 'auto' });
      }
      const g = await gate(db, scope, member, lesson.id);
      await finishLesson(db, scope, member, g);
    }
    return { id: Number(s.id), status };
  });
}

// ---------- lesson comments (Batch C D-A4-113; flag CRM_MEMBERSHIP_LESSON_COMMENTS) ----------
// Comments under a lesson, separate from community comments: the lesson's own mode decides (off shows nothing,
// locked shows the thread but takes no new comment, on is open). A member comments only on a lesson they can open;
// the daily cap is the community one. Staff hide, restore or remove from the course editor.
export const lessonCommentsOn = () => config.crm.membershipLessonComments === true;
export async function listLessonComments(scope, member, lessonId) {
  if (!lessonCommentsOn()) bad('Lesson comments are not turned on for this install.', 403);
  return tx(async (db) => {
    const g = await gate(db, scope, member, lessonId);
    const mode = COMMENT_MODES.includes(g.lesson.comments_mode) ? g.lesson.comments_mode : 'on';
    if (mode === 'off' || !g.open) return { mode, comments: [] };
    const rows = await db.all(`SELECT c.id, c.body, c.created_at, c.member_id, m.display_name AS author FROM mem_lesson_comments c JOIN mem_members m ON m.id=c.member_id AND m.workspace_id=c.workspace_id
      WHERE c.lesson_id=? AND c.workspace_id=? AND c.project_id=? AND c.status='visible' ORDER BY c.id`, [g.lesson.id, ...own(scope)]);
    return { mode, comments: rows.map((c) => ({ id: Number(c.id), body: c.body, author: c.author || 'Member', mine: Number(c.member_id) === Number(member.id), created_at: c.created_at })) };
  });
}
export async function postLessonComment(scope, member, lessonId, bodyRaw) {
  if (!lessonCommentsOn()) bad('Lesson comments are not turned on for this install.', 403);
  return tx(async (db) => {
    const g = await gate(db, scope, member, lessonId);
    if (!g.open) locked(g);
    const mode = COMMENT_MODES.includes(g.lesson.comments_mode) ? g.lesson.comments_mode : 'on';
    if (mode === 'off') bad('Comments are turned off for this lesson', 404);
    if (mode === 'locked') bad('Comments are locked for this lesson', 409);
    const body = clip(bodyRaw, 3000, 'Comment', { min: 1 });
    const n = await db.get('SELECT COUNT(*) AS n FROM mem_lesson_comments WHERE member_id=? AND workspace_id=? AND project_id=? AND created_at > (NOW(3) - INTERVAL 1 DAY)', [member.id, ...own(scope)]);
    if (Number(n.n) >= LESSON_COMMENTS_PER_DAY) bad('That is a lot of comments today. Try again tomorrow.', 429);
    const r = await db.run('INSERT INTO mem_lesson_comments (workspace_id, project_id, lesson_id, member_id, body) VALUES (?,?,?,?,?)', [...own(scope), g.lesson.id, member.id, body]);
    return { id: Number(r.insertId) };
  });
}
export async function listLessonCommentsStaff(scope, lessonId) {
  if (!lessonCommentsOn()) bad('Lesson comments are not turned on for this install.', 403);
  const l = await lessonRow({ get: one }, scope, lessonId);
  const rows = await q(`SELECT c.id, c.body, c.status, c.created_at, m.display_name AS author FROM mem_lesson_comments c JOIN mem_members m ON m.id=c.member_id AND m.workspace_id=c.workspace_id
    WHERE c.lesson_id=? AND c.workspace_id=? AND c.project_id=? ORDER BY c.id DESC LIMIT 200`, [l.id, ...own(scope)]);
  return rows.map((c) => ({ ...c, id: Number(c.id) }));
}
export async function moderateLessonComment(scope, input = {}) {
  if (!lessonCommentsOn()) bad('Lesson comments are not turned on for this install.', 403);
  const action = enumOf(input.action, ['hide', 'restore', 'remove'], 'Action');
  const status = action === 'restore' ? 'visible' : action === 'hide' ? 'hidden' : 'removed';
  const r = await q('UPDATE mem_lesson_comments SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.comment_id, 'Comment'), ...own(scope)]);
  if (!r.affectedRows) bad('Comment not found', 404);
  return { id: Number(input.comment_id), status };
}

// ---------- import (JSON) ----------
const MAX_IMPORT_CATEGORIES = 40; const MAX_IMPORT_LESSONS = 400;
export async function importCourse(scope, input = {}) {
  let doc = input.json ?? input.course;
  if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch { bad('The file is not valid JSON'); } }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.categories)) bad('Expected { "title": "...", "categories": [ { "title": "...", "lessons": [ ... ] } ] }');
  if (doc.categories.length > MAX_IMPORT_CATEGORIES) bad(`Import up to ${MAX_IMPORT_CATEGORIES} sections at a time`);
  const flat = [];
  for (const k of doc.categories) {
    flat.push(k);
    for (const sk of Array.isArray(k?.categories) ? k.categories : []) flat.push(sk);
  }
  const lessonCount = flat.reduce((a, k) => a + (Array.isArray(k?.lessons) ? k.lessons.length : 0), 0);
  if (lessonCount > MAX_IMPORT_LESSONS) bad(`Import up to ${MAX_IMPORT_LESSONS} lessons at a time`);
  const made = await saveCourse(scope, { title: doc.title, description: doc.description, cover_url: doc.cover_url });
  let lessons = 0;
  for (const k of doc.categories) {
    if (!k || typeof k !== 'object') bad('A section is not valid');
    const cat = await saveCategory(scope, { course_id: made.id, title: k.title });
    const put = async (list, catId) => { for (const l of Array.isArray(list) ? list : []) { await saveLesson(scope, { course_id: made.id, category_id: catId, title: l?.title, kind: ['quiz'].includes(l?.kind) ? 'text' : l?.kind, body: l?.body, media_url: l?.media_url, published: l?.published }); lessons++; } };
    await put(k.lessons, cat.id);
    for (const sk of Array.isArray(k.categories) ? k.categories : []) {
      const sub = await saveCategory(scope, { course_id: made.id, parent_id: cat.id, title: sk?.title });
      await put(sk?.lessons, sub.id);
    }
  }
  await q('INSERT INTO mem_import_log (workspace_id, project_id, course_id, source, lessons, created_by) VALUES (?,?,?,?,?,?)', [...own(scope), made.id, String(input.source || 'json').slice(0, 40), lessons, scope.userId ?? null]);
  return { course_id: made.id, lessons };
}

// ---------- copy a course (content only: no members, progress, access or credentials) ----------
// Sections go in parents first, then their sub-sections; lessons and quizzes follow. The copy is a draft.
export async function copyCourse(scope, input = {}) {
  return tx(async (db) => {
    const src = await readCourseRow(scope, input.course_id, db);
    const title = clip(input.title || `Copy of ${src.title}`, 160, 'Title', { min: 1 });
    const r = await db.run("INSERT INTO mem_courses (workspace_id, project_id, title, description, cover_url, welcome_badge, certificate_template_id, upsell_offer_id, status, created_by, auto_next, in_order) VALUES (?,?,?,?,?,?,?,NULL,'draft',?,?,?)",
      [...own(scope), title, src.description, src.cover_url, src.welcome_badge, src.certificate_template_id, scope.userId ?? null, Number(src.auto_next || 0), Number(src.in_order || 0)]);
    const courseId = Number(r.insertId);
    const cats = await db.all('SELECT * FROM mem_categories WHERE course_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [src.id, ...own(scope)]);
    const catMap = new Map();
    for (const top of [true, false]) {
      for (const k of cats.filter((x) => (x.parent_id == null) === top)) {
        const parent = k.parent_id == null ? null : (catMap.get(Number(k.parent_id)) ?? null);
        const ins = await db.run('INSERT INTO mem_categories (workspace_id, project_id, course_id, parent_id, title, position, drip_days, drip_on, certificate_template_id) VALUES (?,?,?,?,?,?,?,?,?)',
          [...own(scope), courseId, parent, k.title, k.position, k.drip_days, k.drip_on, k.certificate_template_id]);
        catMap.set(Number(k.id), Number(ins.insertId));
      }
    }
    const lessons = await db.all('SELECT * FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [src.id, ...own(scope)]);
    const lessonMap = new Map();
    for (const l of lessons) {
      const catId = catMap.get(Number(l.category_id));
      if (!catId) bad('A lesson sits in a section that is missing');
      const ins = await db.run('INSERT INTO mem_lessons (workspace_id, project_id, course_id, category_id, title, kind, body, media_url, position, drip_days, drip_on, published, site_page_id, thumbnail_url) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [...own(scope), courseId, catId, l.title, l.kind, l.body, l.media_url, l.position, l.drip_days, l.drip_on, l.published, l.site_page_id ?? null, l.thumbnail_url ?? null]);
      lessonMap.set(Number(l.id), Number(ins.insertId));
    }
    const quizzes = await db.all('SELECT * FROM mem_quizzes WHERE course_id=? AND workspace_id=? AND project_id=?', [src.id, ...own(scope)]);
    for (const z of quizzes) {
      const lessonId = lessonMap.get(Number(z.lesson_id));
      if (!lessonId) continue;
      await db.run('INSERT INTO mem_quizzes (workspace_id, project_id, course_id, lesson_id, title, questions, pass_pct, max_attempts, email_learner, certificate_template_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [...own(scope), courseId, lessonId, z.title, JSON.stringify(jsonCol(z.questions, [])), z.pass_pct, z.max_attempts, z.email_learner, z.certificate_template_id]);
    }
    await activity(db, scope, 'membership.course_copied', courseId, title);
    return { id: courseId, sections: cats.length, lessons: lessons.length, quizzes: quizzes.length };
  });
}

// ---------- course announcement (portal notice; email only as a draft) ----------
// Everyone who can open the course gets a notice in the member portal. Nothing is emailed: with email on, a draft goes to Conversations.
export async function announceCourse(scope, input = {}) {
  return tx(async (db) => {
    const c = await readCourseRow(scope, input.course_id, db);
    const title = clip(input.title, 160, 'Title', { min: 1 });
    const body = clip(input.body, 600, 'Message') || '';
    const audience = await db.all(`SELECT DISTINCT m.id, m.contact_id FROM mem_access a
        JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id AND oc.project_id=a.project_id
        JOIN mem_members m ON m.id=a.member_id AND m.workspace_id=a.workspace_id AND m.project_id=a.project_id
        WHERE oc.course_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT} AND m.status='active' ORDER BY m.id LIMIT 2000`, [c.id, ...own(scope)]);
    for (const m of audience) await notify(db, scope, m.id, { title, body, href: `/course/${c.id}` });
    let drafts = 0;
    if (flag(input.email)) {
      for (const m of audience) {
        if (m.contact_id == null) continue;
        const d = await draftEmail(db, scope, m.contact_id, { subject: title, body: body || title });
        if (d?.drafted) drafts++;
      }
    }
    return { portal_notices: audience.length, email_drafts: drafts };
  });
}

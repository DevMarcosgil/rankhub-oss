// src/memberships/workflow.js - the workflow side of the memberships area (GHL parity wave 2, lane 10).
// src/crm/workflows.js calls these few functions and nothing else (lane 9 owns that file; its edit here is one import and four small hooks):
//   activateCatalog(TRIGGERS, ACTIONS)   flips the course, community and certificate triggers and actions from planned to live, adds the two
//                                        private-channel actions the catalogue did not list, and returns the filter, field and required-field tables
//   runMembershipAction(...)             executes one of the six actions for the run's contact; returns null for any other step type
// Events are raised where the change is written (courses.js, access.js, groups-core.js) with the event type equal to the trigger key, and a
// payload whose keys are the trigger's filters, so workflows.js matches() needs no change.
import { memberForContact, notify } from './members.js';
import { grantOffer, revokeOffer } from './access.js';
import { joinGroup, leaveGroup, grantChannel, revokeChannel } from './groups-core.js';
import { hasCourse, readCourseRow, templateRow, issueCredential, issueBadgeByTitle } from './courses.js';
import { w44On } from '../crm/workflow-w44.js';
import { config } from '../config.js';

export const MEMBERSHIP_TRIGGERS = [
  'category_started', 'category_completed', 'lesson_started', 'lesson_completed', 'new_signup', 'offer_access_granted', 'offer_access_removed',
  'product_access_granted', 'product_access_removed', 'product_started', 'product_completed', 'user_login',
  'group_access_granted', 'group_access_revoked', 'private_channel_access_granted', 'private_channel_access_revoked', 'leaderboard_level_changed',
  'certificates_issued',
];
// Batch P (D-A4-111): the badges-issued trigger flips live only with CRM_MEMBERSHIP_BADGES on (see activateCatalog).
export const BADGE_TRIGGER = 'badges_issued';
// Batch C (D-A4-137): the community post / comment triggers flip live only with CRM_COMMUNITY_EVENTS on, and the two
// join triggers of D-A4-103 ride the join-requests switch (CRM_COMMUNITY_JOIN_REQUESTS), like the feature they report.
export const COMMUNITY_TRIGGERS = ['community_post_created', 'community_comment_created'];
export const JOIN_TRIGGERS = ['group_join_requested', 'group_join_rejected'];
export const communityEventsOn = () => config.crm.communityEvents === true;
export const joinTriggersOn = () => config.crm.communityJoinRequests === true;
export const MEMBERSHIP_ACTIONS = ['course_grant_offer', 'course_revoke_offer', 'grant_group_access', 'revoke_group_access', 'grant_channel_access', 'revoke_channel_access'];
// W4.4 D-A3-056: the Issue Certificate step. Its switch is read when the step is checked or run (CRM_WORKFLOW_ISSUE_CERTIFICATE), so off, it is unknown.
export const issueCertificateOn = () => w44On('workflowIssueCertificate');
// Batch P: the Issue Badge step (D-A4-111) and the Notify Member step (D-A4-147), each with its own switch, read the same way.
export const issueBadgeOn = () => config.crm.membershipBadges === true;
export const notifyMemberOn = () => config.crm.membersNotifyAction === true;

// The payload keys each trigger carries, offered as filters. A "product" in the catalogue wording is a course.
export const MEMBERSHIP_FILTERS = {
  category_started: ['course_id', 'category_id'], category_completed: ['course_id', 'category_id'],
  lesson_started: ['course_id', 'lesson_id'], lesson_completed: ['course_id', 'lesson_id'],
  new_signup: ['offer_id', 'course_id'], offer_access_granted: ['offer_id'], offer_access_removed: ['offer_id'],
  product_access_granted: ['course_id', 'offer_id'], product_access_removed: ['course_id', 'offer_id'], product_started: ['course_id'], product_completed: ['course_id'],
  user_login: [],
  group_access_granted: ['group_id'], group_access_revoked: ['group_id'],
  private_channel_access_granted: ['group_id', 'channel_id'], private_channel_access_revoked: ['group_id', 'channel_id'],
  leaderboard_level_changed: ['group_id', 'level'], certificates_issued: ['course_id'], badges_issued: ['course_id'],
  group_join_requested: ['group_id', 'member_id'], group_join_rejected: ['group_id', 'member_id'],
  community_post_created: ['group_id', 'channel_id', 'member_id'], community_comment_created: ['group_id', 'channel_id', 'member_id'],
};
export const MEMBERSHIP_FIELDS = {
  course_grant_offer: [['offer_id', 'Offer (the number shown on Memberships > Offers)', 'number']],
  course_revoke_offer: [['offer_id', 'Offer (the number shown on Memberships > Offers)', 'number']],
  grant_group_access: [['group_id', 'Group (the number shown on Memberships > Communities)', 'number']],
  revoke_group_access: [['group_id', 'Group (the number shown on Memberships > Communities)', 'number']],
  grant_channel_access: [['channel_id', 'Private channel (the number shown on the group page)', 'number']],
  revoke_channel_access: [['channel_id', 'Private channel (the number shown on the group page)', 'number']],
  issue_certificate: [['course_id', 'Course (the number shown on Memberships > Courses)', 'number']],
  issue_badge: [['course_id', 'Course (optional; the number shown on Memberships > Courses)', 'number'], ['title', 'Badge title', 'text']],
  notify_member: [['course_id', 'Link to a course (optional; its number)', 'number'], ['group_id', 'Or link to a group (optional; its number)', 'number'], ['title', 'Notice title', 'text'], ['body', 'Notice text', 'text']],
};
export const MEMBERSHIP_REQUIRED = {
  course_grant_offer: ['offer_id'], course_revoke_offer: ['offer_id'], grant_group_access: ['group_id'], revoke_group_access: ['group_id'],
  grant_channel_access: ['channel_id'], revoke_channel_access: ['channel_id'], issue_certificate: ['course_id'],
  issue_badge: ['title'], notify_member: ['title'],
};
const EXTRA_ACTIONS = [
  { kind: 'action', key: 'grant_channel_access', label: 'Grant private channel access', category: 'Communities', status: 'live', flag: null, what: 'Adds the contact to a private channel of a community group (and to the group if they are not in it).' },
  { kind: 'action', key: 'issue_certificate', label: 'Issue certificate', category: 'Memberships', status: 'live', flag: null, what: 'Issues the course certificate once to a contact who holds the course, and never again after it was revoked. The step itself e-mails nothing and sends no message. Issuing a certificate raises the certificates-issued event, so another workflow that starts on that trigger can run, and that workflow may send. Off unless CRM_WORKFLOW_ISSUE_CERTIFICATE is on.' },
  { kind: 'action', key: 'issue_badge', label: 'Issue badge', category: 'Memberships', status: 'live', flag: null, what: 'Issues a named badge once per contact and title. Issuing a badge raises the badges-issued event. The step itself e-mails nothing. Off unless CRM_MEMBERSHIP_BADGES is on.' },
  { kind: 'action', key: 'notify_member', label: 'Notify member', category: 'Memberships', status: 'live', flag: null, what: 'Writes a notice in the member portal for the contact (a title, a text, and a link to a course or a group). A contact who is not a member is skipped. Nothing is emailed by the step itself. Off unless CRM_MEMBERS_NOTIFY_ACTION is on.' },
  { kind: 'action', key: 'revoke_channel_access', label: 'Revoke private channel access', category: 'Communities', status: 'live', flag: null, what: 'Removes the contact from a private channel. Group membership is unchanged.' },
];
export function activateCatalog(TRIGGERS, ACTIONS) {
  for (const k of MEMBERSHIP_TRIGGERS) { const t = TRIGGERS.get(k); if (t) t.status = 'live'; }
  // D-A4-111 (Batch P): the badges-issued trigger is live only with its flag on; off, it stays as the catalogue has it.
  if (issueBadgeOn()) { const t = TRIGGERS.get(BADGE_TRIGGER); if (t) t.status = 'live'; }
  // D-A4-137 + D-A4-103 (Batch C): the community and join triggers, each live only with its own switch on.
  if (communityEventsOn()) for (const k of COMMUNITY_TRIGGERS) { const t = TRIGGERS.get(k); if (t) t.status = 'live'; }
  if (joinTriggersOn()) for (const k of JOIN_TRIGGERS) { const t = TRIGGERS.get(k); if (t) t.status = 'live'; }
  for (const k of MEMBERSHIP_ACTIONS) { const a = ACTIONS.get(k); if (a) a.status = 'live'; }
  for (const a of EXTRA_ACTIONS) if (!ACTIONS.has(a.key)) ACTIONS.set(a.key, a);
}

const asId = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
// db is the step's transaction. A missing offer, group or channel is a failed step with a plain message, never a thrown error.
export async function runMembershipAction(db, scope, run, step, contact, { dry = false, next = '' } = {}) {
  if (step.type === 'issue_certificate') return issueCertificateOn() ? issueCertificateStep(db, scope, run, step, contact, { dry, next }) : null;
  if (step.type === 'issue_badge') return issueBadgeOn() ? issueBadgeStep(db, scope, run, step, contact, { dry, next }) : null;
  if (step.type === 'notify_member') return notifyMemberOn() ? notifyMemberStep(db, scope, run, step, contact, { dry, next }) : null;
  if (!MEMBERSHIP_ACTIONS.includes(step.type)) return null;
  const cfg = step.config || {};
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  const skipped = (detail) => ({ outcome: 'skipped', detail, next });
  const failed = (detail) => ({ outcome: 'failed', detail, next: '' });
  const id = asId(cfg.offer_id ?? cfg.group_id ?? cfg.channel_id);
  if (!id) return failed('The step has no number to act on');
  const s = { workspaceId: scope.workspaceId, projectId: run.project_id ?? scope.projectId, userId: null };
  try {
    if (dry) return ok(`Would ${step.type.replace(/_/g, ' ')} ${id} for ${contact.name || 'the contact'}`);
    const m = await memberForContact(db, s, contact.id);
    const opts = { source: 'workflow' };
    switch (step.type) {
      case 'course_grant_offer': { const r = await grantOffer(db, s, m.id, id, opts); return r.granted ? ok(`Granted offer ${id}: ${r.courses} course(s), ${r.groups} group(s)`) : skipped(`Already holds offer ${id}`); }
      case 'course_revoke_offer': { const r = await revokeOffer(db, s, m.id, id, opts); return r.revoked ? ok(`Revoked offer ${id}`) : skipped(`Did not hold offer ${id}`); }
      case 'grant_group_access': { const r = await joinGroup(db, s, m.id, id, opts); return r.joined ? ok(`Added to group ${id}`) : skipped(`Already in group ${id}`); }
      case 'revoke_group_access': { const r = await leaveGroup(db, s, m.id, id, opts); return r.left ? ok(`Removed from group ${id}`) : skipped(`Was not in group ${id}`); }
      case 'grant_channel_access': { const r = await grantChannel(db, s, m.id, id, opts); return r.granted ? ok(`Added to private channel ${id}`) : skipped(`Already in channel ${id}`); }
      case 'revoke_channel_access': { const r = await revokeChannel(db, s, m.id, id, opts); return r.revoked ? ok(`Removed from channel ${id}`) : skipped(`Was not in channel ${id}`); }
      default: return null;
    }
  } catch (e) {
    if (e.crm) return failed(e.message); // 404 / 409 from the memberships rules: a plain message on the run log
    throw e;
  }
}

// W4.4 D-A3-056: issue the course certificate to a contact who holds the course. In-app only: the member gets the usual notice and
// nothing is e-mailed. A contact who is not a member, or does not hold the course, is skipped. A second run finds the certificate
// already issued (issueCredential returns it) and is skipped. A dry run writes nothing.
async function issueCertificateStep(db, scope, run, step, contact, { dry = false, next = '' } = {}) {
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  const skipped = (detail) => ({ outcome: 'skipped', detail, next });
  const failed = (detail) => ({ outcome: 'failed', detail, next: '' });
  const courseId = asId(step.config?.course_id);
  if (!courseId) return failed('The step has no course number');
  const s = { workspaceId: scope.workspaceId, projectId: run.project_id ?? scope.projectId, userId: null };
  if (dry) return ok(`Would issue the certificate for course ${courseId} to ${contact.name || 'the contact'}`);
  try {
    const course = await readCourseRow(s, courseId, db);
    const m = await db.get('SELECT * FROM mem_members WHERE project_id=? AND contact_id=? AND workspace_id=?', [s.projectId, contact.id, s.workspaceId]);
    if (!m) return skipped(`${contact.name || 'The contact'} is not a member`);
    // any certificate for this course, revoked ones included, counts as issued: a revoked one is not issued again
    const prior = await db.get('SELECT id, revoked_at FROM mem_credentials WHERE member_id=? AND workspace_id=? AND project_id=? AND kind=? AND course_id=? AND lesson_id IS NULL ORDER BY id LIMIT 1', [m.id, s.workspaceId, s.projectId, 'certificate', courseId]);
    if (prior) return skipped(prior.revoked_at ? `Certificate for course ${courseId} was revoked, so it was not issued again` : `Certificate for course ${courseId} was already issued`);
    if (!(await hasCourse(db, s, m.id, courseId))) return skipped(`Does not hold course ${courseId}`);
    const t = await templateRow(db, s, course.certificate_template_id);
    const cred = await issueCredential(db, s, m, { kind: 'certificate', courseId: course.id, templateId: t?.id ?? null, title: course.title, source: 'workflow' });
    return cred.existed ? skipped(`Certificate for course ${courseId} was already issued`) : ok(`Issued the certificate for course ${courseId}`);
  } catch (e) { return failed(String(e?.message || 'Could not issue the certificate').slice(0, 200)); }
}

// D-A4-111 (Batch P): issue a named badge to the contact's member, once per contact and title. A contact who is not a
// member is skipped (the step never creates a member). A dry run writes nothing.
async function issueBadgeStep(db, scope, run, step, contact, { dry = false, next = '' } = {}) {
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  const skipped = (detail) => ({ outcome: 'skipped', detail, next });
  const failed = (detail) => ({ outcome: 'failed', detail, next: '' });
  const title = String(step.config?.title || '').trim();
  if (!title) return failed('The step has no badge title');
  const courseId = asId(step.config?.course_id);
  const s = { workspaceId: scope.workspaceId, projectId: run.project_id ?? scope.projectId, userId: null };
  if (dry) return ok(`Would issue the badge "${title}" to ${contact.name || 'the contact'}`);
  try {
    const m = await db.get('SELECT * FROM mem_members WHERE project_id=? AND contact_id=? AND workspace_id=?', [s.projectId, contact.id, s.workspaceId]);
    if (!m) return skipped(`${contact.name || 'The contact'} is not a member`);
    if (courseId && !(await hasCourse(db, s, m.id, courseId))) return skipped(`Does not hold course ${courseId}`);
    const cred = await issueBadgeByTitle(db, s, m, { title, courseId });
    return cred.existed ? skipped(`Badge "${title}" was already issued`) : ok(`Issued the badge "${title}"`);
  } catch (e) { if (e.crm) return failed(e.message); throw e; }
}

// D-A4-147 (Batch P): write a portal notice for the contact's member. A contact who is not a member is skipped with the
// reason (the step never creates a member). The notice may link to a course or a group the member can open.
async function notifyMemberStep(db, scope, run, step, contact, { dry = false, next = '' } = {}) {
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  const skipped = (detail) => ({ outcome: 'skipped', detail, next });
  const failed = (detail) => ({ outcome: 'failed', detail, next: '' });
  const cfg = step.config || {};
  const title = String(cfg.title || '').trim();
  if (!title) return failed('The step has no notice title');
  const s = { workspaceId: scope.workspaceId, projectId: run.project_id ?? scope.projectId, userId: null };
  if (dry) return ok(`Would notify ${contact.name || 'the contact'}: ${title}`);
  try {
    const m = await db.get('SELECT * FROM mem_members WHERE project_id=? AND contact_id=? AND workspace_id=?', [s.projectId, contact.id, s.workspaceId]);
    if (!m) return skipped(`${contact.name || 'The contact'} is not a member, so no notice was written`);
    const courseId = asId(cfg.course_id); const groupId = asId(cfg.group_id);
    const href = courseId ? `/course/${courseId}` : groupId ? `/group/${groupId}` : '';
    await notify(db, s, m.id, { title: title.slice(0, 160), body: String(cfg.body || '').slice(0, 600), href, kind: 'notice' });
    return ok(`Notice written for ${contact.name || 'the member'}: ${title}`);
  } catch (e) { if (e.crm) return failed(e.message); throw e; }
}

// W4.4: the course an Issue Certificate step names must be a course of this workspace and project. Checked at save and at publish.
// Returns one plain message per step that names another project's course (or a course that does not exist).
export async function issueCertificateProblems(db, scope, def) {
  const out = [];
  for (const [i, st] of (def?.steps || []).entries()) {
    if (!st || st.type !== 'issue_certificate') continue;
    const id = asId(st.config?.course_id);
    if (!id) continue; // a missing or mistyped number is the step check's own message
    const row = await db.get('SELECT id FROM mem_courses WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!row) out.push(`Step ${i + 1} (Issue certificate): course ${id} is not a course in this project`);
  }
  return out;
}

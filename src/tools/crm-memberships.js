// Memberships app (GHL parity wave 2, lane 10), laid out like GoHighLevel's Memberships with our own words:
// Courses | Offers | Members | Communities | Certificates | Settings. Courses hold sections and lessons (drip, quizzes, assignments);
// offers decide who gets which course or group; members log in to a portal through a private link; communities have channels, posts,
// moderation and a leaderboard; certificates are issued when a course or section is finished.
// Nothing here charges a card or sends a message: a result email is a draft in Conversations, and a login link is shown once for the
// team to hand over. Owner/admin change settings and delete; any member with write access runs the rest.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { config } from '../config.js';
import { withFlags } from '../context.js';
import { q } from '../db.js';
import * as members from '../memberships/members.js';
import * as courses from '../memberships/courses.js';
import * as access from '../memberships/access.js';
import * as community from '../memberships/community.js';
import * as purchase from '../memberships/purchase.js'; // Batch C: the course editor's checkout read (D-A4-105)
import * as reports from '../memberships/reports.js';
import * as analytics from '../memberships/community-analytics.js'; // W8.3 D-A4-122
import * as skool from '../memberships/community-import.js'; // W8.3 D-A4-121
import * as domains from '../sites/domains.js'; // Batch P S-086: portal domain assignment
import { CrmError } from '../crm/store.js';

const OWNER = new Set(['import-community', 'save-settings', 'save-portal-areas', 'delete-lesson', 'delete-category', 'revoke-credential', 'import-course', 'set-member-status']);
const DONE = {
  'save-course': 'Course saved.', 'save-course-tags': 'Course tags saved.', 'set-course-status': 'Course status changed.', 'save-category': 'Section saved.', 'delete-category': 'Section deleted.', 'save-lesson': 'Lesson saved.', 'delete-lesson': 'Lesson deleted.', 'move-item': 'Order changed.',
  'save-quiz': 'Quiz saved.', 'copy-course': 'Course copied as a draft. Members, progress and access were not copied.', 'announce-course': 'Announcement sent to the course members in the portal.', 'apply-quiz-template': 'Quiz questions loaded from the template. Replace them with your own before you publish.', 'import-course': 'Course imported as a draft.',
  'save-offer': 'Offer saved.', 'grant-offer': 'Offer granted.', 'revoke-offer': 'Offer revoked.',
  'add-member': 'Member added.', 'set-member-status': 'Member updated.', 'make-link': 'Login link made. Copy it below: it is shown once. Nothing was emailed.', 'revoke-links': 'Every login link of this member is turned off.', 'send-notice': 'Notice sent to the portal.',
  'save-group': 'Group saved.', 'set-group-status': 'Group updated.', 'save-channel': 'Channel saved.', 'archive-channel': 'Channel archived.', 'add-group-member': 'Member added to the group.', 'remove-group-member': 'Member removed from the group.',
  'grant-channel': 'Private channel access granted.', 'revoke-channel': 'Private channel access removed.', 'save-unlock': 'Unlock rule saved.', 'delete-unlock': 'Unlock rule deleted.', 'moderate': 'Done.', 'decide-join': 'Request decided.','dismiss-report': 'Report dismissed.', 'staff-post': 'Posted.', 'staff-comment': 'Comment added.',
  'save-template': 'Certificate design saved.', 'archive-template': 'Design archived.', 'issue-certificate': 'Certificate issued.', 'revoke-credential': 'Credential turned off.', 'grade-submission': 'Answer marked.', 'save-settings': 'Settings saved.', 'save-portal-areas': 'Portal areas saved.', 'contact-grant-offer': 'Offer granted to this contact in the member portal.', 'contact-add-group': 'Contact added to the community.', 'import-community': 'Import done. Members, joins and posts are in the community.',
  // Batch P
  'save-lesson-captions': 'Captions saved.', 'issue-by-email': 'Certificate issued. Its link was queued through the guarded email path (a draft while sending is off).', 'save-template-starter': 'Design started from the pick. It is a draft: check the words, then save.',
  'send-invite': 'Invite queued through the guarded email path (a draft while sending is off).', 'start-live': 'The group is live. Members see the Join button.', 'end-live': 'Live session ended.', 'set-file-shared': 'File sharing updated.', 'assign-portal-domain': 'Portal domain updated.',
  // Batch C
  'moderate-lesson-comment': 'Lesson comment updated.',
};
const TABS = [['courses', 'Courses'], ['offers', 'Offers'], ['members', 'Members'], ['communities', 'Communities'], ['certificates', 'Certificates'], ['reports', 'Reports'], ['settings', 'Settings']];
const link = (ctx, extra = {}) => `/crm/memberships?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const TAB_OF = (a) => (/lesson-comment/.test(a) ? 'courses' : /group|channel|unlock|moderate|report|staff-|import-community|live/.test(a) ? 'communities' : /course|category|lesson|move-item|quiz/.test(a) ? 'courses' : /offer/.test(a) ? 'offers'
  : /member|link|notice|invite|file-shared/.test(a) ? 'members' : /template|certificate|credential|submission|issue-by-email/.test(a) ? 'certificates' : 'settings');

registerTool('crm/memberships', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Memberships belong to a project (one per brand or business).' };
  const req = ctx.req; const b = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const tab = TABS.some(([k]) => k === b.tab) ? b.tab : 'courses';
  const vm = { state: 'ok', view: 'crm-memberships', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'save-course': () => courses.saveCourse(s, b), 'save-course-tags': () => courses.saveCourseTags(s, b), 'set-course-status': () => courses.setCourseStatus(s, b), 'save-category': () => courses.saveCategory(s, b), 'delete-category': () => courses.deleteCategory(s, b),
      'save-lesson': () => courses.saveLesson(s, b), 'delete-lesson': () => courses.deleteLesson(s, b), 'move-item': () => courses.moveItem(s, b), 'save-quiz': () => courses.saveQuiz(s, b), 'copy-course': () => courses.copyCourse(s, b), 'announce-course': () => courses.announceCourse(s, b),
      'apply-quiz-template': () => courses.applyQuizTemplate(s, b), 'import-course': () => courses.importCourse(s, { json: b.json, source: 'file' }),
      'save-offer': () => access.saveOffer(s, b), 'grant-offer': () => access.grantByStaff(s, b), 'revoke-offer': () => access.revokeByStaff(s, b),
      'add-member': () => members.addMember(s, b), 'set-member-status': () => members.setMemberStatus(s, b), 'make-link': () => members.makeLink(s, b), 'revoke-links': () => members.revokeLinks(s, b), 'send-notice': () => members.sendNotice(s, b),
      'save-group': () => community.saveGroup(s, b), 'set-group-status': () => community.setGroupStatus(s, b), 'save-channel': () => community.saveChannel(s, b), 'archive-channel': () => community.archiveChannel(s, b),
      'add-group-member': () => community.addMemberToGroup(s, b), 'remove-group-member': () => community.removeMemberFromGroup(s, b), 'grant-channel': () => community.grantChannelByStaff(s, b), 'revoke-channel': () => community.revokeChannelByStaff(s, b),
      'save-unlock': () => community.saveUnlockRule(s, b), 'delete-unlock': () => community.deleteUnlockRule(s, b),
      'moderate': () => community.moderate(s, { kind: 'staff' }, { kind: b.kind, id: b.id, action: b.mod, to_channel_id: b.to_channel_id }), 'dismiss-report': () => community.dismissReport(s, { kind: 'staff' }, b),
      'import-community': () => { if (!config.crm.communityImport) throw new CrmError(403, 'The Skool import is not turned on for this install.'); return skool.importSkool(s, b); },
      'staff-post': () => community.createPost(s, { kind: 'staff' }, b), 'decide-join': () => community.decideJoin(s, b),'staff-comment': () => community.createComment(s, { kind: 'staff' }, b),
      'save-template': () => courses.saveTemplate(s, b), 'archive-template': () => courses.archiveTemplate(s, b), 'issue-certificate': () => courses.issueManual(s, b), 'revoke-credential': () => courses.revokeCredential(s, b),
      'grade-submission': () => courses.gradeSubmission(s, b), 'save-settings': () => members.saveSettings(s, b), 'save-portal-areas': () => members.savePortalAreas(s, b),
      // Batch P actions. Each backing function refuses with its own flag off, so these stay listed but answer 403.
      'save-lesson-captions': () => courses.saveCaptions(s, { lesson_id: b.lesson_id, captions: [0, 1, 2, 3, 4, 5].map((i) => ({ language: b[`language_${i}`], label: b[`label_${i}`], vtt: b[`vtt_${i}`] })).filter((c) => String(c.language || '').trim()) }), 'issue-by-email': () => courses.issueByEmail(s, b), 'save-template-starter': () => courses.saveTemplateFromStarter(s, b),
      'send-invite': () => members.sendInvite(s, b), 'start-live': () => community.startLive(s, b), 'end-live': () => community.endLive(s, b),
      'set-file-shared': () => members.setFileShared(s, b), 'assign-portal-domain': () => domains.assignPortalDomain(s, { ...b, portal: b.portal === '0' ? false : true }),
      // Batch C: lesson comment moderation (D-A4-113). The backing function refuses with its flag off.
      'moderate-lesson-comment': () => courses.moderateLessonComment(s, { comment_id: b.comment_id, action: b.mod }),
      // W8.4 contact page: automations off (no workflow, no event) and no welcome email, so the page's "Nothing is emailed" holds.
      'contact-grant-offer': () => { members.assertW84(); return withFlags({ skipAutomations: true }, () => access.grantByStaff(s, { contact_id: b.contact_id, offer_id: b.offer_id }, { welcome: false })); },
      'contact-add-group': () => { members.assertW84(); return withFlags({ skipAutomations: true }, async () => { const m = await members.memberIdForContact(s, b.contact_id); return community.addMemberToGroup(s, { member_id: m.id, group_id: b.group_id }); }); },
    };
    // W8.4 actions exist only with the flag on; with it off they are unknown, as before.
    if (!config.crm.membersPortalW84) for (const k of ['save-portal-areas', 'contact-grant-offer', 'contact-add-group']) delete actions[k];
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = DONE[action];
        if (action === 'import-community' && vm.result?.mode === 'preview') vm.flash = 'Preview only. Nothing was added yet.';
        else if (action !== 'make-link') {
          const keep = {};
          for (const k of ['course', 'group', 'member', 'lesson']) if (b[k]) keep[k] = String(b[k]);
          if (action === 'save-course' && vm.result?.id) keep.course = String(vm.result.id);
          if (action === 'import-course' && vm.result?.course_id) keep.course = String(vm.result.course_id);
          if (action === 'copy-course' && vm.result?.id) keep.course = String(vm.result.id);
          if (action === 'save-group' && vm.result?.id) keep.group = String(vm.result.id);
          vm.redirect = link(ctx, { tab: TAB_OF(action), ...keep, saved: action });
        }
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
    }
  }
  const extra = { tab, canManage: can(req.auth, 'admin'), saved: b.saved || '', baseUrl: config.appUrl, link: (extraQ) => link(ctx, extraQ), result: vm.result || null, ...(config.crm.membersPortalW84 ? { w84: true } : {}) };
  extra.settings = await members.settings(s);
  // W8.1 pass 3: which new controls the views show. Each one is off unless its own flag is on.
  extra.flags = { offerDrafts: config.crm.membershipOfferDrafts, accessWindow: config.crm.membershipAccessWindow, assignmentCertificate: config.crm.membershipAssignmentCertificate, courseTags: config.crm.membershipCourseTags,
    // Batch P controls, same rule.
    lessonPages: config.crm.membershipLessonPages, lessonCaptions: config.crm.membershipLessonCaptions, lessonAudio: config.crm.membershipLessonAudio, courseFlow: config.crm.membershipCourseFlow,
    certStarters: config.crm.membershipCertStarters, certLayout: config.crm.membershipCertLayout, issueEmail: config.crm.membershipIssueEmail, groupLive: config.crm.membersGroupLive,
    invite: config.crm.membersInvite, portalFiles: config.crm.membersPortalFiles, portalLogin: config.crm.membersPortalLogin, portalDomain: config.crm.membersPortalDomain,
    portalChat: config.crm.membersPortalChat, reportsRevenue: config.crm.membershipReportsRevenue,
    // Batch C controls, same rule.
    offerCheckout: config.crm.membershipOfferCheckout, resultEmails: config.crm.membershipResultEmails, certExpiry: config.crm.membershipCertExpiry, lessonComments: config.crm.membershipLessonComments,
    playerThemes: config.crm.membershipPlayerThemes, groupStyle: config.crm.communityGroupStyle, groupOwner: config.crm.communityGroupOwner, unlockKinds: config.crm.membershipUnlockKinds,
    communitySearch: config.crm.communitySearch, communityTags: config.crm.communityTags, communityPreviews: config.crm.communityLinkPreviews, communityEvents: config.crm.communityEvents };
  if (tab === 'courses') {
    extra.courses = await courses.listCourses(s, { tag: b.tag });
    extra.certTemplates = await courses.listTemplates(s);
    extra.offers = await access.listOffers(s);
    extra.quizTemplates = courses.quizTemplates().map((t) => ({ key: t.key, title: t.title, goal: t.goal }));
    if (b.course) { try { extra.editor = await courses.readCourse(s, b.course); } catch (e) { if (!e.crm) throw e; } }
    if (extra.editor && config.crm.membershipCourseTags) { const cid = Number(extra.editor.course.id); extra.editorTags = (await courses.tagsByCourse(s, [cid])).get(cid) || []; }
    if (b.lesson && extra.editor) { const z = await courses.quizOf(s, b.lesson); extra.quiz = z; extra.lessonId = Number(b.lesson); }
    // Batch P (courses): the page picker for page lessons, the caption tracks of the open lesson, the cert starters.
    if (config.crm.membershipLessonPages) extra.sitePages = await q('SELECT pg.id, pg.title, pg.slug, st.slug AS site_slug FROM site_pages pg JOIN site_sites st ON st.id=pg.site_id AND st.workspace_id=pg.workspace_id WHERE pg.workspace_id=? AND pg.project_id=? ORDER BY pg.id DESC LIMIT 200', [s.workspaceId, s.projectId]);
    if (config.crm.membershipLessonCaptions && b.caplesson) { extra.capLesson = Number(b.caplesson) || 0; extra.captions = await courses.listCaptions(s, b.caplesson); }
    if (config.crm.membershipCertStarters) extra.certStarters = courses.certStarters();
    // Batch C (courses): the price picker + buy link for the course form (D-A4-105), and the open lesson's comments (D-A4-113).
    if (config.crm.membershipOfferCheckout) {
      extra.prices = await q('SELECT p.id, p.label, p.amount_cents, p.kind, pr.name AS product FROM crm_prices p JOIN crm_products pr ON pr.id=p.product_id AND pr.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL ORDER BY p.id DESC LIMIT 200', [s.workspaceId, s.projectId]);
      if (extra.editor) extra.courseCheckout = await purchase.courseCheckout(s, extra.editor.course.id);
    }
    if (config.crm.membershipLessonComments && b.lesson) { try { extra.lessonComments = await courses.listLessonCommentsStaff(s, b.lesson); extra.lessonCommentsFor = Number(b.lesson); } catch (e) { if (!e.crm) throw e; } }
  }
  if (tab === 'offers') {
    extra.offers = await access.listOffers(s, { status: b.status });
    extra.statusFilter = String(b.status || '');
    extra.courseList = (await courses.listCourses(s)).map((c) => ({ id: c.id, title: c.title, status: c.status }));
    extra.groupList = (await community.listGroups(s)).map((g) => ({ id: g.id, title: g.title }));
    extra.prices = await q('SELECT p.id, p.label, p.amount_cents, p.kind, pr.name AS product FROM crm_prices p JOIN crm_products pr ON pr.id=p.product_id AND pr.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL ORDER BY p.id DESC LIMIT 200', [s.workspaceId, s.projectId]);
  }
  if (tab === 'members') {
    extra.search = String(b.q || '').slice(0, 60);
    extra.memberList = await members.listMembers(s, { search: extra.search });
    extra.offerList = (await access.listOffers(s)).filter((o) => o.status === 'active').map((o) => ({ id: o.id, title: o.title }));
    if (config.crm.membersInvite) extra.memberCounts = await members.memberCounts(s); // S-082 (Batch P)
    if (b.member) { try { extra.member = await members.readMember(s, b.member); extra.memberAccess = await access.memberAccess(s, b.member); } catch (e) { if (!e.crm) throw e; } }
    // D-A4-143 (Batch P): the open member's contact files, with the share switch.
    if (extra.member && config.crm.membersPortalFiles && extra.member.contact_id != null) extra.memberFiles = await members.contactFiles(s, extra.member.contact_id);
  }
  if (tab === 'communities') {
    extra.groups = await community.listGroups(s);
    extra.offerList = (await access.listOffers(s)).filter((o) => o.status === 'active').map((o) => ({ id: o.id, title: o.title }));
    extra.memberList = (await members.listMembers(s, { limit: 300 })).map((m) => ({ id: m.id, name: m.display_name }));
    if (b.group) { try { extra.admin = await community.readGroupAdmin(s, b.group); } catch (e) { if (!e.crm) throw e; } }
    if (b.group && config.crm.membersGroupLive) extra.live = await community.liveForGroup(s, Number(b.group) || 0); // GHL-225 (Batch P)
    extra.importEnabled = config.crm.communityImport;
    if (vm.result?.mode === 'preview') extra.importPreview = vm.result;
    // Batch C (communities): the staff search across the whole project (D-A4-135), behind the search switch.
    if (config.crm.communitySearch) { extra.staffQuery = String(b.sq || '').slice(0, 80); if (b.sq) { try { extra.staffSearch = await community.searchForStaff(s, b.sq); } catch (e) { if (!e.crm) throw e; } } }
    if (config.crm.communityAnalytics) {
      try {
        extra.analytics = await analytics.communityAnalytics(s, { groupId: b.group || null, days: b.days });
        vm.tables = analytics.analyticsTables(extra.analytics); // ?format=csv&tab=communities&table=0 (inactive members), table=1 (hours)
      } catch (e) { if (!e.crm) throw e; }
    }
  }
  if (tab === 'certificates') {
    extra.templates = await courses.listTemplates(s);
    extra.credentials = await courses.listCredentials(s);
    extra.submissions = await courses.listSubmissions(s);
    extra.courseList = (await courses.listCourses(s)).map((c) => ({ id: c.id, title: c.title }));
    extra.memberList = (await members.listMembers(s, { limit: 300 })).map((m) => ({ id: m.id, name: m.display_name }));
  }
  if (tab === 'settings') {
    // Batch P pickers: the chat widget (D-A4-142), the booking calendar (GHL-730), the portal domains (S-086).
    if (config.crm.membersPortalChat) extra.chatWidgets = await members.listChatWidgets(s);
    extra.calendars = await q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND active=1 ORDER BY name LIMIT 100', [s.workspaceId, s.projectId]);
    if (config.crm.membersPortalDomain) extra.domains = await q('SELECT id, domain, status, portal FROM site_domains WHERE workspace_id=? AND project_id=? ORDER BY id', [s.workspaceId, s.projectId]);
  }
  if (tab === 'reports') {
    const data = await reports.buildReports(s);
    extra.reports = { courses: data.courses, lessons: data.lessons, quizzes: data.quizzes, members: data.members, dashboard: data.dashboard, credentials: data.credentials.length };
    vm.tables = data.tables; // ?format=csv&tab=reports&table=N downloads one of these (src/app.js)
  }
  const one1 = async (table, where) => Number((await q(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=? AND project_id=? AND ${where}`, [s.workspaceId, s.projectId]))[0].n);
  const n = { members: await one1('mem_members', "status='active'"), courses: await one1('mem_courses', "status='published'"), groups: await one1('mem_groups', "status='active'"), credentials: await one1('mem_credentials', 'revoked_at IS NULL') };
  vm.kpis = [{ label: 'Members', value: String(n.members) }, { label: 'Published courses', value: String(n.courses) }, { label: 'Communities', value: String(n.groups) }, { label: 'Credentials issued', value: String(n.credentials) }];
  vm.head = { title: 'Memberships', tabs: TABS.map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k })), actions: [] };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });

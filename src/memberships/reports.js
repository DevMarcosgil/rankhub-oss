// src/memberships/reports.js - read-only membership reports (GHL parity wave 8, W8.1): course progress, lesson progress,
// assessment results, member activity, the course dashboard and the issued-credentials list (CSV via ?format=csv&table=N).
// Every query names workspace_id and project_id on every table it joins, so one tenant or project never sees another's rows.
// Nothing here changes data and nothing is sent.
import { q } from '../db.js';
import { LIVE_GRANT } from './util.js';
import { config } from '../config.js';

const own = (scope) => [scope.workspaceId, scope.projectId];
const num = (v) => Number(v || 0);
export const pct = (part, whole) => (whole ? Math.round((num(part) / num(whole)) * 100) : 0);

// Per course: learners (active grant), started, finished, not started. Same learner rule as listCourses (courses.js).
export async function courseProgressRows(scope) {
  const rows = await q(`SELECT c.id, c.title, c.status,
      (SELECT COUNT(DISTINCT a.member_id) FROM mem_access a JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id AND oc.project_id=a.project_id
        WHERE oc.course_id=c.id AND a.workspace_id=c.workspace_id AND a.project_id=c.project_id AND a.status='active' AND ${LIVE_GRANT}) AS learners,
      (SELECT COUNT(*) FROM mem_course_progress p WHERE p.course_id=c.id AND p.workspace_id=c.workspace_id AND p.project_id=c.project_id) AS started,
      (SELECT COUNT(*) FROM mem_course_progress p WHERE p.course_id=c.id AND p.workspace_id=c.workspace_id AND p.project_id=c.project_id AND p.completed_at IS NOT NULL) AS finished
    FROM mem_courses c WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id DESC`, own(scope));
  return rows.map((c) => {
    const learners = num(c.learners); const started = num(c.started); const finished = num(c.finished);
    return { id: Number(c.id), title: c.title, status: c.status, learners, started, not_started: Math.max(0, learners - started), finished, finished_pct: pct(finished, learners) };
  });
}

// Per published lesson: how many learners started it and finished it.
export async function lessonProgressRows(scope, { courseId = null } = {}) {
  const args = [...own(scope)];
  let where = '';
  if (courseId != null) { where = ' AND l.course_id=?'; args.push(courseId); }
  const rows = await q(`SELECT l.id, l.title, l.kind, c.title AS course, k.title AS section,
      (SELECT COUNT(*) FROM mem_progress p WHERE p.lesson_id=l.id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id) AS started,
      (SELECT COUNT(*) FROM mem_progress p WHERE p.lesson_id=l.id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.completed_at IS NOT NULL) AS completed
    FROM mem_lessons l JOIN mem_courses c ON c.id=l.course_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id
      LEFT JOIN mem_categories k ON k.id=l.category_id AND k.workspace_id=l.workspace_id AND k.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.published=1${where} ORDER BY c.id DESC, l.position, l.id`, args);
  return rows.map((l) => ({ id: Number(l.id), title: l.title, kind: l.kind, course: l.course, section: l.section || '', started: num(l.started), completed: num(l.completed) }));
}

// Per quiz: attempts, members who took it, members who passed, pass rate and average of each member's score.
export async function quizRows(scope) {
  const rows = await q(`SELECT qz.id, qz.title, qz.pass_pct, c.title AS course,
      (SELECT COUNT(*) FROM mem_quiz_attempts a WHERE a.quiz_id=qz.id AND a.workspace_id=qz.workspace_id AND a.project_id=qz.project_id) AS attempts,
      (SELECT COUNT(DISTINCT a.member_id) FROM mem_quiz_attempts a WHERE a.quiz_id=qz.id AND a.workspace_id=qz.workspace_id AND a.project_id=qz.project_id) AS takers,
      (SELECT COUNT(DISTINCT a.member_id) FROM mem_quiz_attempts a WHERE a.quiz_id=qz.id AND a.workspace_id=qz.workspace_id AND a.project_id=qz.project_id AND a.passed=1) AS passers,
      (SELECT ROUND(AVG(a.score_pct), 1) FROM mem_quiz_attempts a WHERE a.quiz_id=qz.id AND a.workspace_id=qz.workspace_id AND a.project_id=qz.project_id) AS avg_score
    FROM mem_quizzes qz JOIN mem_courses c ON c.id=qz.course_id AND c.workspace_id=qz.workspace_id AND c.project_id=qz.project_id
    WHERE qz.workspace_id=? AND qz.project_id=? ORDER BY qz.id DESC`, own(scope));
  return rows.map((z) => ({
    id: Number(z.id), title: z.title, course: z.course, pass_pct: num(z.pass_pct), attempts: num(z.attempts), takers: num(z.takers),
    passers: num(z.passers), pass_rate: pct(z.passers, z.takers), avg_score: z.avg_score == null ? null : Number(z.avg_score),
  }));
}

// Per member: last login, logins, lessons, sections and courses finished, and active offers. Newest members first.
export async function memberRows(scope, { limit = 500 } = {}) {
  const rows = await q(`SELECT m.id, m.display_name, m.status, m.last_login_at, m.login_count,
      (SELECT COUNT(*) FROM mem_progress p WHERE p.member_id=m.id AND p.workspace_id=m.workspace_id AND p.project_id=m.project_id AND p.completed_at IS NOT NULL) AS lessons_done,
      (SELECT COUNT(*) FROM mem_category_progress k WHERE k.member_id=m.id AND k.workspace_id=m.workspace_id AND k.project_id=m.project_id AND k.completed_at IS NOT NULL) AS sections_done,
      (SELECT COUNT(*) FROM mem_course_progress cp WHERE cp.member_id=m.id AND cp.workspace_id=m.workspace_id AND cp.project_id=m.project_id AND cp.completed_at IS NOT NULL) AS courses_done,
      (SELECT COUNT(*) FROM mem_access a WHERE a.member_id=m.id AND a.workspace_id=m.workspace_id AND a.project_id=m.project_id AND a.status='active' AND ${LIVE_GRANT}) AS active_offers
    FROM mem_members m WHERE m.workspace_id=? AND m.project_id=? ORDER BY m.id DESC LIMIT ?`, [...own(scope), Math.min(Number(limit) || 500, 1000)]);
  return rows.map((m) => ({
    id: Number(m.id), name: m.display_name, status: m.status, last_login_at: m.last_login_at ? new Date(m.last_login_at).toISOString() : '', logins: num(m.login_count),
    lessons_done: num(m.lessons_done), sections_done: num(m.sections_done), courses_done: num(m.courses_done), active_offers: num(m.active_offers),
  }));
}

// The course dashboard: top courses by finished learners, and the progress funnel across the whole project.
// Revenue joins it in buildReports (D-A4-119, Batch P) with CRM_MEMBERSHIP_REPORTS_REVENUE on; the money follows the
// offers' price links into paid orders, it is not joined to access.
export async function courseDashboard(scope, courses = null) {
  const list = courses || await courseProgressRows(scope);
  const top = [...list].sort((a, b) => b.finished - a.finished || b.learners - a.learners).slice(0, 10);
  const granted = await q(`SELECT COUNT(DISTINCT a.member_id) AS n FROM mem_access a
      JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id AND oc.project_id=a.project_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT}`, own(scope));
  const started = await q('SELECT COUNT(DISTINCT p.member_id) AS n FROM mem_course_progress p WHERE p.workspace_id=? AND p.project_id=?', own(scope));
  const finished = await q('SELECT COUNT(DISTINCT p.member_id) AS n FROM mem_course_progress p WHERE p.workspace_id=? AND p.project_id=? AND p.completed_at IS NOT NULL', own(scope));
  const f = { granted: granted[0]?.n, started: started[0]?.n, finished: finished[0]?.n };
  return {
    top_courses: top,
    funnel: { granted: num(f.granted), started: num(f.started), finished: num(f.finished), started_pct: pct(f.started, f.granted), finished_pct: pct(f.finished, f.granted) },
  };
}

// Issued credentials for the CSV: one row per credential, status says whether it is still valid.
export async function credentialRows(scope, { limit = 5000 } = {}) {
  const rows = await q(`SELECT cr.code, cr.kind, cr.title, cr.source, cr.issued_at, cr.revoked_at, m.display_name AS member
    FROM mem_credentials cr JOIN mem_members m ON m.id=cr.member_id AND m.workspace_id=cr.workspace_id AND m.project_id=cr.project_id
    WHERE cr.workspace_id=? AND cr.project_id=? ORDER BY cr.id DESC LIMIT ?`, [...own(scope), Math.min(Number(limit) || 5000, 5000)]);
  return rows.map((r) => ({ code: r.code, kind: r.kind, title: r.title, member: r.member, source: r.source, issued_at: r.issued_at ? new Date(r.issued_at).toISOString() : '', status: r.revoked_at ? 'revoked' : 'valid' }));
}

// ---------- revenue (W8.1 S-234 + D-A4-119, Batch P; flag CRM_MEMBERSHIP_REPORTS_REVENUE) ----------
// One shared query for both rows: money follows the offer's price. A paid order line whose price_id is the offer's price
// counts toward that offer; a refunded order's lines are the refunds. Net = gross - refunds. A course's revenue is the
// money of every offer that includes it (an offer with several courses counts toward each, as GHL's course report does).
export async function offerRevenueRows(scope) {
  const rows = await q(`SELECT o.id, o.title, o.price_id,
      (SELECT COUNT(DISTINCT ord.id) FROM crm_orders ord JOIN crm_order_lines l ON l.order_id=ord.id AND l.workspace_id=ord.workspace_id
        WHERE ord.workspace_id=o.workspace_id AND ord.project_id=o.project_id AND ord.status='paid' AND l.price_id=o.price_id) AS orders,
      (SELECT COALESCE(SUM(l.line_total_cents),0) FROM crm_orders ord JOIN crm_order_lines l ON l.order_id=ord.id AND l.workspace_id=ord.workspace_id
        WHERE ord.workspace_id=o.workspace_id AND ord.project_id=o.project_id AND ord.status='paid' AND l.price_id=o.price_id) AS gross_cents,
      (SELECT COALESCE(SUM(l.line_total_cents),0) FROM crm_orders ord JOIN crm_order_lines l ON l.order_id=ord.id AND l.workspace_id=ord.workspace_id
        WHERE ord.workspace_id=o.workspace_id AND ord.project_id=o.project_id AND ord.status='refunded' AND l.price_id=o.price_id) AS refund_cents
    FROM mem_offers o WHERE o.workspace_id=? AND o.project_id=? AND o.price_id IS NOT NULL ORDER BY o.id DESC`, own(scope));
  return rows.map((r) => { const gross = num(r.gross_cents); const refunds = num(r.refund_cents); const orders = num(r.orders); return { id: Number(r.id), title: r.title, orders, gross_cents: gross, refund_cents: refunds, net_cents: gross - refunds, aov_cents: orders ? Math.round(gross / orders) : 0 }; });
}
export async function courseRevenueRows(scope) {
  const offers = await offerRevenueRows(scope);
  const links = await q('SELECT oc.course_id, oc.offer_id, c.title FROM mem_offer_courses oc JOIN mem_courses c ON c.id=oc.course_id AND c.workspace_id=oc.workspace_id AND c.project_id=oc.project_id WHERE oc.workspace_id=? AND oc.project_id=?', own(scope));
  const byOffer = new Map(offers.map((o) => [o.id, o]));
  const byCourse = new Map();
  for (const l of links) {
    const o = byOffer.get(Number(l.offer_id)); if (!o) continue;
    const cur = byCourse.get(Number(l.course_id)) || { id: Number(l.course_id), title: l.title, orders: 0, gross_cents: 0, refund_cents: 0 };
    cur.orders += o.orders; cur.gross_cents += o.gross_cents; cur.refund_cents += o.refund_cents;
    byCourse.set(Number(l.course_id), cur);
  }
  return [...byCourse.values()].map((c) => ({ ...c, net_cents: c.gross_cents - c.refund_cents, aov_cents: c.orders ? Math.round(c.gross_cents / c.orders) : 0 })).sort((a, b) => b.net_cents - a.net_cents);
}

// The tables the reports tab shows; the index is the CSV table number (?format=csv&tab=reports&table=N).
export const REPORT_TABLES = [
  { key: 'courses', title: 'Course progress', columns: [{ key: 'title', label: 'Course' }, { key: 'status', label: 'Status' }, { key: 'learners', label: 'Learners' }, { key: 'started', label: 'Started' }, { key: 'not_started', label: 'Not started' }, { key: 'finished', label: 'Finished' }, { key: 'finished_pct', label: 'Finished %' }] },
  { key: 'lessons', title: 'Lesson progress', columns: [{ key: 'course', label: 'Course' }, { key: 'section', label: 'Section' }, { key: 'title', label: 'Lesson' }, { key: 'kind', label: 'Type' }, { key: 'started', label: 'Started' }, { key: 'completed', label: 'Completed' }] },
  { key: 'quizzes', title: 'Assessment results', columns: [{ key: 'title', label: 'Quiz' }, { key: 'course', label: 'Course' }, { key: 'pass_pct', label: 'Pass mark %' }, { key: 'attempts', label: 'Attempts' }, { key: 'takers', label: 'Learners' }, { key: 'passers', label: 'Passed' }, { key: 'pass_rate', label: 'Pass rate %' }, { key: 'avg_score', label: 'Average score %' }] },
  { key: 'members', title: 'Member activity', columns: [{ key: 'name', label: 'Member' }, { key: 'status', label: 'Status' }, { key: 'last_login_at', label: 'Last login' }, { key: 'logins', label: 'Logins' }, { key: 'lessons_done', label: 'Lessons done' }, { key: 'sections_done', label: 'Sections done' }, { key: 'courses_done', label: 'Courses done' }, { key: 'active_offers', label: 'Active offers' }] },
  { key: 'credentials', title: 'Issued certificates and badges', columns: [{ key: 'code', label: 'Code' }, { key: 'kind', label: 'Kind' }, { key: 'title', label: 'Title' }, { key: 'member', label: 'Member' }, { key: 'source', label: 'Source' }, { key: 'issued_at', label: 'Issued' }, { key: 'status', label: 'Status' }] },
];
// Batch P (flag on only): the revenue tables join the list, so their CSV numbers come after the five above.
export const REVENUE_TABLES = [
  { key: 'offer_revenue', title: 'Offer revenue', columns: [{ key: 'title', label: 'Offer' }, { key: 'orders', label: 'Paid orders' }, { key: 'gross_cents', label: 'Gross (cents)' }, { key: 'refund_cents', label: 'Refunds (cents)' }, { key: 'net_cents', label: 'Net (cents)' }] },
  { key: 'course_revenue', title: 'Course revenue', columns: [{ key: 'title', label: 'Course' }, { key: 'orders', label: 'Paid orders' }, { key: 'gross_cents', label: 'Gross (cents)' }, { key: 'refund_cents', label: 'Refunds (cents)' }, { key: 'net_cents', label: 'Net (cents)' }, { key: 'aov_cents', label: 'Average order (cents)' }] },
];

// Builds all report data for the page and the CSV, scoped to one project.
export async function buildReports(scope) {
  const courses = await courseProgressRows(scope);
  const lessons = await lessonProgressRows(scope);
  const quizzes = await quizRows(scope);
  const members = await memberRows(scope);
  const dashboard = await courseDashboard(scope, courses);
  const credentials = await credentialRows(scope);
  const data = { courses, lessons, quizzes, members, credentials };
  const tables = REPORT_TABLES.map((t) => ({ title: t.title, columns: t.columns, rows: data[t.key] }));
  // S-234 + D-A4-119 (Batch P, flag on only): offer revenue joins the tables and per-course revenue joins the dashboard.
  if (config.crm.membershipReportsRevenue) {
    data.offer_revenue = await offerRevenueRows(scope);
    data.course_revenue = await courseRevenueRows(scope);
    dashboard.revenue = data.course_revenue;
    tables.push(...REVENUE_TABLES.map((t) => ({ title: t.title, columns: t.columns, rows: data[t.key] })));
  }
  return { ...data, dashboard, tables };
}

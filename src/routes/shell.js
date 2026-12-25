// App shell helpers: the Ctrl+K palette's live contact lookup and the top-bar notifications menu.
// Both are read-only JSON, scoped to the signed-in user's workspace, and never call a paid API.
import { q } from '../db.js';
import { APPS, appHome } from '../ia.js';
import { KIND_LABELS } from '../crm/comm-rules.js';
import { permissionsFor, maskMoneyText } from '../field/team.js'; // #83 round 5: overdue task titles

const TOKEN_NAMES = ['--paper', '--surface', '--ink', '--ink-2', '--muted', '--line', '--line-2', '--rail', '--rail-ink', '--rail-muted', '--col', '--link', '--link-soft', '--accent', '--accent-ink', '--accent-soft', '--action', '--good', '--warn', '--bad', '--on-dark', '--brand-2', '--hover', '--neutral-soft', '--good-soft', '--warn-soft', '--bad-soft', '--th-bg', '--th-active', '--row-hover', '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6', '--radius', '--card-radius', '--font'];

export default async function shellRoutes(app) {
  const auth = async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
  };

  // Read-only design-system page per app: every control rendered with the live skin tokens.
  app.get('/:app/design-system', { preHandler: auth }, async (req, reply) => {
    const a = String(req.params.app || '').toLowerCase();
    const projects = await q('SELECT * FROM projects WHERE workspace_id=? ORDER BY id', [req.auth.workspace.id]);
    const base = { auth: req.auth, projects, project: null, embed: false };
    if (!APPS.includes(a)) return reply.code(404).page('errors/404.ejs', { title: 'Not found', ...base });
    return reply.page('design-system.ejs', { title: `${a.toUpperCase()} design system`, ...base, dsApp: a, tokenNames: TOKEN_NAMES, home: appHome(a) });
  });

  // Contacts whose name, email, phone or company matches, across this workspace's projects (max 8).
  app.get('/x/palette/contacts', { preHandler: auth }, async (req) => {
    const term = String(req.query.q || '').trim().slice(0, 80);
    if (term.length < 2) return { items: [] };
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await q(
      `SELECT c.id, c.name, c.email, c.company, c.project_id, p.name AS project_name
         FROM crm_contacts c JOIN projects p ON p.id = c.project_id AND p.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.archived_at IS NULL
          AND (c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR c.company LIKE ?)
        ORDER BY c.name LIMIT 8`,
      [req.auth.workspace.id, like, like, like, like],
    );
    return {
      items: rows.map((r) => ({
        t: r.name,
        s: `Contact · ${r.project_name}${r.email ? ` · ${r.email}` : r.company ? ` · ${r.company}` : ''}`,
        h: `/crm/contacts?project=${r.project_id}&contact=${r.id}`,
      })),
    };
  });

  // Jobs whose code, address or customer matches, across this workspace's projects (max 8).
  // Stress test #64: Ctrl+K searched tools and contacts but never jobs — the thing users look for most.
  app.get('/x/palette/jobs', { preHandler: auth }, async (req) => {
    const term = String(req.query.q || '').trim().slice(0, 80);
    if (term.length < 2) return { items: [] };
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await q(
      `SELECT j.id, j.job_code, j.address, j.status, j.project_id, p.name AS project_name, c.name AS contact_name
         FROM field_jobs j JOIN projects p ON p.id = j.project_id AND p.workspace_id = j.workspace_id
         LEFT JOIN crm_contacts c ON c.id = j.contact_id
        WHERE j.workspace_id = ? AND j.archived_at IS NULL AND j.deleted_at IS NULL
          AND (j.job_code LIKE ? OR j.address LIKE ? OR c.name LIKE ?)
        ORDER BY j.id DESC LIMIT 8`,
      [req.auth.workspace.id, like, like, like],
    ).catch(() => []);
    return {
      items: rows.map((r) => ({
        t: r.job_code || `Job #${r.id}`,
        s: `Job · ${r.project_name}${r.contact_name ? ` · ${r.contact_name}` : ''}${r.address ? ` · ${r.address}` : ''}`,
        h: `/field/job?project=${r.project_id}&job=${r.id}`,
      })),
    };
  });

  // Unread notification-center rows for the bell's dot (jn107); loaded once per page.
  app.get('/x/notifications/count', { preHandler: auth }, async (req) => {
    const r = await q('SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id = ? AND user_id = ? AND read_at IS NULL', [req.auth.workspace.id, req.auth.user.id]).catch(() => [{ n: 0 }]);
    return { unread: Number(r[0]?.n || 0) };
  });

  // Notifications: this user's unread notification-center rows (jn107), then open actions, overdue CRM tasks and
  // failed jobs of the last 24 hours.
  app.get('/x/notifications', { preHandler: auth }, async (req) => {
    const wid = req.auth.workspace.id;
    const [mine, unread, actions, tasks, jobs] = await Promise.all([
      q(`SELECT id, kind, title FROM crm_notifications WHERE workspace_id = ? AND user_id = ? AND read_at IS NULL ORDER BY id DESC LIMIT 8`, [wid, req.auth.user.id]).catch(() => []),
      q('SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id = ? AND user_id = ? AND read_at IS NULL', [wid, req.auth.user.id]).catch(() => [{ n: 0 }]),
      q(`SELECT a.id, a.title, a.priority, a.source_url, p.name AS project_name FROM customer_actions a
           JOIN projects p ON p.id = a.project_id AND p.workspace_id = a.workspace_id
          WHERE a.workspace_id = ? AND a.status NOT IN ('done', 'skipped') AND (a.assigned_user_id IS NULL OR a.assigned_user_id = ?)
          ORDER BY FIELD(a.priority, 'high', 'medium', 'low'), a.id DESC LIMIT 5`, [wid, req.auth.user.id]).catch(() => []),
      q(`SELECT t.id, t.title, t.due_at, t.project_id, t.job_id FROM crm_tasks t
          WHERE t.workspace_id = ? AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND t.due_at < NOW()
          ORDER BY t.due_at LIMIT 5`, [wid]).catch(() => []),
      q(`SELECT id, type FROM jobs WHERE workspace_id = ? AND state = 'failed' AND updated_at > NOW() - INTERVAL 1 DAY
          ORDER BY id DESC LIMIT 3`, [wid]).catch(() => []),
    ]);
    // #83 round 5: a task on a job is job data (jobs.view); a title may quote an amount (masked without money.view).
    const perms = await permissionsFor({ workspaceId: wid, userId: req.auth.user.id }).catch(() => new Set());
    const shownTasks = tasks.filter((t) => t.job_id == null || perms.has('jobs.view')).map((t) => (perms.has('money.view') ? t : { ...t, title: maskMoneyText(t.title) }));
    const items = [
      ...mine.map((n) => ({ kind: KIND_LABELS[n.kind] || n.kind, text: n.title, href: `/crm/notifications/${n.id}/open` })),
      ...shownTasks.map((t) => ({ kind: 'Task overdue', text: t.title, href: `/crm/tasks?project=${t.project_id}` })),
      // lane 4 (photos): an @mention row carries an in-app link (/field/photo?...) in source_url; open it directly.
      ...actions.map((a) => ({ kind: `Action · ${a.priority}`, text: `${a.title} (${a.project_name})`, href: /^\/field\/photo\?/.test(a.source_url || '') ? a.source_url : '/actions' })),
      ...jobs.map((j) => ({ kind: 'Job failed', text: j.type, href: '/overview' })),
    ];
    const unreadCount = Number(unread[0]?.n || 0);
    return { count: unreadCount + items.length - mine.length, unread: unreadCount, items, all: '/crm/notifications' };
  });
}

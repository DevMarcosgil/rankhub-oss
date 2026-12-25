// Gap-closure lane 1 routes (2026-10-01). One Fastify plugin, registered from app.js after routes/laneb.js.
// Same rules as extra.js: authed, workspace-scoped, redirect back, no paid call without an explicit Run.
import { q } from '../db.js';
import { loadPlaybook, catalog } from '../tools/playbook.js';

const COOKIE = { path: '/', sameSite: 'lax', maxAge: 365 * 86400 };

// "https://www.Example.com/x" -> "example.com" (same normalisation as the ?d= switch on tool pages).
export function normDomain(v) {
  return String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
}

export default async function gapsLane1Routes(app) {
  // Deep-link project switch for any page (tool pages also accept ?d= inline, see app.js toolPage):
  //   GET /projects/select?d=acmeroofing.example&back=/seo/top-pages
  //   GET /projects/select?project=12&back=/settings/plan
  // Only a project of the signed-in workspace can be selected; an unknown domain or id leaves the
  // current project alone. Never creates a project.
  app.get('/projects/select', async (req, reply) => {
    if (!req.auth) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
    const projects = await q('SELECT id, domain FROM projects WHERE workspace_id = ? ORDER BY id', [req.auth.workspace.id]);
    const d = normDomain(req.query.d);
    const id = Number(req.query.project || 0);
    const hit = d ? projects.find((p) => p.domain === d) : projects.find((p) => p.id === id);
    const raw = typeof req.query.back === 'string' ? req.query.back : '';
    const back = /^\/(?![/\\])/.test(raw) ? raw : '/seo/dashboard';
    if (hit) reply.setCookie('rh_project', String(hit.id), COOKIE);
    return reply.redirect(back);
  });

  // Agent API (lane 5): read-only, no paid call, $0. Auth = signed-in session or Authorization: Bearer rh_...
  // (req.auth is set by the preHandler in app.js for both). Unauthenticated callers get 401 JSON, not a redirect,
  // because the callers are agents.
  const needAuth = (req, reply) => {
    if (req.auth) return false;
    reply.code(401).send({ error: 'unauthorized', how: 'Sign in, or send Authorization: Bearer rh_<key> (Settings > API keys).' });
    return true;
  };

  // GET /api/playbook: data/playbook.json as is (the outrank loop, tool entries, templates, rules).
  app.get('/api/playbook', async (req, reply) => {
    if (needAuth(req, reply)) return reply;
    return loadPlaybook();
  });

  // GET /api/catalog: every ia.js tool (key, path, inputs, source) merged with its playbook entry.
  // ?toolkit=seo narrows to one toolkit; ?phase=1 to tools used in that loop phase.
  app.get('/api/catalog', async (req, reply) => {
    if (needAuth(req, reply)) return reply;
    const pb = loadPlaybook();
    let tools = catalog();
    if (req.query.toolkit) tools = tools.filter((t) => t.toolkit === String(req.query.toolkit));
    if (req.query.phase != null && req.query.phase !== '') tools = tools.filter((t) => (t.playbook?.phases || []).includes(Number(req.query.phase)));
    return {
      generated_at: pb.generated_at || null,
      count: tools.length,
      api: pb.api || null,
      cost_classes: pb.cost_classes || {},
      phases: (pb.loop || []).map((p) => ({ phase: p.phase, key: p.key, title: p.title, goal: p.goal, steps: p.steps.length })),
      tools,
    };
  });
}

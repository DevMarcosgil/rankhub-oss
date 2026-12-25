// W1.7 D-A1-101: Settings > Language. The platform language (workspace, owner or admin), the outbound language for merge-field dates (workspace,
// owner or admin) and each person's own language. JSON with ?format=json; POST bodies may be JSON. Logic: src/i18n.js.
import { q, one } from '../db.js';
import { wantsJson } from '../security.js';
import { UI_LANGUAGES, OUTBOUND_LANGUAGES, uiLanguage } from '../i18n.js';

const READ = { config: { permission: 'read' } };
const ADMIN = { config: { permission: 'admin' } };

export default async function languageRoutes(app) {
  const wantJson = (req) => wantsJson(req) || req.query?.format === 'json';
  const state = async (auth) => {
    const w = await one('SELECT language, outbound_language FROM workspaces WHERE id = ?', [auth.workspace.id]);
    const u = await one('SELECT language FROM users WHERE id = ? AND workspace_id = ?', [auth.user.id, auth.workspace.id]);
    return { ui_languages: UI_LANGUAGES, outbound_languages: OUTBOUND_LANGUAGES.map(({ code, name }) => ({ code, name })), workspace: { language: w?.language || 'en', outbound_language: w?.outbound_language || 'en' }, me: { language: u?.language || null } };
  };
  const done = (req, reply, out, message) => (wantJson(req) ? out : reply.redirect(`/settings/language?${new URLSearchParams({ message })}`, 303));
  const bad = (req, reply, message) => (wantJson(req) ? reply.code(400).send({ error: message }) : reply.redirect(`/settings/language?${new URLSearchParams({ error: message })}`, 303));

  app.get('/settings/language', READ, async (req, reply) => {
    const data = await state(req.auth);
    if (wantJson(req)) return data;
    return reply.page('settings/language.ejs', { title: 'Language', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'language', title: 'Language' }, ...data, canWorkspace: ['owner', 'admin'].includes(req.auth.user.role), message: String(req.query.message || ''), error: String(req.query.error || '') });
  });
  app.post('/settings/language/workspace', ADMIN, async (req, reply) => {
    const ui = uiLanguage(String(req.body?.language ?? ''));
    const out = OUTBOUND_LANGUAGES.find((l) => l.code === String(req.body?.outbound_language ?? ''));
    if (!ui) return bad(req, reply, 'Choose one of the listed interface languages');
    if (!out) return bad(req, reply, 'Choose one of the listed outbound languages');
    await q('UPDATE workspaces SET language = ?, outbound_language = ? WHERE id = ?', [ui, out.code, req.auth.workspace.id]);
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)", [req.auth.workspace.id, req.auth.user.id, 'language.workspace', null, `${ui} / ${out.code}`]);
    return done(req, reply, await state(req.auth), 'Saved.');
  });
  app.post('/settings/language/me', READ, async (req, reply) => {
    const raw = String(req.body?.language ?? '');
    const ui = raw === '' ? null : uiLanguage(raw);
    if (raw !== '' && !ui) return bad(req, reply, 'Choose one of the listed interface languages');
    await q('UPDATE users SET language = ? WHERE id = ? AND workspace_id = ?', [ui, req.auth.user.id, req.auth.workspace.id]);
    // The language switcher may return the person to the page they were on: any same-origin relative path
    // (ROS or Classic). Absolute URLs, protocol-relative targets, backslashes and whitespace stay refused.
    const target = req.body?.return_to;
    if (!wantJson(req) && typeof target === 'string' && target.startsWith('/') && target[1] !== '/' && !/[\\\s]/.test(target)) {
      return reply.redirect(target, 303);
    }
    return done(req, reply, await state(req.auth), 'Saved.');
  });
}

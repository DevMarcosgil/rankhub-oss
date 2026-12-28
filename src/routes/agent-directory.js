/**
 * G-04 (Dec 27, 2026): agent-directory listings — the serving layer for the
 * directory package built by src/agent-directory.js.
 *
 *   GET /.well-known/mcp/server-card.json   the MCP Server Card (SEP-1649
 *                                           shape) the ChatGPT Apps and
 *                                           Claude directory submissions
 *                                           point at, and MCP clients read
 *                                           for discovery.
 *   GET /.well-known/agent-directory.json   the full package: the canonical
 *                                           listing per directory, each
 *                                           submission's state + owner step,
 *                                           and the validator's verdict.
 *   GET /copilot-manifest.json              the Copilot app package manifest
 *                                           (Teams format 1.17).
 *   GET /copilot-plugin.json                the Copilot API plugin document.
 *   GET /directories                        the public status page: what is
 *                                           packaged, what each directory
 *                                           still needs, and whose step it
 *                                           is. Honest states only — a
 *                                           directory is "package ready",
 *                                           never "listed", until the owner
 *                                           submits it (ops, private-only
 *                                           accounts; runbook:
 *                                           docs/DIRECTORY-SUBMISSIONS.md).
 *
 * Flag-gated (AGENT_DIRECTORY, FEATURES_OPT_IN carry only): flag off, every
 * path 404s and none is in the security PUBLIC set — exactly as on main.
 * Pure renders from config.appUrl; no DB, no session data, no secrets.
 */
import { config } from '../config.js';
import { buildDirectoryPackage, validateDirectoryPackage } from '../agent-directory.js';

const json = (reply, body) => reply.header('Cache-Control', 'public, max-age=3600').send(body);

export default function agentDirectoryRoutes(app) {
  if (!config.agentDirectory) return;
  const pkg = () => buildDirectoryPackage(config.appUrl);

  app.get('/.well-known/mcp/server-card.json', async (req, reply) => json(reply, pkg().serverCard));
  app.get('/.well-known/agent-directory.json', async (req, reply) => {
    const p = pkg();
    return json(reply, { ...p, validation: { ok: validateDirectoryPackage(p, config.appUrl).length === 0, problems: validateDirectoryPackage(p, config.appUrl) } });
  });
  app.get('/copilot-manifest.json', async (req, reply) => json(reply, pkg().copilotManifest));
  app.get('/copilot-plugin.json', async (req, reply) => json(reply, pkg().copilotPlugin));

  app.get('/directories', async (req, reply) => {
    const p = pkg();
    const problems = validateDirectoryPackage(p, config.appUrl);
    return reply.view('public/agent-directory.ejs', {
      title: 'RankHub in AI directories',
      pkg: p,
      problems,
      member: req.auth?.kind === 'session',
    }, { layout: 'layout-public.ejs' });
  });
}

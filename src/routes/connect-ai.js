/**
 * G-24 (Dec 27, 2026): the public "Connect your AI" page — /connect-ai.
 *
 * RankHub is a bring-your-own-AI harness, but until now the only place that
 * said how to connect an outside AI was the signed-in Settings > API & MCP
 * screen. This page is the public twin: the three per-agent key templates
 * (src/api/keys.js KEY_TEMPLATES — the same data the key screens offer as
 * presets), copy-paste MCP configs for the clients people actually paste
 * into (generic JSON, Cherry Studio, Cline), and the paste-the-brief
 * fallback for AI clients with no MCP support (DeepSeek and peers — the
 * Dec 27 thread that proved the demand).
 *
 * Pure render, no DB, no session data — same posture as the marketing pages
 * (src/routes/marketing-pages.js). The path is in the src/security.js PUBLIC
 * set. Configs are built by src/connect-ai.js from config.appUrl, so the
 * domain cutover stays a config flip. No key is ever shown: keys are minted
 * by the workspace owner in Settings and shown exactly once there.
 */
import { config } from '../config.js';
import { keyTemplates } from '../api/keys.js';
import { mcpServerConfig, clineConfig, pasteBrief } from '../connect-ai.js';

export default function connectAiRoutes(app) {
  app.get('/connect-ai', async (req, reply) => {
    const origin = config.appUrl;
    return reply.view('public/connect-ai.ejs', {
      title: 'Connect your AI',
      mcpUrl: `${origin}/mcp`,
      apiBase: `${origin}/api/v1`,
      templates: keyTemplates(),
      genericConfig: mcpServerConfig(origin),
      cherryConfig: mcpServerConfig(origin),
      clineConfig: clineConfig(origin),
      brief: pasteBrief(origin),
      member: req.auth?.kind === 'session',
    }, { layout: 'layout-public.ejs' });
  });
}

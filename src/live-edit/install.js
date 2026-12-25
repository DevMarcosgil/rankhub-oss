// Live Edit — page injection (LIVE_EDIT).
//
// One onSend pass over HTML responses, in the shape of the security
// hook's CSRF pass:
//   - EVERY visitor gets the workspace's saved overrides for the page as
//     a <style data-rh-live-edit> in <head> — that is what "Save to site"
//     means: the change is live for everyone, no deploy. The workspace
//     comes from the session when there is one, and from the host's
//     project domain on public pages (the fleet sites' own mapping).
//   - An OWNER or ADMIN browser session additionally gets the panel
//     (public/live-edit.js + .css, served under /static/) before </body>. API keys and
//     devices never see it, and the panel API refuses them separately —
//     CSS is writable only from the owner's own signed-in browser.
import { config } from '../config.js';
import * as LE from './store.js';

export function isOwnerSession(auth) {
  return !!auth && auth.kind !== 'api-key' && auth.kind !== 'device'
    && ['owner', 'admin'].includes(auth.user?.role);
}

export function installLiveEdit(app) {
  if (!config.liveEdit) return;
  const appHost = (() => { try { return new URL(config.appUrl).host; } catch { return ''; } })();
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string') return payload;
    if (!String(reply.getHeader('content-type') || '').includes('text/html')) return payload;
    if (!payload.includes('</head>')) return payload;
    const path = String(req.url || '').split('?')[0];
    if (path.startsWith('/static/')) return payload;
    let out = payload;
    let workspaceId = req.auth?.workspace?.id || null;
    if (!workspaceId) {
      workspaceId = await LE.workspaceIdForHost(req.headers.host, appHost).catch(() => null);
    }
    if (workspaceId) {
      const css = await LE.cssForPage(workspaceId, path).catch(() => '');
      if (css) out = out.replace('</head>', `<style data-rh-live-edit>\n${css}\n</style></head>`);
    }
    if (isOwnerSession(req.auth) && out.includes('</body>')) {
      const projectId = Number(req.query?.project) > 0 ? Number(req.query.project) : null;
      const cfg = JSON.stringify({ pagePath: path, projectId }).replace(/</g, '\\u003c');
      out = out.replace('</body>',
        `<link rel="stylesheet" href="/static/live-edit.css?v=941"><script>window.RH_LIVE_EDIT=${cfg};</script><script src="/static/live-edit.js?v=941" defer></script></body>`);
    }
    return out;
  });
}

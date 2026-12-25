// Shared tiny HTTP answers for public site routes.
export const notFound = (reply, why = 'page') => reply.code(404).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Not found</title><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem"><h1>Page not found</h1><p>This ${why === 'site' ? 'site' : 'page'} is not available.</p></body></html>`);


// Owner-written tracking code runs ONLY on a verified custom domain, which is a different origin from the app. On the app's own
// host (live path, share link, staff preview) it is never drawn, and the page is sandboxed to an opaque origin (no
// allow-same-origin), so nothing on a page can touch the app's cookies or storage.
export const SANDBOX = 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox';
export function codeAllowed(env) { return env.customDomain === true; }
export function withoutCode(settings, content) {
  return { settings: { ...settings, head_code: '', body_code: '' }, content: { ...content, head_code: '' } };
}

// Send a finished page. On the app's own host the page is always sandboxed to an opaque origin (no allow-same-origin); a verified
// custom domain gets the nonce policy, or none when the owner added their own tracking code.
export function sendHtml(reply, env, html, csp, status = 200) {
  if (csp) reply.header('Content-Security-Policy', env.customDomain ? csp : `${csp}; ${SANDBOX}`);
  else if (!env.customDomain) reply.header('Content-Security-Policy', SANDBOX);
  return reply.code(status).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'strict-origin-when-cross-origin').send(html);
}

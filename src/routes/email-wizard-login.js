// Connect Email wizard OAuth callbacks (/email-wizard/callback/<kind>), mirroring src/routes/mailbox-login.js:
// the signed session token minted at the connect start carries { k: kind, w, pr, u, exp }, so a code can only be
// redeemed by the same signed-in owner who started it, inside the 10-minute window. Registered by app.js; the
// whole surface 404s while EMAIL_WIZARD is off.
import { currentUser, readSession } from '../auth.js';
import { config } from '../config.js';
import * as eo from '../crm/email-oauth.js';

export default async function emailWizardLoginRoutes(app) {
  app.get('/email-wizard/callback/:kind', async (req, reply) => {
    if (!config.emailWizardEnabled) { reply.code(404); return { error: 'not_found' }; }
    const auth = await currentUser(req).catch(() => null);
    if (!auth?.user) { reply.code(401); return { error: 'Sign in first' }; }
    const kind = eo.oauthKind(req.params.kind);
    if (!kind) { reply.code(404); return { error: 'Unknown provider' }; }
    const st = readSession(String(req.query.state || ''));
    if (!st || st.k !== kind || Number(st.u) !== Number(auth.user.id) || Number(st.w) !== Number(auth.workspace.id) || Number(st.exp) < Date.now()) {
      reply.code(400); return { error: 'This sign-in link has expired. Start again from the Connect Email wizard.' };
    }
    const scope = { workspaceId: Number(st.w), projectId: Number(st.pr), userId: auth.user.id };
    const back = (qs) => reply.redirect(`/ros/settings/email-wizard?project=${scope.projectId}&${qs}`, 303);
    try { await eo.completeOAuthConnect(scope, kind, String(req.query.code || '')); }
    catch (e) { return back(`error=${encodeURIComponent(e.message)}`); }
    return back(`connected=${kind}`);
  });
}

import { q, one } from '../db.js';
import { setSessionCookie, clearSessionCookie, findUserByEmail, verifyPassword, hashPassword } from '../auth.js';
import * as push from '../crm/push.js';
import { validPassword, emailAccountToken, consumeAccountToken, createInvitation, acceptInvitation, tokenHash } from '../accounts.js';
import { completePasswordChange } from '../user-lifecycle.js';

const genericRecovery = 'If an account matches that email, a password reset link has been sent. Check your inbox and spam folder.';
export default async function accountRoutes(app) {
  const publicPage = (reply, mode, options = {}) => reply.view('public/account.ejs', { title: 'Account access', mode, message: null, error: null, token: '', ...options }, { layout: 'layout-public.ejs' });
  app.get('/forgot-password', async (req, reply) => publicPage(reply, 'forgot'));
  app.post('/forgot-password', async (req, reply) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const user = email.length <= 191 ? await findUserByEmail(email) : null;
    if (user) await emailAccountToken(user, 'reset');
    return publicPage(reply, 'forgot', { message: genericRecovery });
  });
  app.get('/reset-password', async (req, reply) => publicPage(reply, 'reset', { token: String(req.query.token || '').slice(0, 128) }));
  app.post('/reset-password', async (req, reply) => {
    const { token, password } = req.body || {};
    if (!validPassword(password)) return publicPage(reply.code(400), 'reset', { token: String(token || ''), error: 'Use a password between 12 and 1,024 characters.' });
    const ok = await consumeAccountToken(token, 'reset', password);
    if (!ok) return publicPage(reply.code(400), 'reset', { error: 'That link is invalid or expired. Request a new reset link.' });
    clearSessionCookie(reply);
    return publicPage(reply, 'done', { message: 'Password updated. All previous sessions have been signed out. You can now sign in.' });
  });
  // Email scanners may follow links; only a protected form submission consumes one.
  app.get('/verify-email', async (req, reply) => publicPage(reply, 'verify', { token: String(req.query.token || '').slice(0, 128) }));
  app.post('/verify-email', async (req, reply) => {
    const ok = await consumeAccountToken(req.body?.token, 'verify');
    return publicPage(reply.code(ok ? 200 : 400), 'done', ok ? { message: 'Your email is verified. Continue to your workspace.' } : { error: 'That link is invalid or expired. Request a new one from your Account page.' });
  });
  app.get('/accept-invite', async (req, reply) => {
    const token = String(req.query.token || '').slice(0, 128);
    const invite = await one('SELECT email FROM workspace_invitations WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()', [tokenHash(token)]);
    return publicPage(reply.code(invite ? 200 : 400), invite ? 'invite' : 'done', { token, error: invite ? null : 'That invitation is invalid or expired.' });
  });
  app.post('/accept-invite', async (req, reply) => {
    const user = await acceptInvitation(req.body?.token, { name: req.body?.name, password: req.body?.password });
    if (!user) return publicPage(reply.code(400), 'invite', { token: String(req.body?.token || ''), error: 'Use a valid invitation and a password of at least 12 characters. Existing accounts cannot be moved by invitation.' });
    setSessionCookie(reply, user);
    return reply.redirect('/overview');
  });
  app.get('/account', async (req, reply) => {
    const projects = await q('SELECT id, name, domain FROM projects WHERE workspace_id = ?', [req.auth.workspace.id]);
    // Push notifications panel (127): this user's devices and the quiet switch. The page still renders if the table is missing.
    const who = { workspaceId: req.auth.workspace.id, userId: req.auth.user.id };
    const pushState = { devices: await push.listDevices(who).catch(() => []), quiet: await push.isQuiet(who).catch(() => false), appDevices: await push.listAppDevices(who).catch(() => []) };
    const deletion = await (await import('../account-delete.js')).deletionState(req.auth).catch(() => null);
    const mustChange = req.auth.user?.must_change_at ? { note: req.auth.user.must_change_note || 'reset by an admin' } : null;
    return reply.page('public/profile.ejs', { title: 'Your account', auth: req.auth, projects, project: projects[0] || null, embed: false, message: req.query.message || '', error: req.query.error || '', push: pushState, deletion, mustChange });
  });
  app.post('/account/verification', async (req, reply) => {
    if (!req.auth.user.email_verified_at) {
      const result = await emailAccountToken(req.auth.user, 'verify');
      if (!result.sent) return reply.redirect('/account?error=Email%20could%20not%20be%20sent.%20Please%20contact%20support.');
    }
    return reply.redirect('/account?message=Check%20your%20inbox%20for%20the%20verification%20link.');
  });
  app.post('/account/password', async (req, reply) => {
    const user = await one('SELECT * FROM users WHERE id = ?', [req.auth.user.id]);
    if (!verifyPassword(String(req.body?.current_password || ''), user.password_hash) || !validPassword(req.body?.password)) return reply.redirect('/account?error=Check%20your%20current%20password%20and%20use%20at%20least%2012%20characters%20for%20the%20new%20one.');
    await q('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?', [hashPassword(req.body.password), user.id]);
    await q('UPDATE account_tokens SET consumed_at = NOW() WHERE user_id = ? AND consumed_at IS NULL', [user.id]);
    await completePasswordChange(user.id);
    clearSessionCookie(reply);
    return reply.redirect('/login');
  });
  app.post('/account/revoke-sessions', async (req, reply) => {
    await q('UPDATE users SET session_version = session_version + 1 WHERE id = ?', [req.auth.user.id]);
    clearSessionCookie(reply);
    return reply.redirect('/login');
  });
  app.post('/settings/members/invite', async (req, reply) => {
    const role = String(req.body?.role || 'member');
    if (role === 'admin' && req.auth.user.role !== 'owner') return reply.code(403).send({ error: 'owner_required' });
    const result = await createInvitation({ workspaceId: req.auth.workspace.id, invitedBy: req.auth.user.id, email: String(req.body?.email || '').trim().toLowerCase(), role });
    return reply.redirect(`/settings/members?${result.ok ? 'message=Invitation%20sent.' : `error=${encodeURIComponent(result.error)}`}`);
  });
  app.post('/settings/members/:id/role', async (req, reply) => {
    if (req.auth.user.role !== 'owner') return reply.code(403).send({ error: 'owner_required' });
    const role = String(req.body?.role || '');
    if (!['admin', 'member', 'viewer'].includes(role)) return reply.code(400).send({ error: 'invalid_role' });
    const result = await q('UPDATE users SET role = ?, session_version = session_version + 1 WHERE id = ? AND workspace_id = ? AND role <> "owner"', [role, Number(req.params.id), req.auth.workspace.id]);
    return result.affectedRows ? reply.redirect('/settings/members') : reply.code(404).send({ error: 'member_not_found' });
  });
  app.post('/settings/members/:id/remove', async (req, reply) => {
    if (req.auth.user.role !== 'owner') return reply.code(403).send({ error: 'owner_required' });
    const result = await q('DELETE FROM users WHERE id = ? AND workspace_id = ? AND role <> "owner"', [Number(req.params.id), req.auth.workspace.id]);
    return result.affectedRows ? reply.redirect('/settings/members') : reply.code(404).send({ error: 'member_not_found' });
  });
  app.post('/settings/invitations/:id/revoke', async (req, reply) => {
    await q('UPDATE workspace_invitations SET revoked_at = NOW() WHERE id = ? AND workspace_id = ? AND accepted_at IS NULL', [Number(req.params.id), req.auth.workspace.id]);
    return reply.redirect('/settings/members');
  });
  app.post('/settings/api-keys/:id/revoke', async (req, reply) => {
    await q('UPDATE api_keys SET revoked_at = NOW() WHERE id = ? AND workspace_id = ?', [Number(req.params.id), req.auth.workspace.id]);
    return reply.redirect('/settings/api-keys');
  });
}

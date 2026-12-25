// Connect Email wizard: the state and the four actions behind src/ros/email-wizard-plugin.js. Everything here
// composes existing pieces — the provider chain (email-providers.js), the settings switch and the gate chain
// (email-out.js), the OAuth module (email-oauth.js) — and changes no sending rule. The one switch the wizard
// flips is crm_workspace_settings.outbound_email, and only on the owner's explicit confirm.
import { config } from '../config.js';
import { isConfigured } from '../integrations/mail.js';
import { emailSettings, saveEmailSettings, sendDirect, fromAddress } from './email-out.js';
import { listProviders } from './email-providers.js';
import { OAUTH_KINDS, oauthReady } from './email-oauth.js';
import { domainOf } from './comm-rules.js';
import { fail, str } from './store.js';

export async function wizardState(scope) {
  const settings = await emailSettings(scope.workspaceId);
  const providers = await listProviders(scope);
  const oauth = {};
  for (const kind of OAUTH_KINDS) {
    const row = providers.find((p) => p.kind === kind) || null;
    oauth[kind] = { ready: oauthReady(kind), connected: row ? { id: row.id, account: row.username || row.from_email, enabled: row.enabled } : null };
  }
  return {
    settings, providers, oauth,
    managed: { configured: isConfigured(), from: config.smtp.from || config.smtp.user || '' },
    outboundOn: !!Number(settings.outbound_email),
    senderDomain: domainOf(fromAddress(settings)),
    dns: settings.dns || null,
  };
}

// Managed path: the business display name + reply-to only. Sending itself uses the server-level mailbox
// (config.smtp); when that is unset the wizard says so and never pretends the account is connected.
export async function saveManaged(scope, input) {
  const name = str(input.display_name, { max: 120, label: 'Business name' }).replace(/["\r\n<>]/g, '');
  const reply = String(input.reply_to ?? '').trim().toLowerCase();
  if (reply && !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(reply)) fail(400, 'The reply-to address is not a valid email address');
  await saveEmailSettings(scope, { sender_name: name, reply_to: reply });
  return { saved: true };
}

// The arm step: outbound_email stays off until the owner explicitly confirms here. saveEmailSettings logs the
// flip as an email.switch activity when a project is in scope.
export async function armOutbound(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Tick the box to turn email sending on');
  await saveEmailSettings(scope, { outbound_email: 1 });
  return { armed: true };
}

// Prove-it step: the test always goes to the signed-in owner's own address (sendDirect is outside the sending
// switch on purpose — it is a setup check, not a campaign send — and the plugin never passes a typed recipient).
export async function wizardTestSend(scope, ownerEmail) {
  if (!ownerEmail) fail(400, 'Your account has no email address to send the test to');
  return sendDirect(scope.workspaceId, { to: ownerEmail, subject: 'RankHub email test', text: 'This is a test email from your RankHub Connect Email wizard. If you can read it, sending works.' });
}

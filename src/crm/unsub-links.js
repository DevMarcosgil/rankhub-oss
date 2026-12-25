// Unsubscribe trigger links by channel (GHL parity W4.1, D-A3-047). A trigger link of kind "unsubscribe" is a normal tracked link
// (/l/<code>?k=<contact key>, src/crm/sites.js) that also switches ONE channel off for the contact who clicked it. The contact key
// is the HMAC the link already carries, so a stranger cannot unsubscribe someone else, and a click with no contact does nothing.
// The channel is a consent row (crm_consent, the same table the email unsubscribe link and the STOP keyword write), so sending
// gates already honour it. sms, email and whatsapp are channels RankHub sends on; gmb and facebook are recorded so a
// workflow can react (Contact DND raised), because no outbound sender exists for them yet.
import { activity } from './store.js';
import { emitDndChange } from './messaging.js';
import { normalizeAddress } from './messaging.js';

export const UNSUB_CHANNELS = ['sms', 'email', 'whatsapp', 'gmb', 'facebook', 'all'];
export const UNSUB_LABELS = { sms: 'SMS', email: 'Email', whatsapp: 'WhatsApp', gmb: 'Google Business Profile messages', facebook: 'Facebook Messenger', all: 'Every channel' };
const SENDERS = ['sms', 'email', 'whatsapp'];
export const channelsOf = (c) => (c === 'all' ? UNSUB_CHANNELS.filter((x) => x !== 'all') : UNSUB_CHANNELS.includes(c) ? [c] : []);

// Inside a transaction. Returns the channels that really flipped to unsubscribed.
export async function applyUnsubscribe(db, scope, contactId, channel, name = '') {
  const contact = await db.get('SELECT id, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL', [contactId, scope.workspaceId, scope.projectId]);
  if (!contact) return [];
  const done = [];
  for (const ch of channelsOf(channel)) {
    const address = SENDERS.includes(ch) ? (normalizeAddress(ch === 'email' ? 'email' : ch, ch === 'email' ? contact.email : contact.phone) || ch) : ch;
    const was = await db.get('SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=? FOR UPDATE', [contact.id, ch, scope.workspaceId]);
    await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,'revoked',1,?)
      ON DUPLICATE KEY UPDATE suppressed=1, status='revoked', source=VALUES(source), updated_at=CURRENT_TIMESTAMP(3)`, [contact.id, ch, scope.workspaceId, scope.projectId, String(address).slice(0, 254), `Unsubscribe link: ${name}`.slice(0, 120)]);
    if (await emitDndChange(db, scope, contact.id, ch, was?.suppressed, 1, 'unsubscribe_link')) done.push(ch);
    else if (!was || !Number(was.suppressed)) done.push(ch);
  }
  if (done.length) await activity(db, scope, 'consent.unsubscribed', contact.id, `Unsubscribed from ${done.join(', ')} by trigger link ${name}`.slice(0, 480));
  return done;
}

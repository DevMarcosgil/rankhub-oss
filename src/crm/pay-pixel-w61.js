// W6.1 D-A6-010: ad pixel events at checkout (InitiateCheckout when the customer presses Pay, AddPaymentInfo when the processor
// confirms the payment details). This is the plumbing only, behind the server flag CRM_PAY_PIXEL (default off). When the flag is on AND the
// project has a Meta pixel (ADS_META_PIXEL, or a saved Meta connection), the event is queued as a Conversions API row in ad_conversions
// (src/ads/conversions.js: the email and phone are hashed before they are stored, the row is idempotent per event id). Nothing is sent
// from here: the queue is flushed by the existing explicit step, which needs the Meta credentials. A failure never blocks a payment.
import { config } from '../config.js';
import { metaCreds } from '../ads/creds.js';
import { queueConversion } from '../ads/conversions.js';

export const PIXEL_EVENTS = ['InitiateCheckout', 'AddPaymentInfo'];
export const pixelFlagOn = () => config.crm?.payPixelEvents === true;

// Pure. The idempotency id of one event: the same transaction never queues the same event twice.
export const eventIdFor = (event, transactionId) => `${event === 'InitiateCheckout' ? 'ic' : 'api'}-tx${Number(transactionId)}`;

// Returns { queued, reason }. Never throws.
export async function firePayEvent(scope, { event, contactId, valueCents = null, transactionId }) {
  try {
    if (!PIXEL_EVENTS.includes(event)) return { queued: false, reason: 'unknown event' };
    if (!pixelFlagOn()) return { queued: false, reason: 'CRM_PAY_PIXEL is off' };
    if (!contactId) return { queued: false, reason: 'no contact' };
    const creds = metaCreds();
    if (!creds || !creds.pixelId) return { queued: false, reason: 'no Meta pixel for this project' };
    const out = await queueConversion(scope, { platform: 'meta', eventName: event, contactId, valueCents, eventId: eventIdFor(event, transactionId) });
    return { queued: !!out.queued, reason: out.queued ? '' : 'already queued' };
  } catch (e) {
    return { queued: false, reason: String(e.message || e).slice(0, 160) };
  }
}

// Cc and Bcc screening for an email that is about to be queued or sent (Roofr L5 send dialogs: RX-w8-32, RX-w4-15, RX-w4-41, RX-w5-25).
// A copy address has no contact of its own, so consent cannot be asked of it; the checks that do not need a contact are made here:
// a valid address, not suppressed or revoked in this workspace (by address, or by a contact that has this email), not on a blocked
// domain, not an address that failed the email check. An address that fails is DROPPED from the copies and reported, so the main
// recipient still gets the message and a person who opted out never does. Pure data in, plain lists out; no sending here.
import { q, one } from '../db.js';

const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
export const splitList = (v) => String(v || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

// db: a transaction handle ({get, all}) or null for the pool. Returns { cc, bcc, skipped: [{ address, why }] }.
export async function screenCopies(db, workspaceId, { cc = [], bcc = [], to = '' } = {}) {
  const h = db || { get: one, all: q };
  const { blockedDomainFor } = await import('./email-w23.js'); // dynamic: this module is loaded by the send path, which email-w23 also feeds
  const { failedValidation } = await import('./email-health.js');
  const seen = new Set([String(to || '').toLowerCase()]);
  const skipped = [];
  const keep = async (list) => {
    const out = [];
    for (const raw of [].concat(list || [])) {
      const a = String(raw || '').trim().toLowerCase();
      if (!a || seen.has(a)) continue;
      seen.add(a);
      if (!EMAIL.test(a)) { skipped.push({ address: a.slice(0, 80), why: 'not an email address' }); continue; }
      const byAddress = await h.get("SELECT 1 AS x FROM crm_consent WHERE workspace_id=? AND channel='email' AND LOWER(address)=? AND (suppressed=1 OR status='revoked') LIMIT 1", [workspaceId, a]);
      const byContact = byAddress ? null : await h.get("SELECT 1 AS x FROM crm_consent k JOIN crm_contacts c ON c.id=k.contact_id AND c.workspace_id=k.workspace_id WHERE k.workspace_id=? AND k.channel='email' AND LOWER(c.email)=? AND (k.suppressed=1 OR k.status='revoked') LIMIT 1", [workspaceId, a]);
      if (byAddress || byContact) { skipped.push({ address: a, why: 'opted out or unsubscribed' }); continue; }
      if (await blockedDomainFor(h, workspaceId, a)) { skipped.push({ address: a, why: 'its domain is blocked' }); continue; }
      const bad = await failedValidation(h, workspaceId, a);
      if (bad) { skipped.push({ address: a, why: 'failed the email check' }); continue; }
      out.push(a);
    }
    return out;
  };
  const ccOut = await keep(cc);
  const bccOut = await keep(bcc);
  return { cc: ccOut, bcc: bccOut, skipped };
}
export const skippedNote = (skipped) => (skipped.length ? `Not copied: ${skipped.map((s) => `${s.address} (${s.why})`).join('; ')}`.slice(0, 200) : '');

// realty_listing_to_crm: one MLS listing -> a contact in the RankHub native CRM. No SQL here: the contact goes
// through the GHL-compatible routes in src/api/ghl.js (upsert, add tags, create note), re-entered as the caller by
// `rest({ method, path, body })`, so their scoping, write scope, validation and audit rows apply unchanged.
import { findListing } from './flexmls.js';

const isErr = (r) => !!(r && typeof r === 'object' && r.error);
const usd = (n) => (Number.isFinite(Number(n)) && n !== null && n !== '' ? `$${Math.round(Number(n)).toLocaleString('en-US')}` : 'not in MLS');

export function noteFor({ mls_number, role, fields, link }) {
  return [
    `MLS ${mls_number} (${role})`,
    `Address: ${fields.UnparsedAddress || 'not in MLS'}`,
    `List price: ${usd(fields.ListPrice)}`,
    `Status: ${fields.MlsStatus || 'not in MLS'}`,
    `FlexMLS: ${link || 'no link returned'}`,
    `Source: FlexMLS MCP, ${new Date().toISOString().slice(0, 10)}`,
  ].join('\n');
}

/** Returns { status, body } like a REST answer. confirm=true is required before anything is read or written. */
export async function listingToCrm({ call, rest, args = {} }) {
  const { mls_number, contact = {}, role, confirm, project } = args;
  if (confirm !== true) return { status: 400, body: { error: 'confirm_required', message: 'realty_listing_to_crm writes to the CRM: send confirm=true.' } };
  if (!mls_number || !/^[A-Za-z0-9-]{3,20}$/.test(String(mls_number))) return { status: 400, body: { error: 'bad_request', message: 'Send mls_number.' } };
  if (!['seller', 'buyer'].includes(role)) return { status: 400, body: { error: 'bad_request', message: 'role is seller or buyer.' } };
  const name = String(contact.name || '').trim();
  if (!name) return { status: 400, body: { error: 'bad_request', message: 'contact.name is required.' } };
  const l = await findListing(call, { mls_number, select: 'ListingId,ListingKey,UnparsedAddress,ListPrice,MlsStatus' });
  if (isErr(l)) return { status: l.error === 'not_found' ? 404 : l.error === 'flexmls_not_connected' ? 409 : 502, body: l };
  const up = await rest({ method: 'POST', path: '/api/v1/ghl/contacts/upsert', body: { locationId: project ? String(project) : undefined, name, email: contact.email || undefined, phone: contact.phone || undefined, source: 'flexmls' } });
  if (up.status >= 400) return up;
  const id = up.body?.contact?.id;
  if (!id) return { status: 502, body: { error: 'crm_failed', message: 'The CRM did not return a contact id.' } };
  const tag = `mls-${String(mls_number).toLowerCase()}`;
  const tags = await rest({ method: 'POST', path: `/api/v1/ghl/contacts/${encodeURIComponent(id)}/tags`, body: { tags: [tag] } });
  if (tags.status >= 400) return tags;
  const body = noteFor({ mls_number, role, fields: l.fields, link: l.link });
  const note = await rest({ method: 'POST', path: `/api/v1/ghl/contacts/${encodeURIComponent(id)}/notes`, body: { body } });
  if (note.status >= 400) return note;
  return { status: 200, body: { contact_id: id, new: !!up.body.new, tag, tags: tags.body?.tags || [tag], note: body, listing: { mls_number: String(mls_number), address: l.fields.UnparsedAddress ?? null, list_price: l.fields.ListPrice ?? null, status: l.fields.MlsStatus ?? null, FlexmlsLink: l.link } } };
}

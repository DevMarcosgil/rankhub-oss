// Row action menus for the Payments lists (Invoices & Estimates). Pure: no database, no writes.
// The document page is the source of truth for what may be done to a document; these lists only
// surface the same actions on the row, with the same state and role gates, so a menu never offers
// an action the document page would refuse. A descriptor is serializable on purpose: the Classic
// templates render it, and the ROS/JSON view of the same page carries it unchanged.
//
// Descriptor: { key, label, type: 'link' | 'post', href?: 'doc' | 'pdf' | 'job',
//               action?: string, fields?: object, confirm?: string, danger?: bool, primary?: bool }
// 'link' hrefs are resolved by the template against the page base; 'post' actions post to the
// same tool the document page posts to, with document_id added by the template.

const view = { key: 'view', label: 'View', type: 'link', href: 'doc' };
const pdf = { key: 'pdf', label: 'Download PDF', type: 'link', href: 'pdf' };
const jobLink = { key: 'job', label: 'Open job', type: 'link', href: 'job' };
const edit = { key: 'edit', label: 'Edit', type: 'link', href: 'doc' };
const duplicate = (d) => ({ key: 'duplicate', label: 'Duplicate', type: 'post', action: 'duplicate', fields: { contact_id: String(d.contact_id ?? '') } });

export function estimateRowActions(d, { canEdit = false, canManage = false } = {}) {
  const s = String(d.status || '');
  const out = [{ ...view }];
  if (canEdit && s === 'draft') out.push({ ...edit });
  out.push({ ...pdf });
  if (d.field_job_id) out.push({ ...jobLink });
  if (s === 'void' || s === 'invoiced') {
    if (canEdit && s === 'invoiced') out.push(duplicate(d));
    return out;
  }
  if (canEdit && s === 'draft') out.push({ key: 'send', label: 'Mark sent', type: 'post', action: 'finalize' });
  if (canEdit && s === 'sent') out.push({ key: 'accept', label: 'Mark accepted', type: 'post', action: 'respond', fields: { answer: 'accepted' } });
  if (canEdit) out.push(duplicate(d));
  if (canEdit && ['draft', 'sent', 'accepted'].includes(s)) {
    out.push({ key: 'convert', label: 'Convert to invoice', type: 'post', action: 'convert', ...(s === 'accepted' ? { primary: true } : {}) });
  }
  if (canManage && s !== 'invoiced') out.push({ key: 'void', label: 'Void', type: 'post', action: 'void', confirm: `Void ${d.number || `draft #${d.id}`}? It stays on file at zero.` });
  if (canManage && ['draft', 'declined'].includes(s)) {
    out.push({ key: 'delete', label: 'Delete', type: 'post', action: 'delete-estimate', fields: { confirm: '1' }, danger: true, confirm: `Delete ${d.number || `draft #${d.id}`}? This cannot be undone.` });
  }
  return out;
}

export function invoiceRowActions(d, { canEdit = false } = {}) {
  // The additions to the invoice list menu: View / PDF / Open job / Void / Delete already live
  // in the list template itself, so this returns only what that menu was missing.
  const s = String(d.status || '');
  if (s === 'void' || !canEdit) return [];
  const out = [];
  if (s === 'draft') {
    out.push({ ...edit });
    out.push({ key: 'issue', label: 'Issue invoice', type: 'post', action: 'finalize' });
  }
  if (['issued', 'partial'].includes(s)) {
    out.push({ key: 'record-payment', label: 'Record payment', type: 'link', href: 'doc' });
    out.push({ key: 'send', label: 'Email / text invoice', type: 'link', href: 'doc' });
  }
  out.push(duplicate(d));
  out.push({ key: 'copy-to-estimate', label: 'Copy to estimate', type: 'post', action: 'convert-to-estimate' });
  return out;
}

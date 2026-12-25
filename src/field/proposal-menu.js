// src/field/proposal-menu.js — Roofr L4 RX-w1-36: the kebab menu on a proposal card on the job page. Pure, no database.
// Every item points at an action that already exists: the job's own status move (action=move on /field/job, with its
// role check, Job Log line and job.status workflow trigger), the proposal page, its PDF route, the material order page and
// the list page's copy-proposal. Nothing here changes data. Items the person may not use, or that the proposal's status
// makes pointless, are left out, and the server refuses them again.
//
// Only unshared drafts offer deletion. The store locks and checks the status again on submission.

// The workflow statuses a proposal move lands on: the first status with the "won" (or "lost") journey step. A custom
// workflow that has none gets no item; kind is not used because "In Progress" and "Invoiced" are kind won as well.
export function outcomeStatuses(statuses = []) {
  const live = (statuses || []).filter(s => s && s.label && !Number(s.hidden || 0));
  const won = live.find(s => s.journey_step === 'won');
  const lost = live.find(s => s.journey_step === 'lost');
  return { won: won ? won.label : null, lost: lost ? lost.label : null };
}

const q = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])).toString();

// card: a row from proposal-lists cardOf. job: { id, status, trashed }. perms: { jobs_edit, money_edit }.
// Returns the items in menu order: { key, label, href } for a link, { key, label, post: { action, url, fields } } for a form.
export function menuItems(card, { pid, job, perms = {}, statuses = [] } = {}) {
  const items = [];
  if (!card || !job) return items;
  const { won, lost } = outcomeStatuses(statuses);
  const open = !job.trashed;
  const move = (key, label, status) => ({ key, label, post: { action: 'move', url: '/field/job', fields: { project: pid, action: 'move', job_id: job.id, expected_status: job.status || '', status, tab: 'overview' } } });
  if (perms.jobs_edit && open && won && job.status !== won) items.push(move('move-won', 'Move to won', won));
  if (perms.jobs_edit && open && lost && job.status !== lost) items.push(move('move-lost', 'Move to lost', lost));
  const page = `/field/proposal?${q({ project: pid, id: card.id })}`;
  if (card.status === 'signed' || !perms.money_edit) items.push({ key: 'preview', label: 'Preview', href: `/field/proposal/${card.id}/preview?${q({ project: pid })}` });
  else items.push({ key: 'preview-send', label: 'Preview and send', href: page });
  if (perms.money_edit) items.push({ key: 'material-order', label: 'Material order', href: `/field/order?${q({ project: pid, proposal: card.id })}` });
  if (card.has_pdf) items.push({ key: 'download', label: 'Download proposal', href: `/field/proposal/${card.id}/${card.status === 'signed' ? 'signed' : 'proposal'}.pdf?${q({ project: pid })}` });
  if (perms.money_edit) items.push({ key: 'copy', label: 'Make a copy', post: { action: 'copy-proposal', url: '/field/proposals', fields: { project: pid, action: 'copy-proposal', id: card.id } } });
  if (open && perms.money_edit && card.status === 'draft') {
    items.push({ key: 'delete', label: 'Delete draft', confirm: true, post: { url: '/field/proposals',
      fields: { project: pid, job: job.id, action: 'delete-proposal', id: card.id, revision: card.revision } } });
  }
  // Proposal Trash (915): every live proposal can go to the trash from here too. One the customer
  // already has (sent / viewed / co-signing / signed) voids on the way in, so its menu item carries
  // the void confirm; the store refuses without it and checks the status again on submission.
  if (open && perms.money_edit) {
    if (['sent', 'viewed', 'partially_signed', 'signed'].includes(card.status)) {
      items.push({ key: 'trash', label: 'Void and move to trash', confirm: true, confirm_label: 'Confirm: void this proposal and move it to the trash', post: { url: '/field/proposals',
        fields: { project: pid, action: 'trash-proposal', id: card.id, revision: card.revision, confirm_void: '1' } } });
    } else {
      items.push({ key: 'trash', label: 'Move to trash', post: { url: '/field/proposals',
        fields: { project: pid, action: 'trash-proposal', id: card.id, revision: card.revision } } });
    }
  }
  return items;
}

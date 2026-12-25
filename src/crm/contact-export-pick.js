// src/crm/contact-export-pick.js — GHL parity W4.7 D-A3-097: the contact CSV with a field picker, and the ticked rows only.
// Read only. The rows come from listForView, so the project, the type and search filters and the assigned-only rule are the
// same as on the By type tab. A ticked id that is not in that list (another project, another workspace, or not visible to the
// caller) is dropped, never looked up. Formula guard and quoting are the shared csvCell.
import { listForView } from './contact-profile.js';
import { DEFAULT_TYPE, phoneWithExt } from './contact-rules.js';
import { csvCell } from '../util/csv.js';

const day = v => (v ? (v instanceof Date ? v : new Date(v)).toISOString().slice(0, 10) : '');
export const PICK_COLUMNS = [
  { key: 'name', label: 'Name', get: r => r.name || '' },
  { key: 'email', label: 'Email', get: r => r.email || '' },
  { key: 'email2', label: 'Second email', get: r => r.email2 || '' },
  { key: 'phone', label: 'Phone', get: r => phoneWithExt(r.phone, r.phone_ext) },
  { key: 'phone2', label: 'Second phone', get: r => phoneWithExt(r.phone2, r.phone2_ext) },
  { key: 'type', label: 'Type', get: r => r.contact_type || DEFAULT_TYPE },
  { key: 'label', label: 'Label or role', get: r => r.label_role || '' },
  { key: 'job', label: 'Latest job', get: r => r.latest_job_code || '' },
  { key: 'created', label: 'Created', get: r => day(r.created_at) },
];
const MAX_IDS = 1000;

// input: { type, search, ids: [contact ids], cols: [column keys] }. No ids asked = every row of the list. No known column = all of them.
export async function exportPicked(scope, { type = '', search = '', ids = [], cols = [] } = {}) {
  const picked = PICK_COLUMNS.filter(c => cols.includes(c.key));
  const columns = picked.length ? picked : PICK_COLUMNS;
  const want = new Set(ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0).slice(0, MAX_IDS));
  const rows = await listForView(scope, { type: String(type || ''), search: String(search || ''), limit: 2000 });
  // Ticked ids that are all unusable (not numbers) export nothing, never the whole list.
  const chosen = ids.length ? rows.filter(r => want.has(Number(r.id))) : rows;
  const head = columns.map(c => csvCell(c.label)).join(',');
  const body = chosen.map(r => columns.map(c => csvCell(c.get(r))).join(','));
  return { filename: 'contacts-picked.csv', csv: [head, ...body].join('\r\n') + '\r\n', count: chosen.length };
}

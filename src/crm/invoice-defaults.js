// Invoice settings that new invoices read (Roofr walk rows RX-w4-08, 09, 11, lane K):
//   - starting number: the next number the counter hands to an invoice that has no job id to use (a job's invoice is
//     numbered by its job code). Raising it is always fine; going lower is refused if it would repeat a number in use.
//   - default memo and footer: copied onto every new invoice (plain text, 2,000 characters each) and printed on its PDF.
//     Clearing a memo or footer on an invoice leaves it off that invoice's paper.
//   - view choices per invoice: whether the customer's PDF shows quantities, per-line prices and the totals block.
import { one } from '../db.js';
import { tx, fail, activity } from './store.js';
import { textLimit } from './invoice-lines.js';

export const NUMBER_MAX = 99999999;
export const VIEW_FIELDS = [['view_quantity', 'Quantities'], ['view_prices', 'Price and amount on each line'], ['view_total', 'Totals block']];

// Pure. `used` = numbers already issued (strings). Returns the number to store or throws a plain message.
export function checkStartingNumber(value, { current = 1, used = [], prefix = 'INV-' } = {}) {
  const s = String(value ?? '').trim().replace(/^#/, '');
  if (!/^\d{1,8}$/.test(s)) fail(400, 'The starting number is whole digits, like 1001');
  const n = Number(s);
  if (n < 1 || n > NUMBER_MAX) fail(400, 'The starting number is between 1 and 99,999,999');
  if (n < current) {
    const hit = highestUsed(used, prefix);
    if (hit >= n) fail(409, `That would repeat ${prefix}${String(hit).padStart(4, '0')} or a later number already in use. Choose ${hit + 1} or higher.`);
  }
  return n;
}
export function highestUsed(used, prefix) {
  let top = 0;
  for (const num of used) {
    const t = String(num ?? '');
    if (!t.startsWith(prefix)) continue;
    const rest = t.slice(prefix.length);
    if (/^\d+$/.test(rest)) top = Math.max(top, Number(rest));
  }
  return top;
}

export async function readDefaults(scope) {
  const s = await one('SELECT invoice_prefix, default_memo, default_footer FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const c = await one("SELECT next_number FROM crm_doc_counters WHERE project_id=? AND kind='invoice'", [scope.projectId]);
  return { prefix: s?.invoice_prefix || 'INV-', default_memo: s?.default_memo || '', default_footer: s?.default_footer || '', next_number: Number(c?.next_number || 1) };
}

export async function saveDefaults(scope, input) {
  const memo = textLimit(input.default_memo, 'Default memo'); const footer = textLimit(input.default_footer, 'Default footer');
  const wantsNumber = input.starting_number != null && String(input.starting_number).trim() !== '';
  return tx(async (db) => {
    await db.run('INSERT INTO crm_payment_settings (project_id, workspace_id, default_memo, default_footer) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE default_memo=VALUES(default_memo), default_footer=VALUES(default_footer), updated_at=CURRENT_TIMESTAMP(3)',
      [scope.projectId, scope.workspaceId, memo, footer]);
    let next = null;
    if (wantsNumber) {
      const cfg = await db.get('SELECT invoice_prefix FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
      const prefix = cfg?.invoice_prefix || 'INV-';
      await db.run("INSERT IGNORE INTO crm_doc_counters (project_id, kind, next_number) VALUES (?, 'invoice', 1)", [scope.projectId]);
      const cur = await db.get("SELECT next_number FROM crm_doc_counters WHERE project_id=? AND kind='invoice' FOR UPDATE", [scope.projectId]);
      const used = (await db.all("SELECT number FROM crm_documents WHERE project_id=? AND workspace_id=? AND kind='invoice' AND number LIKE ?", [scope.projectId, scope.workspaceId, `${prefix.replace(/[%_\\]/g, '')}%`])).map((r) => r.number);
      next = checkStartingNumber(input.starting_number, { current: Number(cur.next_number), used, prefix });
      await db.run("UPDATE crm_doc_counters SET next_number=? WHERE project_id=? AND kind='invoice'", [next, scope.projectId]);
    }
    await activity(db, scope, 'invoice.defaults', 0, `memo ${memo.length} chars, footer ${footer.length} chars${next ? `, next number ${next}` : ''}`);
    return { saved: true, next_number: next };
  });
}

// Called by createDocument inside its transaction: a new invoice starts with the saved memo and footer.
export async function applyDefaults(db, scope, docId) {
  const s = await db.get('SELECT default_memo, default_footer FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!s || (!s.default_memo && !s.default_footer)) return false;
  await db.run('UPDATE crm_documents SET memo=?, footer=? WHERE id=? AND workspace_id=? AND kind=?', [s.default_memo || '', s.default_footer || '', docId, scope.workspaceId, 'invoice']);
  return true;
}

const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
export async function saveView(scope, input) {
  const pay = await import('./payments.js');
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Customer view choices belong to invoices');
    if (d.status === 'void') fail(409, 'A void invoice keeps its layout');
    const v = { view_quantity: flag(input.view_quantity), view_prices: flag(input.view_prices), view_total: flag(input.view_total) };
    await db.run('UPDATE crm_documents SET view_quantity=?, view_prices=?, view_total=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [v.view_quantity, v.view_prices, v.view_total, d.id, scope.workspaceId]);
    await activity(db, scope, 'invoice.view', d.id, `quantities ${v.view_quantity ? 'shown' : 'hidden'}, prices ${v.view_prices ? 'shown' : 'hidden'}, totals ${v.view_total ? 'shown' : 'hidden'}`);
    return { id: d.id, ...v };
  });
}

// Pure: which line columns the customer copy prints. An older row without the columns prints everything.
export function lineColumns(view) {
  const on = (x) => x == null || Number(x) !== 0;
  return { quantity: on(view?.view_quantity), prices: on(view?.view_prices), totals: on(view?.view_total) };
}

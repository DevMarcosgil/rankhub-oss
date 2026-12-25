// src/field/suppliers.js - supplier records with branches (Roofr RX-w4-28, migration 500).
// The owner types each supplier: account number, order email, phone and the pickup branches with their addresses.
// Nothing is seeded and nothing is sent. A branch fills the pickup address of a material order; a supplier's order
// email fills the To line of the supplier email DRAFT, which stays a draft.
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const s2 = (s) => [s.workspaceId, s.projectId];

// Pure: the checked fields of a supplier form.
export function supplierFields(input = {}) {
  const email = str(input.order_email ?? '', { max: 190, label: 'Order email' });
  if (email && !EMAIL.test(email)) fail(400, 'Order email is not an email address');
  return {
    name: str(input.name ?? '', { min: 1, max: 80, label: 'Supplier name' }),
    account_number: str(input.account_number ?? '', { max: 60, label: 'Account number' }) || null,
    order_email: email || null,
    phone: str(input.phone ?? '', { max: 40, label: 'Phone' }) || null,
    notes: str(input.notes ?? '', { max: 500, label: 'Notes' }) || null,
  };
}
// Pure: the checked fields of a branch form.
export function branchFields(input = {}) {
  return {
    name: str(input.name ?? '', { min: 1, max: 80, label: 'Branch name' }),
    address: str(input.address ?? '', { min: 1, max: 255, label: 'Branch address' }),
    phone: str(input.phone ?? '', { max: 40, label: 'Branch phone' }) || null,
  };
}
// Pure: the pickup label and address of a branch, as the order page lists it.
export const branchChoice = (sup, br) => ({ id: br.id, supplier: sup.name, label: `${sup.name} - ${br.name}`, address: br.address });

export async function listSuppliers(scope, { archived = false } = {}) {
  const sups = await q(`SELECT id, name, account_number, order_email, phone, notes, archived FROM field_suppliers WHERE workspace_id=? AND project_id=?${archived ? '' : ' AND archived=0'} ORDER BY name`, s2(scope));
  const brs = sups.length ? await q('SELECT id, supplier_id, name, address, phone FROM field_supplier_branches WHERE workspace_id=? AND project_id=? ORDER BY name', s2(scope)) : [];
  return sups.map(r => ({
    id: Number(r.id), name: r.name, account_number: r.account_number || '', order_email: r.order_email || '', phone: r.phone || '', notes: r.notes || '', archived: !!Number(r.archived),
    branches: brs.filter(b => Number(b.supplier_id) === Number(r.id)).map(b => ({ id: Number(b.id), name: b.name, address: b.address, phone: b.phone || '' })),
  }));
}
async function supplierRow(scope, id) {
  const row = await one('SELECT id, name FROM field_suppliers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Supplier'), ...s2(scope)]);
  if (!row) fail(404, 'Supplier not found');
  return row;
}
// Create, or update when supplier_id is given. The name is unique in the project.
export async function saveSupplier(scope, input = {}) {
  const f = supplierFields(input);
  const id = input.supplier_id ? Number((await supplierRow(scope, input.supplier_id)).id) : null;
  const clash = await one('SELECT id FROM field_suppliers WHERE workspace_id=? AND project_id=? AND name=?', [...s2(scope), f.name]);
  if (clash && Number(clash.id) !== id) fail(409, `A supplier named ${f.name} already exists`);
  if (id) {
    await q('UPDATE field_suppliers SET name=?, account_number=?, order_email=?, phone=?, notes=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [f.name, f.account_number, f.order_email, f.phone, f.notes, id, ...s2(scope)]);
    return { id, ...f };
  }
  const r = await q('INSERT INTO field_suppliers (workspace_id, project_id, name, account_number, order_email, phone, notes, created_by) VALUES (?,?,?,?,?,?,?,?)', [...s2(scope), f.name, f.account_number, f.order_email, f.phone, f.notes, scope.userId ?? null]);
  return { id: Number(r.insertId), ...f };
}
export async function archiveSupplier(scope, { supplier_id, restore = false } = {}) {
  const row = await supplierRow(scope, supplier_id);
  await q('UPDATE field_suppliers SET archived=? WHERE id=? AND workspace_id=? AND project_id=?', [restore ? 0 : 1, row.id, ...s2(scope)]);
  return { id: Number(row.id), archived: !restore };
}
export async function addBranch(scope, input = {}) {
  const sup = await supplierRow(scope, input.supplier_id);
  const f = branchFields(input);
  const n = await one('SELECT COUNT(*) AS n FROM field_supplier_branches WHERE supplier_id=? AND workspace_id=? AND project_id=?', [sup.id, ...s2(scope)]);
  if (Number(n.n) >= 50) fail(400, 'At most 50 branches per supplier');
  const r = await q('INSERT INTO field_supplier_branches (workspace_id, project_id, supplier_id, name, address, phone) VALUES (?,?,?,?,?,?)', [...s2(scope), sup.id, f.name, f.address, f.phone]);
  return { id: Number(r.insertId), supplier_id: Number(sup.id), ...f };
}
export async function removeBranch(scope, { branch_id } = {}) {
  const r = await q('DELETE FROM field_supplier_branches WHERE id=? AND workspace_id=? AND project_id=?', [idOf(branch_id, 'Branch'), ...s2(scope)]);
  if (!r.affectedRows) fail(404, 'Branch not found');
  return { removed: true };
}
// Every branch of the live suppliers, for the pickup picker on a material order.
export async function branchChoices(scope) {
  return (await listSuppliers(scope)).flatMap(sup => sup.branches.map(br => branchChoice(sup, br)));
}
// The address of one branch in this project, or a 404.
export async function branchAddress(scope, branchId) {
  const row = await one('SELECT b.address FROM field_supplier_branches b JOIN field_suppliers s ON s.id=b.supplier_id WHERE b.id=? AND b.workspace_id=? AND b.project_id=? AND s.archived=0', [idOf(branchId, 'Branch'), ...s2(scope)]);
  if (!row) fail(404, 'Branch not found');
  return row.address;
}

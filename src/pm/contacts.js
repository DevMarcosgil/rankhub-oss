import { q } from '../db.js';
import { str,fail,emailOf,idOf,activity } from '../crm/store.js';
import { contactOwnSql,crmOwnerOnly } from '../field/job-access.js';

const active='c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL';
export async function contactsOf(scope,{find='',picker=false}={}) {
  const byId=/^#[1-9][0-9]{0,15}$/.test(find);
  const filter=byId?' AND c.id=?':find?' AND LOCATE(?,c.name)>0':'';
  const params=find?[byId?find.slice(1):find]:[];
  const own=await contactOwnSql(scope,'c');
  return q(`SELECT c.id,c.name FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=?
    AND ${active}${own.sql}${filter} ORDER BY c.name,c.id LIMIT ?`,[scope.workspaceId,scope.projectId,...own.args,...params,picker?51:500]);
}

export async function rentalContact(db,scope,id) {
  const own=await contactOwnSql(scope,'c',db);
  const c=await db.get(`SELECT c.id,c.name,c.email FROM crm_contacts c WHERE c.id=? AND c.workspace_id=?
    AND c.project_id=? AND ${active}${own.sql}`,[idOf(id,'Contact'),scope.workspaceId,scope.projectId,...own.args]);
  if(!c) fail(404,'Contact not found');
  return c;
}

// Caller has already checked the property or unit and holds its transaction.
// Operational contacts must not start new-lead campaigns, company enrichment or sales alerts.
export async function newRentalContact(db,scope,input) {
  const name=str(input.new_contact_name,{max:160,label:'Name'});
  const email=emailOf(input.new_contact_email);
  if(!name && !email) return null;
  if(!name) fail(400,'Enter the new contact’s name.');
  if([input.contact_id,input.company_id,input.tenant_contact_id].some(v=>v!=null && String(v).trim()))
    fail(400,'Choose one existing contact or enter a new person. Clear the other choice to continue.');
  const owner=await crmOwnerOnly(scope,db);
  let result;
  try {
    result=await db.run(`INSERT INTO crm_contacts (workspace_id,project_id,name,email,owner_id,source)
      VALUES (?,?,?,?,?,'property_management')`,[scope.workspaceId,scope.projectId,name,email,owner]);
  } catch(e) {
    if(e.code==='ER_DUP_ENTRY') fail(409,'That email is already on file. Choose the existing contact or ask a manager for access.');
    throw e;
  }
  const id=Number(result.insertId);
  await activity(db,scope,'contact.created',id,name);
  return {id,name,email};
}

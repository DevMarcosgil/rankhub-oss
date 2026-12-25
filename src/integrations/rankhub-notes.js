// RankHub has its own encrypted notebook. It never forwards notes to a
// provider, retries an ambiguous remote write or depends on a provider token.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { seal, unseal } from '../vault.js';
import { txRetry } from '../crm/store.js';
import { maskMoneyText } from '../field/team.js';
import { requireJobAccess } from '../field/job-access.js';
import { NotesError } from './polymath.js';

const notebook = 'workspace_id=? AND project_id=? AND job_id=? AND personal_id=?';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOTE_ID = /^[0-9]{14}-[0-9a-f]{24}$/;
const HISTORY = 20;
const defaults = {title:'',body:'',tags:[],pinned:false,archived:false};
const reject = (status,message) => { throw new NotesError(status,message); };
const conflict = () => reject(409,'This note has changed. Review the saved version or keep your draft as a copy.');
const aad = (scope,id,revision) => ['rankhub-notes',...scope,id,revision].join('/');
const decode = (scope,row) => unseal(row.ciphertext,aad(scope,row.note_id,row.revision));
const encode = (scope,note,fingerprint) => JSON.stringify(seal({note,fingerprint},aad(scope,note.id,note.revision)));
const normalize = value => value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();

function validate(method,input) {
  const create = method==='POST';
  const fields = create ? ['request_id'] : ['revision','restore'];
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(key=>!Object.hasOwn(defaults,key) && !fields.includes(key)))
    reject(400,'Unrecognized note field.');
  for (const key of fields) {
    if (key==='restore' && !Object.hasOwn(input,key)) continue;
    if (typeof input[key]!=='string' || !UUID.test(input[key])) reject(400,'A valid request or revision ID is required.');
  }
  if (input.restore && Object.keys(input).length!==2) reject(400,'Restore a version separately from edits.');
  for (const [key,max] of [['title',512],['body',250000]]) {
    if (Object.hasOwn(input,key) && (typeof input[key]!=='string' || input[key].length>max || input[key].includes('\0')))
      reject(400,'Check the note '+key+' and its length.');
  }
  if (Object.hasOwn(input,'tags') && (!Array.isArray(input.tags) || input.tags.length>64 ||
    input.tags.some(t=>typeof t!=='string' || !t.trim() || t.length>96 || /[\r\n,\x00]/.test(t))))
    reject(400,'Use up to 64 nonempty labels of 96 characters each.');
  for (const key of ['pinned','archived']) {
    if (Object.hasOwn(input,key) && typeof input[key]!=='boolean') reject(400,'Choose a valid note option.');
  }
  const values = {};
  for (const key of Object.keys(defaults)) if (Object.hasOwn(input,key)) values[key]=input[key];
  if (values.tags) values.tags = [...new Set(values.tags.map(t=>t.trim()))];
  return values;
}

function checkContent(note) {
  if (!note.body.trim() && !note.title.trim()) reject(400,'Enter a title or note before saving.');
}

// Revisions are opaque random identifiers, independent of any concealed amount.
function present(note,restricted) {
  if (!restricted) return note;
  const title=maskMoneyText(note.title), body=maskMoneyText(note.body), tags=note.tags.map(maskMoneyText);
  const locked = [];
  if (title!==note.title) locked.push('title');
  if (body!==note.body) locked.push('body');
  if (tags.some((v,i)=>v!==note.tags[i])) locked.push('tags');
  return {...note,title,body,tags,locked_fields:locked};
}

function pageNumber(value,fallback,min,max) {
  if (value===undefined) return fallback;
  if (typeof value!=='string' || !/^\d+$/.test(value) || Number(value)<min || Number(value)>max)
    reject(400,'Check the page size and offset.');
  return Number(value);
}

async function list(db,scope,query,restricted) {
  const limit = pageNumber(query.limit,40,1,100);
  const offset = pageNumber(query.offset,0,0,10000000);
  if (query.q!==undefined && (typeof query.q!=='string' || query.q.length>256)) reject(400,'Keep searches under 256 characters.');
  if (query.archived!==undefined && !['true','false'].includes(query.archived)) reject(400,'Choose Notes or Archive.');
  const terms = normalize(query.q||'').trim().split(/\s+/).filter(Boolean);
  const args = [...scope,query.archived==='true'?1:0];
  const page = (count,start) => db.all(`SELECT note_id,revision,ciphertext FROM rankhub_native_notes
    WHERE ${notebook} AND archived=? ORDER BY pinned DESC,updated_at DESC,note_id DESC LIMIT ? OFFSET ?`,[...args,count,start]);
  const read = row => present(decode(scope,row).note,restricted);
  if (!terms.length) {
    const { total } = await db.get(`SELECT COUNT(*) AS total FROM rankhub_native_notes WHERE ${notebook} AND archived=?`,args);
    return {notes:(await page(limit,offset)).map(read),total:Number(total)};
  }
  // No plaintext search index. Only search visible fields so hidden amounts
  // cannot affect matches or totals for users without money access.
  let total=0;
  const notes=[];
  for (let start=0;;start+=32) {
    const rows=await page(32,start);
    for (const row of rows) {
      const note=read(row);
      const text=normalize([note.title,note.body,...note.tags].join('\n'));
      if (!terms.every(term=>text.includes(term))) continue;
      if (total>=offset && notes.length<limit) notes.push(note);
      total++;
    }
    if (rows.length<32) break;
  }
  return {notes,total};
}

async function create(db,scope,userId,input,restricted) {
  const content = {...defaults,...validate('POST',input)};
  checkContent(content);
  const fingerprint = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const now = new Date().toISOString();
  const id = now.replace(/\D/g,'').slice(0,14)+'-'+randomBytes(12).toString('hex');
  const note = {...content,id,created:now,updated:now,revision:randomUUID(),status:'inbox',links:[],attachments:[]};
  try {
    await db.run(`INSERT INTO rankhub_native_notes
      (workspace_id,project_id,job_id,personal_id,note_id,creator_id,request_id,revision,version,archived,pinned,ciphertext)
      VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`,
      [...scope,id,userId,input.request_id,note.revision,Number(note.archived),Number(note.pinned),encode(scope,note,fingerprint)]);
    return {status:201,data:present(note,restricted)};
  } catch (error) {
    if (error.code!=='ER_DUP_ENTRY') throw error;
    const row=await db.get(`SELECT note_id,revision,ciphertext FROM rankhub_native_notes
      WHERE ${notebook} AND creator_id=? AND request_id=? FOR UPDATE`,[...scope,userId,input.request_id]);
    if (!row) conflict();
    const prior=decode(scope,row);
    if (prior.fingerprint!==fingerprint) conflict();
    return {status:200,data:present(prior.note,restricted)};
  }
}

async function revise(db,scope,row,current,input,restricted) {
  const changes = validate('PATCH',input);
  const visible = present(current.note,restricted);
  if (input.revision!==current.note.revision) conflict();
  if (restricted && (input.restore || visible.locked_fields.some(key=>Object.hasOwn(changes,key))))
    reject(403,'Your role cannot restore job notes or edit fields with hidden amounts.');
  const ref=[...scope,row.note_id];
  let value={...current.note,...changes};
  if (input.restore) {
    const prior=await db.get(`SELECT note_id,revision,ciphertext FROM rankhub_note_history
      WHERE ${notebook} AND note_id=? AND revision=?`,[...ref,input.restore]);
    if (!prior) reject(404,'That version is no longer available.');
    value=decode(scope,prior).note;
  }
  checkContent(value);
  const note={...value,revision:randomUUID(),updated:new Date().toISOString()};
  await db.run(`INSERT INTO rankhub_note_history
    (workspace_id,project_id,job_id,personal_id,note_id,version,revision,ciphertext)
    VALUES (?,?,?,?,?,?,?,?)`,[...ref,row.version,row.revision,row.ciphertext]);
  await db.run(`UPDATE rankhub_native_notes SET ciphertext=?,revision=?,version=version+1,
    archived=?,pinned=?,updated_at=CURRENT_TIMESTAMP(3) WHERE ${notebook} AND note_id=? AND revision=?`,
    [encode(scope,note,current.fingerprint),note.revision,Number(note.archived),Number(note.pinned),...ref,row.revision]);
  if (row.version>HISTORY) await db.run(`DELETE FROM rankhub_note_history
    WHERE ${notebook} AND note_id=? AND version<=?`,[...ref,row.version-HISTORY]);
  return present(note,restricted);
}

// F1/B2: read-side surfacing for the job notebook. The Notes page writes to the native
// notebook; the Classic job page, the ROS job hub and the CRM contact feed read the SAME
// notebook through this helper, so a note saved on a job shows on the job's record instead
// of living only inside the Notes app. Job notebooks are workspace-shared (scope personal_id
// is 0 for a job), matching the access the Notes route itself enforces.
export async function jobNotebookNotes({ workspaceId, userId, projectId, jobId, restricted = false, limit = 10 }) {
  const { data } = await nativeNotes({ workspaceId, userId, projectId, jobId, restricted, method: 'GET',
    query: { limit: String(Math.max(1, Math.min(40, Number(limit) || 10))) } });
  return { notes: data?.notes || [], total: Number(data?.total || 0) };
}

export function nativeNotes({workspaceId,userId,projectId=0,jobId=0,restricted=false,id,method,input,query={}}) {
  const scope = [workspaceId,projectId,jobId,jobId ? 0 : userId];
  if (id!==undefined && !NOTE_ID.test(id)) reject(404,'Note not found.');
  return txRetry(async db=>{
    // Serialize with trash, merge and purge. A write that passed the route
    // check before deletion must never recreate an orphaned job notebook.
    if (jobId && (method==='POST' || method==='PATCH')) {
      const job = await db.get(`SELECT id, archived_at FROM field_jobs
        WHERE workspace_id=? AND project_id=? AND id=? AND deleted_at IS NULL AND merged_into_id IS NULL
        FOR UPDATE`, [workspaceId,projectId,jobId]);
      if (!job) reject(404,'Job not found.');
      await requireJobAccess({ workspaceId,projectId,userId },jobId,'Job not found.',db);
      if (job.archived_at) reject(403,'This job is archived. Restore the job before editing its notes.');
    }
    if (method==='POST') return create(db,scope,userId,input,restricted);
    if (!id) return {status:200,data:await list(db,scope,query,restricted)};
    const row=await db.get(`SELECT note_id,revision,version,ciphertext FROM rankhub_native_notes
      WHERE ${notebook} AND note_id=? ${method==='PATCH'?'FOR UPDATE':''}`, [...scope,id]);
    if (!row) reject(404,'Note not found.');
    const current=decode(scope,row);
    if (method==='PATCH') return {status:200,data:await revise(db,scope,row,current,input,restricted)};
    const data=present(current.note,restricted);
    if (query.history==='1') {
      const rows=await db.all(`SELECT note_id,revision,ciphertext FROM rankhub_note_history
        WHERE ${notebook} AND note_id=? ORDER BY version DESC LIMIT 20`, [...scope,id]);
      data.versions=rows.map(previous=>{
        const view=present(decode(scope,previous).note,restricted);
        return {...view,body:view.body.slice(0,512),truncated:view.body.length>512};
      });
      data.can_restore=!restricted;
    }
    return {status:200,data};
  });
}

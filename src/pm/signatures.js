// Initial leases use the existing Field signature store. A signing request is bound to
// a specific tenant or cosigner, lease revision, attached document and file fingerprint.
import {checkCode,hasAccess,issueCode} from './signature-codes.js';
import {createHash} from 'node:crypto';
import {one,q} from '../db.js';
import {config} from '../config.js';
import {appsFor} from '../entitlements.js';
import {activity,fail,txRetry,str} from '../crm/store.js';
import {businessTime} from '../field/store.js';
import {permissionsFor} from '../field/team.js';
import {readLocal,sha256,storageKeyFor} from '../field/files.js';
import {parseSignaturePng,signDocument} from '../field/signatures.js';
import {hashToken,newUrlToken} from '../util/token-hash.js';
import {toCsv} from '../util/csv.js';
import {validId} from './operations-access.js';
import {propertyFilterSql} from './access.js';

const consent='I agree that this drawn signature and typed name are my electronic signature on this document.';
const key=s=>[s.workspaceId,s.projectId];
const id=value=>{if(!validId(value)) fail(400,'Choose a valid record.');return Number(value);};
const gone=()=>fail(404,'This signing link is unavailable.');
const closed=()=>fail(410,'This invitation is closed, expired or out of date. Ask the office for a new link.');
const changed=()=>fail(409,'The lease, document or party changed. Check the current details before issuing a link.');
const live=l=>l&&l.status==='draft'&&!l.activated_at&&!l.renewal_of_id;
const hasDocument=l=>!!l.pdf_id&&l.status_pdf==='ready'&&l.document_id===l.pdf_id&&l.mime==='application/pdf'&&l.access==='customer'
  &&(!l.doc_type||l.doc_type==='lease')&&!l.reused&&!l.management;
const stamp=(l,parties)=>createHash('sha256').update(JSON.stringify([l.id,l.revision,l.document_id,l.sha256,parties.map(p=>[p.id,p.name,p.role])])).digest('hex');
const matches=(r,l,party)=>l&&hasDocument(l)&&r.lease_revision===l.revision&&r.document_id===l.document_id&&r.document_sha256===l.sha256&&
  r.property_id===l.property_id&&party&&r.party_id===party.id&&r.party_role===party.role&&r.contact_id===party.contact_id&&r.signer_name===party.name;
const staffGrants=grants=>['properties.view','leases.view','leases.edit','documents.view','documents.edit'].every(k=>grants.has(k))
  &&!grants.has('crm.assigned_only')&&!grants.has('jobs.assigned_only');
export const signatureAccess=({rights,grants})=>rights.editLeases&&rights.documents&&staffGrants(grants);

function receipt(rows){
  const columns=['invitation','lease','revision','party','signer','role','document','sha256','signature','invited_utc','code_verified_utc','downloaded_utc','signed_utc','consent'];
  return toCsv(columns.map(key=>({key})),rows.map(r=>({
    invitation:r.id,lease:r.lease_id,revision:r.lease_revision,party:r.party_id,signer:r.signer_name,role:r.party_role,
    document:r.document_name,sha256:r.document_sha256,signature:r.signature_id,invited_utc:r.created_at.toISOString(),
    code_verified_utc:r.code_verified_at?.toISOString()||'',downloaded_utc:r.downloaded_at.toISOString(),signed_utc:r.closed_at.toISOString(),consent:r.consent_text
  })));
}

const detailSql=`SELECT l.id,l.status,l.revision,l.property_id,l.document_id,l.renewal_of_id,l.activated_at,p.name AS property,u.label,
  d.id AS pdf_id,d.name AS filename,d.access,d.mime,d.sha256,d.storage_key,d.status AS status_pdf,d.doc_type,
  EXISTS (SELECT 1 FROM pm_leases other WHERE other.workspace_id=l.workspace_id AND other.project_id=l.project_id
    AND other.document_id=d.id AND other.id<>l.id) AS reused,
  EXISTS (SELECT 1 FROM pm_properties m WHERE m.workspace_id=l.workspace_id AND m.project_id=l.project_id
    AND m.mgmt_document_id=d.id) AS management
  FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
  JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
  LEFT JOIN (field_documents d JOIN field_jobs j ON j.workspace_id=d.workspace_id AND j.project_id=d.project_id AND j.id=d.job_id AND j.deleted_at IS NULL)
    ON d.id=l.document_id AND d.workspace_id=l.workspace_id AND d.project_id=l.project_id AND j.unit_id=l.unit_id AND d.archived_at IS NULL
  WHERE l.workspace_id=? AND l.project_id=? AND p.archived_at IS NULL AND l.id=?`;

async function details(db,scope,vis,lease,lock=''){
  const l=await db.get(detailSql+vis.sql+lock,[...key(scope),lease,...vis.args]);
  if(!l) return {};
  const parties=await db.all(`SELECT a.id,a.contact_id,a.role,c.name FROM pm_lease_parties a JOIN crm_contacts c
    ON c.id=a.contact_id AND c.workspace_id=a.workspace_id AND c.project_id=a.project_id AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
    WHERE a.workspace_id=? AND a.project_id=? AND a.lease_id=? AND a.role IN ('tenant','cosigner') ORDER BY a.id`+lock,
    [...key(scope),lease]);
  return {l,parties};
}

async function verifiedBytes(scope,l){
  if(!hasDocument(l)||l.storage_key!==storageKeyFor(scope,l.sha256)) return null;
  const bytes=await readLocal(l.storage_key);
  if(!bytes||bytes.toString('ascii',0,5)!=='%PDF-'||sha256(bytes)!==l.sha256) return null;
  return bytes;
}
const states=(db,scope,lease)=>db.all(`SELECT *,expires_at<=NOW(3) AS expired FROM pm_lease_invitations
  WHERE workspace_id=? AND project_id=? AND lease_id=? ORDER BY id DESC`,[...key(scope),lease]);

export async function staffSignatures({scope,input,post,base}){
  const vis=await propertyFilterSql(scope,'p.id');
  if(!post&&!input.lease){
    const rows=await q(`SELECT l.id,p.name AS property,u.label,l.status,l.document_id FROM pm_leases l
      JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
      JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      WHERE l.workspace_id=? AND l.project_id=? AND p.archived_at IS NULL AND l.renewal_of_id=0 AND
      (l.status='draft' OR EXISTS (SELECT 1 FROM pm_lease_invitations i WHERE i.workspace_id=l.workspace_id AND i.project_id=l.project_id
        AND i.lease_id=l.id))`+vis.sql+" ORDER BY l.status='draft' DESC,p.name,u.label,l.id DESC",[...key(scope),...vis.args]);
    return {current:null,rows};
  }
  const lease=id(input.lease);
  return txRetry(async db=>{
    const {l,parties}=await details(db,scope,vis,lease,post?' FOR UPDATE':'');
    if(!l||l.renewal_of_id) fail(404,'Initial lease not found.');
    const ids=[...key(scope),lease];
    let history=await states(db,scope,lease);
    if(!post&&input.receipt==='1'){
      const signed=history.filter(r=>r.status==='signed');
      if(!signed.length) fail(404,'No signed receipts are available.');
      return {filename:'lease-'+lease+'-receipts.csv',csv:receipt(signed)};
    }
    let invite=null;
    if(post&&input.action==='revoke'){
      const invitation=id(input.invitation);
      const result=await db.run(`UPDATE pm_lease_invitations SET status='revoked',revoked_by=?,closed_at=NOW(3)
        WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=? AND status='pending'`,[scope.userId,...ids,invitation]);
      if(!result.affectedRows) fail(409,'This signing link is no longer open.');
      await activity(db,scope,'pm.lease.revoke',lease,'Invitation '+invitation+' revoked');
      return {redirect:base+'&lease='+lease+'&saved=revoked'};
    }
    const version=stamp(l,parties);
    if(post){
      if(input.action!=='invite'||input.reviewed!=='1') fail(400,'Check the prepared PDF and signer before creating a link.');
      if(!live(l)||!hasDocument(l)||input.stamp!==version) changed();
      if(!await verifiedBytes(scope,l)) fail(409,'Restore the attached PDF locally and verify it before requesting signatures.');
      const signer=parties.find(p=>p.id===id(input.party));
      if(!signer) fail(404,'Lease party not found.');
      const name=str(signer.name,{min:2,max:120,label:'Signer name'});
      if(name!==signer.name) changed();
      const days=id(input.days);
      if(days>14) fail(400,'Links may be valid for up to 14 days.');
      if(history.some(r=>r.status==='signed'&&matches(r,l,signer))) fail(409,'This party already signed the current lease document.');
      await db.run(`UPDATE pm_lease_invitations SET status='revoked',revoked_by=?,closed_at=NOW(3)
        WHERE workspace_id=? AND project_id=? AND lease_id=? AND party_id=? AND status='pending'`,
        [scope.userId,...ids,signer.id]);
      const token=newUrlToken();
      const {code,digest}=issueCode(token);
      const result=await db.run(`INSERT INTO pm_lease_invitations (workspace_id,project_id,lease_id,property_id,lease_revision,party_id,contact_id,
        party_role,signer_name,document_id,document_name,document_sha256,token_hash,code_hash,created_by,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,DATE_ADD(NOW(3),INTERVAL ? DAY))`,
        [...ids,l.property_id,l.revision,signer.id,signer.contact_id,signer.role,name,l.pdf_id,l.filename,l.sha256,hashToken(token),digest,scope.userId,days]);
      await activity(db,scope,'pm.lease.invite',lease,'Invitation '+result.insertId+' issued for party '+signer.id);
      invite={name,code,url:config.appUrl+'/share/lease-sign/'+token};
      history=await states(db,scope,lease);
    }
    const rows=history.map(r=>({...r,state:r.status!=='pending'?r.status:r.expired?'expired':
      !live(l)||!matches(r,l,parties.find(p=>p.id===r.party_id))?'outdated':'pending'}));
    const signers=parties.map(p=>({...p,signed:rows.some(r=>r.status==='signed'&&matches(r,l,p)),pending:rows.some(r=>r.party_id===p.id&&r.state==='pending')}));
    return {current:l,rows,signers,invite,version,businessTime,canInvite:live(l)&&hasDocument(l),draft:live(l),
      signed:rows.filter(r=>r.state==='signed').length,revoked:input.saved==='revoked'};
  });
}

export async function visitSignature(token,action,input={},req={}){
  if(!/^[a-zA-Z0-9_-]{43}$/.test(token)) gone();
  const hash=hashToken(token);
  const found=await one(`SELECT i.id,i.workspace_id,i.project_id,i.lease_id,i.created_by
    FROM pm_lease_invitations i JOIN pm_leases l ON l.workspace_id=i.workspace_id AND l.project_id=i.project_id
      AND l.id=i.lease_id AND l.property_id=i.property_id
    JOIN users u ON u.id=i.created_by AND u.workspace_id=i.workspace_id AND u.deactivated_at IS NULL
    WHERE i.token_hash=?`,[hash]);
  if(!found) gone();
  const scope={workspaceId:found.workspace_id,projectId:found.project_id,userId:found.created_by};
  if(!(await appsFor(scope.workspaceId)).has('pm')) gone();
  const vis=await propertyFilterSql(scope,'p.id');
  return txRetry(async db=>{
    if(!staffGrants(await permissionsFor(scope,db))) gone();
    const {l,parties}=await details(db,scope,vis,found.lease_id,' FOR UPDATE');
    if(!l) gone();
    const ids=[...key(scope),l.id,found.id];
    const r=await db.get(`SELECT *,expires_at<=NOW(3) AS expired FROM pm_lease_invitations
      WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=? AND token_hash=? FOR UPDATE`,[...ids,hash]);
    if(!r||r.expired) closed();
    const party=parties.find(p=>p.id===r.party_id);
    if(!matches(r,l,party)) closed();
    const signed=r.status==='signed';
    if(!r.code_hash||(!signed&&(!live(l)||r.status!=='pending'||action==='receipt'))) closed();
    if(signed&&!['review','receipt','unlock'].includes(action)) closed();
    if(action==='unlock'){
      if(!checkCode(token,input.code,r.code_hash)) fail(403,'Check the 12-digit code with the office and try again.');
      await db.run(`UPDATE pm_lease_invitations SET code_verified_at=COALESCE(code_verified_at,NOW(3))
        WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=?`,ids);
      return {unlocked:true,receiptOnly:signed};
    }
    if(!hasAccess(req,hash)){
      if(action==='review') return {locked:true};
      fail(403,'Enter the separate access code before continuing.');
    }
    if(signed) return action==='receipt'?{csv:receipt([r])}:{receiptOnly:true};
    const guest={...scope,userId:null};
    if(action==='review') return {name:r.signer_name,role:r.party_role,filename:r.document_name,expires:businessTime(r.expires_at),hash:r.document_sha256};
    if(action==='decline'){
      await db.run(`UPDATE pm_lease_invitations SET status='declined',closed_at=NOW(3)
        WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=?`,ids);
      await activity(db,guest,'pm.lease.decline',l.id,'Invitation '+r.id+' declined');
      return {declined:true};
    }
    const bytes=await verifiedBytes(scope,l);
    if(!bytes) closed();
    if(action==='file'){
      await db.run(`UPDATE pm_lease_invitations SET downloaded_at=COALESCE(downloaded_at,NOW(3))
        WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=?`,ids);
      return {bytes};
    }
    if(!r.downloaded_at) fail(409,'Download and review the lease before signing.');
    const name=str(input.typed_name,{min:2,max:120,label:'Full name'});
    if(input.agree!=='1'||name.normalize('NFC').toLowerCase()!==party.name.normalize('NFC').toLowerCase())
      fail(400,'Enter the requested signer’s full name and check the agreement.');
    const signature=await signDocument(guest,{kind:'document',document_id:r.document_id,hash:r.document_sha256,
      signer:{name,ip:req.ip,user_agent:req.headers?.['user-agent']},png:parseSignaturePng(input.png),strokes:input.strokes},db);
    await db.run(`UPDATE pm_lease_invitations SET status='signed',signature_id=?,consent_text=?,closed_at=?
      WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=?`,[signature.id,consent,signature.signed_at,...ids]);
    await activity(db,guest,'pm.lease.signed',l.id,'Lease revision '+l.revision+' · invitation '+r.id+' · signature '+signature.id);
    return {signed:true,name,hash:r.document_sha256,when:businessTime(signature.signed_at)};
  });
}

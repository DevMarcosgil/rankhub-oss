import {proofImage} from './applications-image.js';
import {one} from '../db.js';
import {fail,str} from '../crm/store.js';
import {businessDay,retryTx} from '../field/store.js';
import {permissionsFor} from '../field/team.js';
import {appsFor} from '../entitlements.js';
import {rosContext} from '../ui/roles.js';
import {hashToken} from '../util/token-hash.js';
import {seal} from '../vault.js';
import {canSeeProperty} from './access.js';
import {rentalUnitSql} from './beds-access.js';
import {pmRights} from './operations-access.js';
import {W,identity,requiredDate,binding,record,cardAccess} from './applications.js';

export const consentVersion='application-1';
export const consentText='I confirm these details are accurate and authorize the leasing team to review this application and any supporting material I provide, and to contact me about this rental.';
const gone=()=>fail(404,'This invitation is unavailable. It may have expired or already been used. Ask the leasing team for help.');

// The hash identifies the scope. No caller-supplied tenant IDs or ambient login can authorize intake.
export async function invitation(token){
  if(!/^[a-f0-9]{32}$/.test(token)) return gone();
  const hash=hashToken(token);
  const row=await one(`SELECT c.workspace_id,c.project_id,c.application_id,c.id,c.issued_by,
      a.property_id,p.name AS property_name,u.label,b.name AS business,usr.role
    FROM pm_applicants c
    JOIN pm_applications a ON a.id=c.application_id AND a.workspace_id=c.workspace_id AND a.project_id=c.project_id
    JOIN pm_properties p ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id
    JOIN pm_units u ON u.id=a.unit_id AND u.property_id=p.id AND u.workspace_id=a.workspace_id AND u.project_id=a.project_id
    JOIN projects b ON b.id=a.project_id AND b.workspace_id=a.workspace_id
    JOIN users usr ON usr.workspace_id=c.workspace_id AND usr.id=c.issued_by
    WHERE c.token_hash=? AND c.expires_at>NOW(3) AND c.consented_at IS NULL AND a.stage='invited'
      AND p.archived_at IS NULL AND p.status<>'inactive' AND u.status IN ('vacant','notice','turn') AND ${rentalUnitSql} AND usr.deactivated_at IS NULL`,[hash]);
  if(!row) return gone();
  const issuer={workspaceId:row.workspace_id,projectId:row.project_id,userId:row.issued_by};
  const auth={user:{id:row.issued_by,role:row.role},workspace:{id:row.workspace_id},kind:'session'};
  const [apps,visible,grants,seat]=await Promise.all([appsFor(issuer.workspaceId),canSeeProperty(issuer,row.property_id),
    permissionsFor(issuer),rosContext(auth,{optionalAssignment:true})]);
  if(!apps.has('pm')||!visible||!cardAccess({rights:pmRights({auth},grants,seat),grants})) return gone();
  return {row,hash};
}

export async function submitApplication({row,hash},input){
  const {name,email}=identity(input);
  if(input.consent!=='1') fail(400,'Read the consent statement and check the box to submit.');
  const moveIn=requiredDate(input.move_in,'Requested move-in date');
  const today=businessDay().date;
  if(moveIn<today) fail(400,'Choose today or a future move-in date.');
  const phone=str(input.phone,{max:35,label:'Phone'});
  if(phone&&!/^[+()\d .-]{7,35}$/.test(phone)) fail(400,'Check the phone number or leave it blank.');
  const letter=str(input.letter,{max:8000,label:'Reference letter'});
  if(/\b\d{3}-\d{2}-\d{4}\b/.test(letter)) fail(400,'Remove identification numbers from your reference letter.');
  const image=proofImage(input.image);
  const s={workspaceId:row.workspace_id,projectId:row.project_id};
  const answers=JSON.stringify(seal({name,moveIn,phone,letter,image},binding(s,row.id)));
  return retryTx(async db=>{
    const key=[...W(s),row.application_id];
    const card=await db.get(`SELECT a.id FROM pm_applications a
      JOIN pm_properties p ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id
      JOIN pm_units u ON u.id=a.unit_id AND u.property_id=p.id AND u.workspace_id=a.workspace_id AND u.project_id=a.project_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND a.stage='invited' AND p.archived_at IS NULL
        AND p.status<>'inactive' AND u.status IN ('vacant','notice','turn') AND ${rentalUnitSql} FOR UPDATE`,key);
    if(!card) return gone();
    const person=await db.get(`SELECT id,email,position_no FROM pm_applicants
      WHERE workspace_id=? AND project_id=? AND application_id=? AND id=? AND token_hash=?
        AND expires_at>NOW(3) AND consented_at IS NULL FOR UPDATE`,[...key,row.id,hash]);
    if(!person) return gone();
    if(email!==person.email) fail(400,'Use the email address the leasing team invited.');
    await db.run(`UPDATE pm_applicants SET token_hash=NULL,expires_at=NULL,consented_at=NOW(3),consent_version=?,answers_sealed=?
      WHERE workspace_id=? AND project_id=? AND application_id=? AND id=?`,[consentVersion,answers,...key,row.id]);
    const pending=await db.get(`SELECT id FROM pm_applicants WHERE workspace_id=? AND project_id=?
      AND application_id=? AND consented_at IS NULL LIMIT 1 FOR UPDATE`,key);
    await db.run(`UPDATE pm_applications SET revision=revision+1,stage=?,next_step=?,follow_up_on=LEAST(COALESCE(follow_up_on,?),?),
      first_submitted_on=COALESCE(first_submitted_on,?) WHERE workspace_id=? AND project_id=? AND id=?`,
    [pending?'invited':'submitted',pending?'documents':'review',today,today,today,...key]);
    await record(db,s,card.id,'Applicant '+person.position_no+' submitted with consent');
  });
}

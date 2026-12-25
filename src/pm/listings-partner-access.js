import {one} from '../db.js';
import {fail,txRetry} from '../crm/store.js';
import {appsFor} from '../entitlements.js';
import {hashToken} from '../util/token-hash.js';
import {publisher} from './vacancy-sites.js';

const missing=()=>fail(404,'Partner feed unavailable.');

export async function withChannel(token,execute){
  if(!/^[a-f0-9]{32}$/.test(token)) missing();
  const hash=hashToken(token);
  // A public access token resolves its own tenant. Revalidate it under lock before returning any listing.
  const first=await one(`SELECT c.workspace_id,c.project_id,c.id FROM pm_listing_channels c
    JOIN projects p ON p.workspace_id=c.workspace_id AND p.id=c.project_id
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    WHERE c.token_hash=? AND c.active_slot=0 AND c.workspace_id=w.id AND c.project_id=p.id`,[hash]);
  if(!first||!(await appsFor(first.workspace_id)).has('pm')) missing();
  return withApprovedChannel([first.workspace_id,first.project_id],first.id,hash,execute);
}

// The private preview uses the owner's authenticated business scope. It must
// never resolve a supplied link to another tenant or generate a receipt.
export function withApprovedChannel(ids,id,hash,execute){
  return txRetry(async db=>{
    // Recheck the owner, link and live terms under lock. Only explicitly approved inventory can enter.
    const p=await db.get(`SELECT c.id,c.channel,c.approved_by,c.status,c.active_slot,c.revision,c.expires_at,c.include_area,c.include_inquiries,1 AS unexpired
      FROM pm_listing_channels c JOIN projects pr ON pr.id=c.project_id AND pr.workspace_id=c.workspace_id
      JOIN workspaces w ON w.id=c.workspace_id AND w.delete_requested_at IS NULL
      JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=c.approved_by AND m.role='owner'
      JOIN users u ON u.id=c.approved_by AND u.workspace_id=c.workspace_id AND u.role='owner' AND u.deactivated_at IS NULL
      WHERE c.workspace_id=? AND c.project_id=? AND c.id=? AND c.active_slot=0 AND (c.token_hash=? OR ? IS NULL)
        AND c.expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,[...ids,id,hash,hash]);
    if(!p||!await publisher(db,ids,p.approved_by,' FOR UPDATE')) missing();
    return execute(db,ids,p);
  });
}

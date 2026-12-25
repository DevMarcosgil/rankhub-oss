import {costProjection} from './listings-costs.js';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {q} from '../db.js';
import {config} from '../config.js';
import {hashToken} from '../util/token-hash.js';
import {available,linkJoin,publicData} from './listings-availability.js';

const secret=config.sessionSecret||randomBytes(32);
export const hashOffer=row=>createHash('sha256').update(JSON.stringify(publicData(row))).digest('hex');
// No channel or single-unit credential, even as a query parameter. Replacing the inventory rotates every link.
function inquiryToken(ids,partner,external,row){
  if(!partner.include_inquiries||!row.allow_inquiry) return null;
  return 'i'+createHmac('sha256',secret).update(JSON.stringify(['pm-inquiry-v1',...ids,partner.id,partner.revision,
    partner.include_area,external,row.id,row.property_id,row.unit_id,hashOffer(row)])).digest('hex');
}
export function inquiryHash(ids,partner,external,row){
  const token=inquiryToken(ids,partner,external,row);
  return token?hashToken(token):'';
}
export function partnerOffer(ids,partner,item,row){
  const data=publicData(row);
  if(!partner.include_area){delete data.city;delete data.state;}
  const token=inquiryToken(ids,partner,item.external_id,row);
  if(token&&hashToken(token)===item.inquiry_hash){
    const root=new URL(config.appUrl);
    if(root.protocol==='https:'||(!config.isProd()&&root.protocol==='http:'))
      data.inquiry_url=root.origin+'/share/rental-feed/'+token+'?view=listing';
  }
  return {id:item.external_id,...data};
}

export async function referralOffer(db,token,prior=null){
  // Lookup by the hashed public referral only. POST repeats all checks under the original tenant's locks.
  const args=[hashToken(token)];
  if(prior) args.push(prior.workspace_id,prior.project_id,prior.id,prior.item_id);
  const row=await db.get(`SELECT f.workspace_id,f.project_id,f.id,f.unit_id,f.property_id,f.approved_by,f.headline,f.description,
    f.approved_rent,${costProjection},f.expires_at,f.approved_city,f.approved_state,f.allow_inquiry,u.beds,i.id item_id,i.external_id,
    i.content_hash,c.id channel_id,c.revision,c.include_area,c.include_inquiries
    ${linkJoin} JOIN pm_listing_items i ON i.workspace_id=f.workspace_id AND i.project_id=f.project_id
      AND i.property_id=f.property_id AND i.unit_id=f.unit_id AND i.listing_id=f.id AND i.disabled=0
    JOIN pm_listing_channels c ON c.workspace_id=i.workspace_id AND c.project_id=i.project_id AND c.id=i.channel_id
      AND BINARY c.channel=BINARY f.channel AND c.include_inquiries=1 AND c.active_slot=0 AND c.status='live'
      AND c.expires_at>UTC_TIMESTAMP(3)
    JOIN workspace_members cm ON cm.workspace_id=c.workspace_id AND cm.user_id=c.approved_by AND cm.role='owner'
    JOIN users cu ON cu.id=cm.user_id AND cu.workspace_id=cm.workspace_id AND cu.role='owner' AND cu.deactivated_at IS NULL
    JOIN pm_listing_fetches h ON h.workspace_id=i.workspace_id AND h.project_id=i.project_id AND h.channel_id=c.id
      AND h.id=i.last_fetch_id AND h.revision=c.revision
    WHERE i.inquiry_hash=? AND f.allow_inquiry=1 AND ${available}`+
    (prior?' AND f.workspace_id=? AND f.project_id=? AND f.id=? AND i.id=? FOR UPDATE':''),args);
  if(!row||row.content_hash!==hashOffer(row)) return null;
  const expected=inquiryToken([row.workspace_id,row.project_id],{id:row.channel_id,revision:row.revision,
    include_area:row.include_area,include_inquiries:row.include_inquiries},row.external_id,row);
  if(!expected||!timingSafeEqual(Buffer.from(expected),Buffer.from(token))) return null;
  return row;
}

export async function recordReferral(db,row,card){
  await db.run(`INSERT INTO pm_listing_referrals (workspace_id,project_id,application_id,channel_id,revision,item_id,listing_id)
    VALUES (?,?,?,?,?,?,?)`,[row.workspace_id,row.project_id,card,row.channel_id,row.revision,row.item_id,row.id]);
}

export const partnerReferrals=ids=>q(`SELECT r.channel_id,r.application_id,r.revision,a.created_at
  FROM pm_listing_referrals r JOIN pm_applications a ON a.workspace_id=r.workspace_id AND a.project_id=r.project_id
    AND a.id=r.application_id AND a.redacted_at IS NULL
  WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.application_id DESC`,ids);

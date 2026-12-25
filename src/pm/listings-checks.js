import {q,one} from '../db.js';
import {activity,fail,str} from '../crm/store.js';
import {toCsv} from '../util/csv.js';
import {validId} from './operations-access.js';

const issues={price:'Price mismatch',details:'Incorrect details',missing:'Listing missing',duplicate:'Duplicate listing',rejected:'Rejected by partner'};
const results={accepted:'Accepted',published:'Published',corrected:'Corrected'};
const changed=()=>fail(409,'This fetch, listing or publication check changed. Refresh the page and check the latest version.');
const label=check=>check.outcome==='failed'?issues[check.discrepancy]:results[check.outcome];
const secretLike=value=>/[0-9a-f]{24,}|[a-z0-9]{32,}|(?:^|[./ #_-])(?:share|password|portal|auth|private|session|token|invite|login|reset|api|rental-feed)(?:$|[./ #_-])/i.test(value);

// A repeat import can advance the last served fetch before removal. A subsequent relisting has a newer fetch.
const removalRecorded=`EXISTS (SELECT 1 FROM pm_listing_removals r
  WHERE r.workspace_id=c.workspace_id AND r.project_id=c.project_id AND r.channel_id=c.channel_id
    AND r.item_id=c.item_id AND r.fetch_id>=c.fetch_id) AS removal_recorded`;
const unresolved=check=>check?.outcome==='failed'&&!check.removal_recorded;

function safeReference(value){
  return typeof value==='string'&&value.length>=3&&value.length<=100&&
    /^[\p{L}\p{N} #_-]+$/u.test(value)&&/[\p{L}\p{N}]/u.test(value)&&!secretLike(value)&&
    !/(?:^|\D)\d{3}[ -]\d{4}(?:$|\D)/.test(value)&&
    !/\p{Nd}{10}|[a-f0-9]{24,}/iu.test(value.replace(/[ #_-]/g,''));
}
export function evidenceReference(raw){
  const value=str(raw,{min:3,max:100,label:'Verification reference'});
  if(!safeReference(value)) fail(400,'Use a case or check reference without links, private codes or contact information.');
  return value;
}
export function displayReference(row){
  return safeReference(row.evidence)?row:{...row,evidence:'Reference hidden for privacy'};
}

// Only store a simple public-looking address as evidence. No DNS, outbound fetch, redirects or clickable links.
function publicAddress(raw,required){
  const value=str(raw,{max:400,label:'Public listing address'});
  if(!required&&!value) return '';
  const bad=()=>fail(400,'Enter a public HTTPS listing address without credentials, private links or tracking details.');
  if(!/^https:\/\/[a-z\d.-]+\/[a-z\d_~-][a-z\d_~./-]*$/i.test(value)||secretLike(value)) bad();
  let url;
  try{ url=new URL(value); }catch{ bad(); }
  const parts=url.hostname.split('.');
  if(parts.length<2||url.hostname.length>253||!parts.every(p=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p))||
    !/^[a-z]{2,24}$/.test(parts.at(-1))||/\.(local|lan|corp|internal|localhost|invalid|intranet|home|arpa|onion|test)$/.test(url.hostname)||
    url.pathname==='/'||url.pathname.includes('//')||url.pathname!==value.slice(value.indexOf('/',8))) bad();
  return url.href;
}

export async function checkPublication(db,s,input,partner,item,offer){
  const ids=[s.workspaceId,s.projectId,partner.id];
  if(!validId(input.fetchId)||!validId(input.listing)||Number(input.fetchId)!==item.last_fetch_id||
    Number(input.listing)!==item.listing_id||input.external!==item.external_id) changed();
  const fetched=await db.get(`SELECT id FROM pm_listing_fetches WHERE workspace_id=? AND project_id=? AND channel_id=?
    AND id=? AND revision=? AND inventory_count>0 FOR UPDATE`,[...ids,item.last_fetch_id,partner.revision]);
  if(!fetched) changed();
  const last=await db.get(`SELECT c.id,c.outcome,${removalRecorded} FROM pm_listing_checks c
    WHERE c.workspace_id=? AND c.project_id=? AND c.channel_id=? AND c.item_id=? ORDER BY c.id DESC LIMIT 1 FOR UPDATE`,[...ids,item.id]);
  if(input.previous!==String(last?.id||0)) changed();
  const result=input.result;
  if(typeof result!=='string'||(!Object.hasOwn(issues,result)&&!Object.hasOwn(results,result))) fail(400,'Choose the result of your publication check.');
  if(result==='corrected'&&!unresolved(last)) fail(409,'Only mark a correction for an open issue.');
  if(unresolved(last)&&(result==='published'||result==='accepted')) fail(409,'Verify a correction on the public listing before closing this issue.');
  const outcome=Object.hasOwn(issues,result)?'failed':result;
  const url=publicAddress(input.url,['published','corrected'].includes(outcome));
  const evidence=evidenceReference(input.evidence);
  const hours=outcome==='failed'?0:outcome==='accepted'?24:72;
  // The channel, unit and item are locked by the caller. A refresh increments the revision even if an ID survives.
  const resultRow=await db.run(`INSERT INTO pm_listing_checks (workspace_id,project_id,channel_id,item_id,listing_id,
    external_id,offer_hash,revision,fetch_id,previous_id,outcome,discrepancy,public_url,evidence,checked_by,review_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,LEAST(?, ?, DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? HOUR)))`,
  [...ids,item.id,item.listing_id,item.external_id,item.content_hash,partner.revision,fetched.id,last?.id||0,outcome,
    outcome==='failed'?result:'',url,evidence,s.userId,partner.expires_at,offer.expires_at,hours]);
  await activity(db,s,'pm.catalog.checked',resultRow.insertId,'Partner #'+partner.id+' · fetch #'+fetched.id+' · '+result);
}

export async function recentChecks(ids){
  const rows=await q(`SELECT c.*,c.review_at<=UTC_TIMESTAMP(3) due,${removalRecorded} FROM (
    SELECT c.*,ROW_NUMBER() OVER (PARTITION BY channel_id,item_id ORDER BY id DESC) rn
    FROM pm_listing_checks c WHERE workspace_id=? AND project_id=?
    ) c WHERE c.workspace_id=? AND c.project_id=? AND rn<=5 ORDER BY id DESC`,[...ids,...ids]);
  const indexed=new Map();
  for(const row of rows){
    if(!indexed.has(row.item_id)) indexed.set(row.item_id,[]);
    indexed.get(row.item_id).push({...displayReference(row),label:label(row)});
  }
  return indexed;
}

export function publicationState(partner,item,offer,history){
  const last=history[0];
  const fetched=item.current&&item.fetch_revision===partner.revision;
  // Identical repeat imports preserve an observation. A revision, item or terms change requires a new one.
  const current=fetched&&last?.revision===partner.revision&&last.listing_id===item.listing_id&&
    last.offer_hash===item.content_hash&&last.external_id===item.external_id?last:null;
  // A new version needs its own check. The partner's outstanding problem follows its stable item.
  const issue=unresolved(last)?last:null;
  const due=!!issue||!!(fetched&&(!current||current.due));
  const until=item.current?new Date(Math.min(offer.expires_at,partner.expires_at)):null;
  const expiring=until&&until.getTime()-Date.now()<48*3600000;
  const stale=fetched&&Date.now()-item.fetched_at.getTime()>24*3600000;
  const status=!item.current?'Unavailable':!fetched?'Awaiting fetch':issue?.label||current?.label||'Needs verification';
  return {fetched,history,last,current,issue,due,until,expiring,stale,status,offer:item.current?offer:null,issues};
}

export async function checkHistory(scope,partnerId){
  const args=[scope.workspaceId,scope.projectId,Number(partnerId)];
  if(!validId(partnerId)||!await one('SELECT id FROM pm_listing_channels WHERE workspace_id=? AND project_id=? AND id=?',args))
    fail(404,'Partner feed unavailable.');
  const rows=await q(`SELECT c.id,c.external_id,c.listing_id,c.revision,c.offer_hash,c.fetch_id,f.payload_format,
    f.content_hash fetch_hash,c.previous_id,c.outcome,c.discrepancy,c.public_url,c.evidence,c.checked_by,
    DATE_FORMAT(c.checked_at,'%Y-%m-%d %H:%i:%s.%f') checked_utc,DATE_FORMAT(c.review_at,'%Y-%m-%d %H:%i:%s.%f') review_utc
    FROM pm_listing_checks c JOIN pm_listing_fetches f ON f.workspace_id=c.workspace_id AND f.project_id=c.project_id
      AND f.channel_id=c.channel_id AND f.id=c.fetch_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.channel_id=? ORDER BY c.id DESC`,args);
  const keys=['id','external_id','listing_id','revision','offer_hash','fetch_id','payload_format','fetch_hash','previous_id',
    'outcome','discrepancy','public_url','evidence','checked_by','checked_utc','review_utc'];
  return {csv:toCsv(keys.map(key=>({key})),rows.map(displayReference)),filename:'publication-checks-'+partnerId+'.csv'};
}

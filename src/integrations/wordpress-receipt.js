// An owner can reconcile a delayed response with a GET. Never infer a
// successful delivery from a redirect, a query parameter or a matching ID
// alone. Hash format matches the original content_wp_drafts uniqueness key.
import { createHash } from 'node:crypto';
import { getObject } from './wordpress.js';
import { docToHtml } from '../tools/content-export.js';

export const draftSha = (title,html) => createHash('sha256').update(title+'\n'+html).digest('hex');
export function draftPayload(doc) {
  let meta=doc.meta;
  if (typeof meta==='string') {
    try { meta=JSON.parse(meta); } catch { meta=null; }
  }
  const title=String(meta?.seo_title || doc.title || '').trim().slice(0,300);
  const html=docToHtml(String(doc.body || ''));
  return {title,html,sha:draftSha(title,html)};
}

function validId(id) {
  return ['string','number'].includes(typeof id) && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
}
export function receiptView(row) {
  if (!row?.state) return null;
  const id=validId(row.external_id) ? Number(row.external_id) : null;
  const verified=row.state==='complete' && id;
  const pending=['pending','submitting'].includes(row.state);
  const canCheck=row.state==='uncertain' && !!row.site && !!row.body_sha;
  const label=verified ? 'WordPress draft #'+id+' was verified at delivery.'
    : row.state==='failed' ? 'WordPress refused the draft. Resolve the error before sending again.'
    : pending ? 'The WordPress request is in progress. Reload to check its status.'
    : 'Delivery was not confirmed. Check WordPress before any further action.';
  return {id,site:row.site,label,detail:row.detail,canCheck,canSend:row.state==='failed'};
}

export async function checkReceipt(row,connection,input,fetchImpl) {
  if (!receiptView(row)?.canCheck) return {error:'No matching unconfirmed request to check.'};
  if (connection.url!==row.site) return {error:'The connected WordPress site changed. Restore the original connection to check this draft.'};
  const id=row.external_id || input.post_id;
  if (!validId(id)) return {error:'Enter a valid WordPress post ID.'};
  let post;
  try {
    post=await getObject(connection,'posts',id,fetchImpl);
  } catch {
    return {error:'WordPress could not return this draft. Check the post ID and editing access. No new post was requested.'};
  }
  if (post.status!=='draft' || !validId(post.id) || String(post.id)!==String(id) ||
      typeof post.title?.raw!=='string' || typeof post.content?.raw!=='string' ||
      draftSha(post.title.raw,post.content.raw)!==row.body_sha) {
    return {error:'The stored title, body, draft status and ID did not all match. Check the original version in WordPress. No new post was requested.'};
  }
  return {id:String(id)};
}

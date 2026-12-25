import {hashToken} from '../util/token-hash.js';
import {allowReview} from './signature-codes.js';
import {localForms} from './local-forms.js';
import {mountWorkspace} from './workspace.js';
import {consumeRateLimit} from '../security.js';
import {staffSignatures,signatureAccess,visitSignature} from './signatures.js';

export function mountSignatures(app){
  mountWorkspace(app,{slug:'local-forms',title:'Local forms',access:signatureAccess,run:localForms});
  mountWorkspace(app,{slug:'signatures',title:'Lease signatures',access:signatureAccess,run:staffSignatures});
  const handle=action=>async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('X-Robots-Tag','noindex').header('Referrer-Policy','no-referrer')
      .header('X-Content-Type-Options','nosniff').header('X-Frame-Options','DENY');
    if(!await consumeRateLimit('pm-lease-sign:'+req.ip,{limit:150,seconds:900}))
      return reply.code(429).header('Retry-After','900').send({error:'Please wait before trying again.'});
    const {token}=req.params;
    const base='/share/lease-sign/'+encodeURIComponent(token);
    const page=data=>reply.view('pm/signatures-review.ejs',{base,embed:true,customerDoc:true,title:'Review a lease',
      error:null,signed:false,declined:false,locked:false,receiptOnly:false,...data},{layout:'layout-public.ejs'});
    try{
      const choice=action==='sign'&&['decline','unlock'].includes(req.body?.action)?req.body.action:action;
      if(choice==='unlock'&&!await consumeRateLimit('pm-sign-code:'+hashToken(token),{limit:8,seconds:900})){
        reply.code(429).header('Retry-After','900');
        return page({error:'Too many tries. Wait 15 minutes before trying the code again.',retry:true});
      }
      const result=await visitSignature(token,choice,req.body||{},req);
      if(result.unlocked){
        allowReview(reply,token,base);
        return reply.redirect(base+(result.receiptOnly?'/receipt':''),303);
      }
      if(result.bytes) return reply.type('application/pdf').header('Content-Disposition','attachment; filename="lease.pdf"')
        .header('Content-Security-Policy',"sandbox; default-src 'none'").send(result.bytes);
      if(result.csv) return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="lease-receipt.csv"').send(result.csv);
      return page(result);
    }catch(e){
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      return page({error:e.message,retry:[400,403,409,413].includes(e.statusCode)});
    }
  };
  app.get('/share/lease-sign/:token',handle('review'));
  app.get('/share/lease-sign/:token/file',handle('file'));
  app.get('/share/lease-sign/:token/receipt',handle('receipt'));
  app.post('/share/lease-sign/:token',{bodyLimit:1600000},handle('sign'));
}

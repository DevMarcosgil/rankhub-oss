import {config} from '../config.js';
import {fail} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {businessDay,money} from '../field/store.js';
import {vendorCapture} from './vendors-capture.js';
import {vendorBatch} from './vendors-batch.js';
import {mountWorkspace} from './workspace.js';
import {vendorAccess,vendorOffice,vendorOfficeChange,invitation,portalOrders,submitInvoice,vendorStatus} from './vendors.js';

export function mountVendors(app){
  mountWorkspace(app,{
    slug:'vendors',title:'Vendor invoices',access:vendorAccess,
    async run({scope,post,input,base}){
      if(input.capture==='1') return vendorCapture({scope,post,input,base});
      if(input.batches==='1') return vendorBatch({scope,post,input,base});
      if(post){
        const issued=await vendorOfficeChange(scope,input);
        if(issued) return {...await vendorOffice(scope,{}),issued:{...issued,url:config.appUrl+issued.path}};
        const target=['approve','post','return'].includes(input.action)?'&invoice='+Number(input.invoice):'';
        return {redirect:base+target+(input.action==='withdraw'?'#vendor-'+Number(input.portal):'')};
      }
      return vendorOffice(scope,input);
    },
  });
  const handle=async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer')
      .header('X-Robots-Tag','noindex, nofollow').header('X-Frame-Options','DENY')
      .header('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const post=req.method==='POST';
    const local={title:'Vendor portal',embed:true,customerDoc:true,portal:null,orders:[],problem:null,money,vendorStatus,today:businessDay().date};
    try{
      if(!await consumeRateLimit('pm-vendor:'+req.method+':'+req.ip,{limit:post?40:200,seconds:900})) fail(429,'Please try again in 15 minutes.');
      const link=await invitation(req.params.token);
      if(post){
        if(!await consumeRateLimit('pm-vendor-link:'+link.hash,{limit:12,seconds:60})) fail(429,'Please wait a minute.');
        await submitInvoice(link,req.body||{});
        return reply.redirect('/share/vendor/'+req.params.token,303);
      }
      local.orders=await portalOrders(link);
      local.portal=link.row;
    }catch(e){
      if(!e.crm) throw e;
      local.problem=e.message;
      reply.code(e.statusCode);
    }
    return reply.view('pm/vendors-public.ejs',local,{layout:'layout-public.ejs'});
  };
  app.get('/share/vendor/:token',handle);
  app.post('/share/vendor/:token',{bodyLimit:3000000,config:{rawMultipart:true}},handle);
}

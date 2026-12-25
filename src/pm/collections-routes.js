import {appsFor} from '../entitlements.js';
import {consumeRateLimit} from '../security.js';
import {businessTime,fmtDate} from '../field/store.js';
import {mountWorkspace} from './workspace.js';
import {readTenantLink,tenantPath} from './tenant-portal.js';
import {eventKinds,eventStates,staffCollections,residentCollections} from './collections.js';
import {addDays} from './leases.js';
import {dollars} from './rent-review-model.js';
import {fail} from '../crm/store.js';

export function mountCollections(app){
  mountWorkspace(app,{
    slug:'collections',title:'Rent reminders and proposals',
    access:({rights,financial,grants})=>rights.editLeases&&rights.saveStatement&&financial&&!grants.has('crm.assigned_only'),
    async run(ctx){
      return {eventKinds,eventStates,businessTime,fmtDate,addDays,...await staffCollections(ctx)};
    },
  });
  async function handle(req,reply){
    reply.header('Cache-Control','private, no-store').header('X-Robots-Tag','noindex, nofollow')
      .header('Referrer-Policy','no-referrer').header('X-Frame-Options','DENY');
    const post=req.method==='POST';
    const locals={embed:true,customerDoc:true,title:'Rent message preferences',problem:null,
      money:n=>'$'+dollars(n),portal:null,eventStates,model:null};
    try{
      if(!await consumeRateLimit('rent-portal:'+req.ip,{limit:120,seconds:900})){
        reply.header('Retry-After','900');
        fail(429,'Try again in 15 minutes.');
      }
      const link=await readTenantLink(req.params.token);
      if(!link||!await appsFor(link.workspace_id).then(set=>set.has('pm'))) fail(404,'This resident link is unavailable.');
      if(post&&!await consumeRateLimit('rent-response:'+link.id,{limit:12,seconds:60})){
        reply.header('Retry-After','60');
        fail(429,'Wait a minute before trying again.');
      }
      locals.portal=tenantPath(link.token);
      const result=await residentCollections(link,req.body||{},post);
      if(result.saved) return reply.redirect(locals.portal+'/collections',303);
      locals.model=result;
    }catch(e){
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      locals.problem=e.message;
    }
    return reply.view('pm/collections-portal.ejs',locals,{layout:'layout-public.ejs'});
  }
  app.get('/share/tenant/:token/collections',handle);
  app.post('/share/tenant/:token/collections',{bodyLimit:8192},handle);
}

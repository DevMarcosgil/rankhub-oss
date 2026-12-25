import {config} from '../config.js';
import {consumeRateLimit} from '../security.js';
import {fail} from '../crm/store.js';
import {businessDay,businessTime,fmtDate} from '../field/store.js';
import {mountWorkspace} from './workspace.js';
import {sources,steps,reasons,stages,cardId,cardAccess,guestQueue,guestCard,updateApplication} from './applications.js';
import {invitation,submitApplication,consentText} from './applications-intake.js';

export function mountApplications(app){
  mountWorkspace(app,{
    slug:'applications',title:'Rental applications',access:cardAccess,
    async run(ctx){
      const {scope,rights,input,req,post,base}=ctx;
      const shared={today:businessDay().date,sources,steps,reasons,stages,fmtDate,businessTime,card:null,issued:null};
      if(post){
        if(req.query.card!==undefined&&String(req.query.card)!==String(input.card))
          fail(400,'Choose one guest card before continuing.');
        const {id,issued}=await updateApplication(ctx);
        if(!issued) return {redirect:base+'&card='+id};
        return {...shared,...await guestCard(scope,id,rights),issued:{...issued,url:config.appUrl+issued.path}};
      }
      if(input.card!==undefined) return {...shared,...await guestCard(scope,cardId(input.card),rights)};
      return {...shared,...await guestQueue(scope,input)};
    },
  });
  async function handle(req,reply){
    reply.header('Cache-Control','private, no-store').header('X-Robots-Tag','noindex, nofollow')
      .header('Referrer-Policy','no-referrer').header('X-Frame-Options','DENY')
      .header('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const post=req.method==='POST';
    const locals={title:'Rental application',customerDoc:true,embed:true,today:businessDay().date,
      consentText,problem:null,submitted:false,unit:null,form:{}};
    try{
      if(!await consumeRateLimit('pm-application:'+req.method+':'+req.ip,{limit:post?30:150,seconds:900})){
        reply.header('Retry-After','900');
        fail(429,'Too many attempts. Try again in 15 minutes.');
      }
      const link=await invitation(req.params.token);
      if(post){
        if(!await consumeRateLimit('pm-application-token:'+link.hash,{limit:8,seconds:60})){
          reply.header('Retry-After','60');
          fail(429,'Wait a minute before trying again.');
        }
      }
      locals.unit=link.row;
      if(post){
        await submitApplication(link,req.body||{});
        locals.submitted=true;
      }
    }catch(e){
      if(!e.crm) throw e;
      locals.problem=e.message;
      if(e.statusCode!==400) locals.unit=null;
      else for(const field of ['name','email','phone','move_in','letter']){
        if(typeof req.body?.[field]==='string') locals.form[field]=req.body[field].slice(0,8000);
      }
      reply.code(e.statusCode);
    }
    return reply.view('pm/applications-public.ejs',locals,{layout:'layout-public.ejs'});
  }
  app.get('/share/application/:token',handle);
  app.post('/share/application/:token',{bodyLimit:1600000,config:{rawMultipart:true}},handle);
}

import {readTenantLink,tenantPath} from './tenant-portal.js';
import {residentMoves,responseStates} from './moves-requests.js';

export function mountMovePortal(app,{tenantPost,slow,headers,gone}){
  async function page(req,reply,link){
    const post=req.method==='POST';
    const portal=tenantPath(link.token),base=portal+'/moves';
    const render=(model,problem=null)=>reply.view('pm/moves-portal.ejs',{
      ...model,title:'Move-in services',customerDoc:true,embed:true,portal,base,problem,responseStates,
      saved:req.query.saved==='1',
    },{layout:'layout-public.ejs'});
    try{
      const data=await residentMoves(link,post?req.body||{}:{},post);
      if(post)return reply.redirect(base+'?saved=1#'+data.service,303);
      return render(data);
    }catch(e){
      if(!e.crm)throw e;
      if(e.statusCode===404)return gone(req,reply);
      reply.code(e.statusCode);
      try{return render(await residentMoves(link,{},false),e.message);}
      catch(retry){
        if(retry.crm&&retry.statusCode===404)return gone(req,reply);
        throw retry;
      }
    }
  }
  app.get('/share/tenant/:token/moves',async(req,reply)=>{
    headers(reply);
    if(await slow(req,reply,'pm-tenant',300))return reply;
    const link=await readTenantLink(req.params.token);
    return link?page(req,reply,link):gone(req,reply);
  });
  app.post('/share/tenant/:token/moves',async(req,reply)=>{
    const p=await tenantPost(req,reply);
    return p.done||page(req,reply,p.link);
  });
}

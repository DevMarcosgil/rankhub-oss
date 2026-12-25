import { metrics,channels,departments,cityCenters,trades,metricHeader,permitHeader } from '../seo/company-observations.js';
import { marketDomain } from '../seo/market-evidence.js';
import { directOwner } from '../launch/feature-panel.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { categories, readProfile, changeProfile } from './company-profiles.js';
import { PERMIT_CAVEAT, PERMIT_CITIES } from '../seo/permit-evidence.js';
const route='/ros/grow/companies';
export function mountCompanies(app) {
  async function preHandler(req,reply) {
    reply.header('Cache-Control','private, no-store');
    reply.header('Referrer-Policy','no-referrer');
    if(!directOwner(req.auth)||!req.apps?.has('seo')||(req.ros&&req.ros.access?.grow!=='full')) {
      return reply.code(403).send({error:'owner_only'});
    }
  }
  async function render(req,reply,error='',preview=null){
    const projectId=req.packScope.projectId;
    const selected=req.method==='POST'?req.body?.domain:req.query.domain;
    const data=await readProfile(req.packScope,error?marketDomain(selected):selected,error?{}:req.query);
    if(!error&&req.query.format==='json') return data;
    return reply.view('ros/page-companies.ejs',{
      ...await ownerGrowShell(req,projectId),projectId,data,categories,error,
      saved:!error&&req.query.saved==='1',today:new Date().toISOString().slice(0,10),
      permitCaveat:PERMIT_CAVEAT,cities:PERMIT_CITIES,metrics,channels,departments,cityCenters,trades,
      metricHeader,permitHeader,preview,review:preview?req.body:null,
    });
  }
  async function handle(req,reply){
    try{
      if(req.method==='GET') {
        if(['metrics','permits'].includes(req.query.template)){
          const permits=req.query.template==='permits';
          return reply.type('text/csv; charset=utf-8')
            .header('Content-Disposition','attachment; filename="company-'+req.query.template+'.csv"')
            .send((permits?permitHeader:metricHeader)+'\r\n');
        }
        return await render(req,reply);
      }
      const result=await changeProfile(req.packScope,req.body||{});
      if(req.query.format==='json') return result;
      if(result.batches||result.observations) return render(req,reply,'',result);
      const params=new URLSearchParams({project:req.packScope.projectId,domain:result.domain,saved:'1'});
      if(result.month) params.set('month',result.month);
      return reply.redirect(route+'?'+params,303);
    }catch(e){
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      if(req.query.format==='json'||e.statusCode===404) return reply.send({error:e.message});
      return render(req,reply,e.message);
    }
  }
  app.get(route,{preHandler},handle);
  app.post(route,{preHandler},handle);
}

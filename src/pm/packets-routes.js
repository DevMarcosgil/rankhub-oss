import {fail} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {readOwnerLink,ownerPath} from './portal.js';
import {mountWorkspace} from './workspace.js';
import {distributionQueue} from './distributions.js';
import {canShare,sections,schedulePacket,releasedPackets,ownerPacketCsv} from './packets.js';
import {dollars} from './rent-review-model.js';
import {packetTree} from './packets-options.js';

export function mountPackets(app){
  mountWorkspace(app,{
    slug:'packets',title:'Owner reports',access:canShare,
    async run({scope,req,input,post,base,rights}){
      if(!post && input.statement===undefined) return {model:null,queue:(await distributionQueue(scope)).filter(row=>row.approved)};
      if(post && req.query.statement!==undefined && req.query.statement!==input.statement) fail(400,'Choose one worksheet.');
      const model=await schedulePacket(scope,input,post,rights);
      const detail=base+'&statement='+input.statement;
      if(post) return {redirect:detail+'#releases'};
      return {model,detail,sections};
    },
  });

  const read=async(req,reply)=>{
    reply.header('X-Robots-Tag','noindex').header('Cache-Control','private, no-store')
      .header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff');
    if(!await consumeRateLimit('pm-owner-packets:'+req.ip,{limit:300,seconds:900}))
      return reply.code(429).header('Retry-After','900').send({error:'rate_limited'});
    const link=await readOwnerLink(req.params.token);
    const page=await releasedPackets(link,req.params.id);
    if(!page) return reply.code(404).view('public/share-missing.ejs',
      {title:'Not available',what:'report',customerDoc:true,embed:true},{layout:'layout-public.ejs'});
    if(req.params.id && req.query.format==='csv'){
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition',
        'attachment; filename="owner-report-'+page.id+'.csv"').send(ownerPacketCsv(page));
    }
    return reply.view('pm/packets-portal.ejs',{title:'My statements',customerDoc:true,embed:true,portal:ownerPath(link.token),
      folders:Array.isArray(page)?packetTree(page):null,packet:Array.isArray(page)?null:page,dollars},{layout:'layout-public.ejs'});
  };
  app.get('/share/owner/:token/packets',read);
  app.get('/share/owner/:token/packets/:id',read);
}

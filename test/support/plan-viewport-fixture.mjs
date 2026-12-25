import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = root;
const candidates = [app];
const runtimePlaywright = '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || (existsSync(runtimePlaywright) ? runtimePlaywright : 'playwright'));
const chrome = process.env.CHROME || (existsSync('/tmp/chromium') ? '/tmp/chromium' : process.platform === 'linux' && existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);

export const launch = () => chromium.launch({ executablePath:chrome, headless:true,
  args:['--no-sandbox','--disable-dev-shm-usage'] });
export const pageFor = (browser,mobile) => browser.newPage({
  viewport:mobile ? {width:390,height:844} : {width:1280,height:1000},
  isMobile:mobile,hasTouch:mobile,deviceScaleFactor:mobile?2:1,
});
export const action = (l,mobile) => mobile ? l.tap({timeout:5000}) : l.click({timeout:5000});
const square = (x,y,w,h=w) => [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const item = (id,page_id,type,subject,label,vertices_pt,attrs={}) => ({
  id,page_id,type,subject,label,color:'#0f6b5c',vertices_pt,appearance:{closed:type==='area',attrs},
});
const marks = [
  item(1,1,'length','Eave','Region A length',[[20,25],[30,25]],{depth:{value:3,unit:'ft'}}),
  item(2,1,'length','Eave','Region B length',[[65,25],[75,25]]),
  item(3,1,'length','Eave','Outside length',[[52,60],[62,60]]),
  item(4,1,'length','Eave','Crosses A',[[4,30],[49,30]]),
  item(5,1,'area','Roof','Area A',square(20,30,10),{depth:{value:2,unit:'ft'}}),
  item(6,1,'count','Vents','Count A',[[25,25],[62,25]]),
];
const sheets = rotation => [1,2,3].map(id => ({
  id,page_no:id,status:'ready',rotation:id===1?rotation:0,crop_box:[110,120,210,200],
  width_pt:160,height_pt:150,raster_px_per_pt:1,raster_url:'/raster/'+id,
  scale:id===3?null:{ft_per_pt:.125,ratio_text:'1 in = 9 ft'},
  pdf_viewports:[{id:'hint',name:'Old PDF metadata',ft_per_pt:999}],
}));
const escape = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
function render(template, vm) {
  let prog='let html="";\n',pos=0;
  for (const m of template.matchAll(/<%([#=-]?)([\s\S]*?)%>/g)) {
    prog+='html += '+JSON.stringify(template.slice(pos,m.index))+';\n';
    if(m[1]==='=') prog+='html += escape('+m[2]+');\n';
    else if(m[1]==='-') prog+='html += ('+m[2]+');\n';
    else if(m[1]!=='#') prog+=m[2]+'\n';
    pos=m.index+m[0].length;
  }
  prog+='html += '+JSON.stringify(template.slice(pos))+'; return html;';
  return new Function('vm','include','asset','escape',prog)(vm,()=>'',a=>a,escape);
}
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80" shape-rendering="crispEdges">'+
  '<rect width="100" height="80" fill="white"/><path fill="black" d="M20 20h60v2H20zm0 38h60v2H20zm0-36h2v36h-2zm58 0h2v36h-2z"/></svg>';
export async function fixture({rotation=0, locked=false}={}) {
  const pages=sheets(rotation);
  const template=readFileSync(path.join(app,'views/tools/field-plan.ejs'),'utf8');
  const data={measure:{id:19,job_id:94,revision:29,status:locked?'final':'draft'}, pages, markups:marks,
    can_edit:!locked, job_id:94, project:7, csrf:'fixture-csrf', chest_scope:'fixture',job_url:'/field/job?project=7&job=94'};
  const reads=[], writes=[], unexpected=[];
  const json=(res,body,status=200)=>{
    res.writeHead(status,{'Content-Type':'application/json'}); res.end(JSON.stringify(body));
  };
  const respond=async(req,res)=>{
    const at=new URL(req.url,'http://127.0.0.1');
    if(req.method==='POST'){
      let raw='';for await(const part of req)raw+=part;
      const body=JSON.parse(raw);
      if(body.action==='plan-draft-read'||body.action==='plan-status'){
        reads.push(body.action);
        return json(res,body.action==='plan-status'?{revision:29,pages}:{draft:null});
      }
      writes.push(body);
      return json(res,{error:'unexpected write from viewport preview'},409);
    }
    if(req.method==='GET'&&at.pathname.startsWith('/static/')){
      const leaf=at.pathname.split('/').at(-1);
      const file=candidates.map(c=>path.join(c,'public',leaf)).find(p=>existsSync(p));
      if(!file && ['app.css','skin-field.css'].includes(leaf)) {res.writeHead(200,{'Content-Type':'text/css'});return res.end('');}
      if(!file){unexpected.push('missing static '+leaf);res.writeHead(404);return res.end();}
      res.writeHead(200,{'Content-Type':leaf.endsWith('.css')?'text/css':'text/javascript'});
      return res.end(readFileSync(file));
    }
    if(at.pathname.startsWith('/raster/')){
      res.writeHead(200,{'Content-Type':'image/svg+xml'});return res.end(at.pathname==='/raster/1' && rotation%180 ? svg.replace('width="100" height="80"','width="80" height="100"') : svg);
    }
    const vector=/^\/field\/plan\/page\/(\d+)\/vectors\.json$/.exec(at.pathname);
    if(vector){
      const id=Number(vector[1]);reads.push('vectors:'+id);
      return json(res,{page_id:id,status:'ready',segments:[[7,20,98,20]]});
    }
    if(at.pathname==='/favicon.ico'){res.writeHead(204);return res.end();}
    if(at.pathname==='/field/plan'){
      const html=render(template,{state:'ok',extra:data});
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      return res.end('<!doctype html><title>Region scale preview QA</title><meta name="viewport" content="width=device-width, initial-scale=1">'+
        '<meta name="csrf-token" content="fixture-csrf"><link rel="stylesheet" href="/static/app.css">'+
        '<link rel="stylesheet" href="/static/skin-field.css"><main class="content">'+html+'</main>');
    }
    unexpected.push(req.method+' '+at.pathname);res.writeHead(404);res.end();
  };
  const server=createServer((req,res)=>respond(req,res).catch(e=>{unexpected.push(e.message);res.statusCode=500;res.end(e.stack);}));
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {reads,writes,unexpected,url:'http://127.0.0.1:'+server.address().port+'/field/plan?measure=19&project=7&viewportPreview=1',
    close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { render } from './render.mjs';
export function previewServer() {
 return createServer(async (req,res)=>{
  const u=new URL(req.url,'http://localhost');
  if(req.method!=='GET'){res.writeHead(405);res.end('Read-only UI fixture; no changes saved.');return;}
  try {
   if(u.pathname.startsWith('/static/') && !u.pathname.includes('..')) {
    const file=u.pathname.slice(8);
    res.setHeader('Content-Type',file.endsWith('.css')?'text/css':file.endsWith('.js')?'text/javascript':'image/svg+xml');
    // Do not register a service worker in the review fixture.
    res.end(file==='sw-register.js'?'':await readFile(new URL('public/'+file, process.env.FIELD_UI_TEMPLATE_ROOT ? 'file://' + process.env.FIELD_UI_TEMPLATE_ROOT : new URL('../../../', import.meta.url)))); return;
   }
   if(!['/field/home','/field/job','/field/board','/field/estimates'].includes(u.pathname)){res.writeHead(404);res.end('Outside this isolated UI fixture.');return;}
   res.setHeader('Content-Type','text/html');
   res.setHeader('Content-Security-Policy',"default-src 'self' 'unsafe-inline' data:; connect-src 'self'; form-action 'self'");
   res.end(await render(u.pathname.split('/').pop(),{empty:u.searchParams.has('empty'),role:u.searchParams.get('view')||'tech',state:u.searchParams.get('state')||'ok',tab:u.searchParams.get('tab')||'overview'}));
  } catch(e){res.writeHead(500);res.end(e.stack);}
 });
}

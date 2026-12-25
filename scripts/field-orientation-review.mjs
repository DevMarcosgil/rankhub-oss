// Synthetic Chromium screenshots of real templates; not device or WebKit captures.
import { previewServer } from '../test/fixtures/field-ui/server.mjs';
import { launchPhone } from './lib/cdp-phone.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
const out = new URL('../docs/project/field-orientation-review/', import.meta.url).pathname;
await mkdir(out,{recursive:true});
const server=previewServer(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
try {
 for(const [width,height] of [[320,568],[390,844],[844,390],[956,440]]) {
  const p=await launchPhone({width,height,mobile:true,scale:1});
  try {
   for(const screen of ['home','job','estimates']) {
    await p.open(`http://127.0.0.1:${server.address().port}/field/${screen}?project=41&view=manager`);
    await p.evaluate('window.scrollTo(0,0);document.querySelector(".content").scrollTop=0');
    await writeFile(`${out}/${process.argv[2]||'after'}-${screen}-${width}x${height}.png`,await p.screenshot());
    if(screen==='home' && width!==320 && width!==956){
     await p.evaluate('document.querySelector("[data-m-more]").open=true');
     await new Promise(r=>setTimeout(r,100));
     await writeFile(`${out}/${process.argv[2]||'after'}-menu-${width}x${height}.png`,await p.screenshot());
    }
   }
  } finally {await p?.close();}
 }
} finally {server.close();}

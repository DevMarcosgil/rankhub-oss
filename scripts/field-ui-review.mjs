import { previewServer } from '../test/fixtures/field-ui/server.mjs';
import { launchPhone } from './lib/cdp-phone.mjs';
import { writeFile, mkdir } from 'node:fs/promises';
const output = process.env.FIELD_UI_REVIEW_OUTPUT || new URL('../docs/project/field-ui-review/', import.meta.url).pathname;
await mkdir(output, {recursive:true});
const server=previewServer(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
for(const width of [390,1440]){ const p=await launchPhone({width,height:900,scale:1,mobile:false});try{
for(const screen of ['home','job','board']){const m=await p.open(`http://127.0.0.1:${server.address().port}/field/${screen}?project=41`);console.log(screen,width,m.overflow,m.offenders);await p.evaluate("window.scrollTo(0,0)");await writeFile(`${output}/${process.argv[2]||'after'}-${screen}-${width}.png`,await p.screenshot());}
}finally{await p?.close();}}server.close();

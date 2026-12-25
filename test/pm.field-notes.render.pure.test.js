import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import ejs from 'ejs';
import {load} from 'cheerio';
import {config} from '../src/config.js';
import {translator} from '../src/i18n.js';
import {areas,conditions,visitKinds} from '../src/pm/field-notes.js';

test('route module imports without request locals and exports an English offline kit with valid CSP hashes',async()=>{
  const {kit}=await import('../src/pm/field-notes-routes.js');
  assert.match(kit,/^data:text\/html;base64,/);
  const html=Buffer.from(kit.split(',')[1],'base64').toString('utf8');
  const $=load(html);
  assert.equal($('html').attr('lang'),'en');
  assert.equal($('[data-visit-sheet] h2').text(),'Inspection sheet');
  assert.equal($('[data-visit-save]').text(),'Save offline file');
  assert.doesNotMatch(html,/rh_session|_csrf|https?:|fetch\(/);
  const csp=$('meta[http-equiv="Content-Security-Policy"]').attr('content');
  for(const tag of ['script','style']){
    const embedded=html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
    const digest=createHash('sha256').update(embedded).digest('base64');
    assert.ok(csp.includes(`${tag}-src 'sha256-${digest}'`),`${tag} hash covers exact embedded content`);
  }
});

test('the shared online sheet still uses the requested Spanish translator and leaves machine values intact',()=>{
  const enabled=config.i18nEs;
  config.i18nEs=true;
  try{
    const source=readFileSync(new URL('../views/pm/field-notes-sheet.ejs',import.meta.url),'utf8');
    const $=load(ejs.render(source,{areas,conditions,visitKinds,allowPhotos:true,tr:translator('es')}));
    assert.equal($('[data-visit-sheet] h2').text(),'Hoja de inspección');
    assert.equal($('[data-visit-save]').text(),'Guardar archivo sin conexión');
    assert.deepEqual($('[data-visit-kind] option').map((i,el)=>$(el).val()).get(),Object.keys(visitKinds));
    assert.deepEqual($('[data-area="kitchen"] option').map((i,el)=>$(el).val()).get(),['',...Object.keys(conditions)]);
  }finally{config.i18nEs=enabled;}
});

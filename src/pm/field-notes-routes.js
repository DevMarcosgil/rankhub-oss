import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import ejs from 'ejs';
import {identity} from '../i18n.js';
import {fail} from '../crm/store.js';
import {mountWorkspace} from './workspace.js';
import {areas,conditions,fieldVisit,visitIndex,visitRepair,visitKinds} from './field-notes.js';
import {photoRights,serveVisitPhoto,attachVisitPhotos} from './field-notes-photos.js';

// The same sheet runs inside either shell and as a standalone download. Build
// once from static dictionaries only. No auth/session/project locals cross over.
const read=file=>readFileSync(new URL('../../'+file,import.meta.url),'utf8');
const hash=text=>createHash('sha256').update(text).digest('base64');
const css=read('public/pm-field-notes.css');
const js=read('public/pm-field-notes.js');
// This downloadable artifact is explicitly English; online sheets receive the
// request's translator through the normal page renderer.
const form=ejs.render(read('views/pm/field-notes-sheet.ejs'),{areas,conditions,visitKinds,allowPhotos:true,tr:identity});
const html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash(js)}'; style-src 'sha256-${hash(css)}'; img-src data: blob:; base-uri 'none'; form-action 'none'; connect-src 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>RankHub · Offline field sheet</title>
<style>${css}</style></head><body class="visit-kit"><h1>Offline field visit</h1>
<p>Save the file here. When connected, open Property management → Field notes to review it and choose the unit.</p>
<noscript>Use a browser with JavaScript enabled to save observations.</noscript>${form}<script>${js}</script></body></html>`;
export const kit='data:text/html;base64,'+Buffer.from(html).toString('base64');

export function mountFieldNotes(app){
  app.get('/pm/field-note-photo',serveVisitPhoto);
  mountWorkspace(app,{
    slug:'field-notes',title:'Field notes',
    access:({rights})=>rights.edit,
    async run({input,scope,projectId,post,base,rights,grants,seat}){
      const access=photoRights({rights,grants,seat});
      let preview=null,resume=null;
      if(post){
        if(input.action==='repair'){
          const request=await visitRepair(scope,input);
          return {redirect:'/pm/maintenance-request?project='+projectId+'&id='+request};
        }
        if(!['preview','save','revise'].includes(input.action)) fail(400,'Choose a field sheet action.');
        preview=await fieldVisit(scope,input,access);
        if(input.action==='revise'){resume=preview;preview=null;}
        if(input.action==='save') return {redirect:base+'#history'};
      }
      const model=await visitIndex(scope,input.before);
      if(access.read) await attachVisitPhotos(scope,model.visits);
      return {...model,areas,conditions,visitKinds,kit,preview,resume,allowPhotos:access.write};
    }
  });
}

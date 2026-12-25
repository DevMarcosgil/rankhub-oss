import {randomUUID} from 'node:crypto';
import {fail} from '../crm/store.js';
import {fmtDate} from '../field/store.js';
import {mountWorkspace} from './workspace.js';
import {contactsOf} from './contacts.js';
import {validId} from './operations-access.js';
import {associations,associationData,updateAssociation} from './association.js';
import {roles,kinds,stages,choices,hasLot,isFinancial} from './association-rules.js';

export function mountAssociation(app){
  mountWorkspace(app,{
    slug:'association',title:'Associations',
    access:({rights,financial})=>rights.admin&&rights.edit&&financial&&rights.saveStatement,
    async run({scope,req,post,input,base}){
      const properties=await associations(scope);
      if(!post&&input.property===undefined&&!properties.length) return {properties,association:null};
      const pid=post?input.property:input.property??properties[0]?.id;
      if(!validId(pid)) fail(404,'Association not found.');
      if(post&&req.query.property!==undefined&&String(req.query.property)!==String(pid)) fail(400,'Choose one association.');
      const association=properties.find(p=>p.id===Number(pid));
      if(!association) fail(404,'Association not found.');
      const href=base+'&property='+pid;
      if(post){
        const result=await updateAssociation(scope,input);
        return {redirect:href+'&'+new URLSearchParams(result)+'&saved=1'};
      }
      const data=await associationData(scope,association.id,input);
      return {...data,properties,association,href,roles,kinds,stages,choices,hasLot,isFinancial,fmtDate,
        saved:input.saved==='1',token:randomUUID,contacts:data.tab==='members'?await contactsOf(scope):[]};
    },
  });
}

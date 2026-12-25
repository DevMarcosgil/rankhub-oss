import {fail} from '../crm/store.js';
import {mountWorkspace} from './workspace.js';
import {folderAccess} from './lease-folder-access.js';
import {folderQueue,leaseFolders} from './lease-folders.js';

export function mountLeaseFolders(app){
  mountWorkspace(app,{
    slug:'lease-folders',title:'Lease folders',access:folderAccess,
    async run({scope,req,post,input,base}){
      if(!post && input.lease===undefined) return {model:null,queue:await folderQueue(scope)};
      if(post && req.query.lease!==undefined && req.query.lease!==input.lease) fail(400,'Choose one lease.');
      const model=await leaseFolders(scope,input,post);
      const detail=base+'&lease='+input.lease;
      if(post) return {redirect:detail+'#files'};
      return {model,detail};
    },
  });
}

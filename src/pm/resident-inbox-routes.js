import {mountWorkspace} from './workspace.js';
import {staffInbox} from './resident-inbox.js';

export function mountResidentInbox(app){
  mountWorkspace(app,{
    slug:'resident-inbox',title:'Resident inbox',
    access:({rights,grants})=>rights.editLeases&&!grants.has('crm.assigned_only'),
    run:staffInbox
  });
}

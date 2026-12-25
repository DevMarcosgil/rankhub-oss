import {fail,str} from '../crm/store.js';
import {mountWorkspace} from './workspace.js';
import {validId} from './operations-access.js';
import {contactsOf} from './contacts.js';
import {dollars} from './rent-review-model.js';
import {bedBoard,splitRoom,restoreRoom,draftBedLeases} from './beds.js';

export function mountBeds(app){
  mountWorkspace(app,{
    slug:'beds',title:'Student housing',
    access:({rights,financial})=>rights.edit && rights.editLeases && financial && rights.saveStatement,
    async run({scope,input,post,base}){
      if(post){
        if(input.action==='restore'){
          await restoreRoom(scope,input);
          return {redirect:base};
        }
        if(!['split','assign'].includes(input.action)) fail(400,'Choose a student housing action.');
        const saved=await (input.action==='split'?splitRoom:draftBedLeases)(scope,input);
        return {redirect:base+'&room='+saved.room};
      }
      const board=await bedBoard(scope);
      const find=(rows,key,label)=>{
        const value=input[key];
        if(value===undefined) return null;
        const row=validId(value) && rows.find(x=>x.id===Number(value));
        if(!row) fail(404,label+' not found.');
        return row;
      };
      const candidate=find(board.candidates,'split','Vacant unit');
      const selected=find(board.rooms,'room','Room');
      if(candidate && selected) fail(400,'Choose one room.');
      const bed=find(selected?.beds||[],'bed','Bed');
      if(bed && !bed.available) fail(409,'This bed is no longer available. Check the room again.');
      const search=str(input.search,{max:80,label:'Search'});
      const pairOnly=input.pairs==='1';
      const rooms=selected?[selected]:board.rooms.filter(room=>
        (!pairOnly || room.available>=2) && (room.property+' '+room.label).toLowerCase().includes(search.toLowerCase()));
      return {...board,rooms,roomCount:board.rooms.length,candidate,selected,bed,search,pairOnly,dollars,
        people:bed?await contactsOf(scope):[]};
    },
  });
}

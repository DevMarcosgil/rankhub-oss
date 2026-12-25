// Ship only pure rehearsal logic and fictional inputs. Dependency names map
// to embedded ES modules so the file can run without a server or network.
import {readFile} from 'node:fs/promises';

const root=new URL('../../data/field-campaign/',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');
const modules=['engine','strategy','hiring','channels','opportunities','milestones'];
const files=['journal','map','lab','app'];
const aliases=new Map([
  ['../crm/store.js','field-validation'],['node:timers/promises','field-timing'],
  ...modules.flatMap(id=>['./','../../src/learn/'].map(prefix=>[prefix+'market-'+id+'.js','field-'+id])),
  ...files.map(id=>['./'+id+'.js','field-'+id]),
]);
const embed=source=>'data:text/javascript;base64,'+Buffer.from(source).toString('base64');
async function bundle(){
  const imports={
    'field-validation':embed('export function fail(code,message){throw new Error(message)}'),
    'field-timing':embed('export function setImmediate(){return new Promise(resolve=>setTimeout(resolve,0))}'),
  };
  const paths=[...modules.map(id=>[id,'../../src/learn/market-'+id+'.js']),...files.map(id=>[id,id+'.js'])];
  for(const [id,path] of paths){
    const source=(await read(path)).replace(/^(import\s*\{[^}]+\}\s*from)\s*['"]([^'"]+)['"]/gm,(_,prefix,name)=>{
      if(!aliases.has(name))throw Error('Unexpected training dependency in '+id);
      return prefix+" '"+aliases.get(name)+"'";
    });
    imports['field-'+id]=embed(source);
  }
  const styles=await read('game.css');
  const html=(await read('game.html')).replace('/*FIELD_CSS*/',()=>styles).replace('/*FIELD_IMPORTS*/',()=>JSON.stringify({imports}));
  return Buffer.from(html);
}

let prepared;
export async function fieldEdition(){
  prepared??=bundle().catch(error=>{prepared=undefined;throw error;});
  return Buffer.from(await prepared);
}

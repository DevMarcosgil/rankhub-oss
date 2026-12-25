import {guardPng,PngGuardError} from '../util/png-guard.js';
import {fail} from '../crm/store.js';

// Application references and invoice proof use the same small canvas format.
// Rebuild it server-side so manually submitted metadata cannot reach another viewer.
export function proofImage(value){
  if(value==null||value==='') return '';
  if(typeof value!=='string'||value.length>1000000||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    fail(400,'Choose a smaller image.');
  try{
    const {png,width,height}=guardPng(Buffer.from(value,'base64'),{maxPixels:1800*1800,maxRaw:16*1024*1024});
    if(width>1800||height>1800||png.length>750000) fail(400,'Choose a smaller image.');
    return png.toString('base64');
  }catch(e){
    if(e instanceof PngGuardError) fail(400,'Choose a readable image up to 1,800 pixels on each side.');
    throw e;
  }
}

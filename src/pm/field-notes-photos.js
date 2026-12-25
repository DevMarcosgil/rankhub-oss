import {createHash} from 'node:crypto';
import {createCanvas,loadImage} from '@napi-rs/canvas';
import {one,q} from '../db.js';
import {fail} from '../crm/store.js';
import {stripMetadata} from '../field/exif-strip.js';
import {propertyFilterSql} from './access.js';
import {propertyContext,validId} from './operations-access.js';

export function photoRights({rights,grants,seat}){
  const read=rights.edit && rights.documents && rights.jobs && !grants.has('crm.assigned_only') &&
    (!seat || seat.role?.jobScope==='all');
  return {read,write:read&&grants.has('documents.edit')};
}
const bad=()=>fail(415,'This image is unreadable. Remove it and capture a JPEG, PNG or WebP again.');
const digest=buffer=>createHash('sha256').update(buffer).digest('hex');
// The offline encoder always sends bounded JPEGs. Inspect dimensions before
// decoding and never open user-supplied paths, SVGs, URLs or arbitrary formats.
function dimensions(bytes){
  if(bytes?.length<32 || bytes[0]!==255 || bytes[1]!==216) bad();
  for(let i=2;i+9<bytes.length;){
    if(bytes[i++]!==255) bad();
    const type=bytes[i++];
    const size=bytes.readUInt16BE(i);
    if(size<2 || i+size>bytes.length) bad();
    if(type===192 || type===194){
      if(size<8 || bytes[i+2]!==8) bad();
      const height=bytes.readUInt16BE(i+3),width=bytes.readUInt16BE(i+5);
      if(!width||!height||width>1280||height>1280) bad();
      return {width,height};
    }
    if(![196,219,221,254].includes(type) && (type<224 || type>239)) bad();
    i+=size;
  }
  bad();
}
let processing=0;
export async function normalizeVisitPhotos(photos,choices){
  if(!Array.isArray(photos)) fail(400,'Choose a photo list.');
  if(!photos.length) return [];
  if(photos.length>4) fail(413,'Keep up to four photos per inspection.');
  if(processing>=3) fail(503,'Other images are processing. Keep this sheet and try again shortly.');
  processing++;
  try{
    const files=[];
    for(const item of photos){
      if(!item || typeof item!=='object' || Object.keys(item).sort().join('|')!=='area|jpeg' ||
        typeof item.area!=='string' || !Object.hasOwn(choices,item.area) || typeof item.jpeg!=='string')
        fail(400,'Choose a condition for every photographed area.');
      if(item.jpeg.length>240000) fail(413,'Use the field sheet to compress this photo.');
      if(!/^[A-Za-z0-9_-]+$/.test(item.jpeg)) bad();
      const bytes=Buffer.from(item.jpeg,'base64url');
      if(bytes.toString('base64url')!==item.jpeg) bad();
      const {width,height}=dimensions(bytes);
      let safe;
      try{
        const stripped=stripMetadata(bytes);
        if(!stripped) bad();
        const image=await loadImage(stripped);
        if(image.width!==width||image.height!==height) bad();
        const canvas=createCanvas(width,height);
        canvas.getContext('2d').drawImage(image,0,0);
        safe=canvas.toBuffer('image/jpeg',85);
      }catch{bad();}
      const hash=digest(safe);
      if(files.some(f=>f.hash===hash)) fail(400,'Remove duplicate photos before importing.');
      files.push({area:item.area,hash,bytes:safe});
    }
    return files;
  }finally{processing--;}
}
export async function attachVisitPhotos(s,visits){
  if(!visits.length) return;
  const vis=await propertyFilterSql(s,'f.property_id');
  const rows=await q(`SELECT f.id,f.area_key,f.note_id FROM pm_field_note_photos f
    JOIN pm_field_notes n ON n.id=f.note_id AND n.property_id=f.property_id AND n.unit_id=f.unit_id
      AND n.workspace_id=f.workspace_id AND n.project_id=f.project_id
    WHERE f.workspace_id=? AND f.project_id=? AND f.note_id IN (?)${vis.sql} ORDER BY f.id`,
    [s.workspaceId,s.projectId,visits.map(v=>v.id),...vis.args]);
  for(const visit of visits) visit.photos=rows.filter(r=>r.note_id===visit.id);
}
export async function serveVisitPhoto(req,reply){
  reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff')
    .header('Content-Security-Policy',"default-src 'none'; sandbox").header('Referrer-Policy','no-referrer')
    .header('Cross-Origin-Resource-Policy','same-origin').header('X-Robots-Tag','noindex');
  try{
    if(req.auth?.kind!=='session') fail(403,'Sign in to view a private photo.');
    const {project,id}=req.query;
    if(!validId(project)||!validId(id)) fail(404,'Photo not found.');
    const s={workspaceId:req.auth.workspace.id,projectId:Number(project),userId:req.auth.user.id};
    if(!await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',[s.workspaceId,s.projectId])) fail(404,'Photo not found.');
    if(!photoRights(await propertyContext(req,s)).read) fail(403,'Property and document access is required.');
    const vis=await propertyFilterSql(s,'p.id');
    const file=await one(`SELECT f.image_data,f.image_sha256 FROM pm_field_note_photos f
      JOIN pm_field_notes n ON n.id=f.note_id AND n.property_id=f.property_id AND n.unit_id=f.unit_id
        AND n.workspace_id=f.workspace_id AND n.project_id=f.project_id
      JOIN pm_properties p ON p.id=n.property_id AND p.workspace_id=n.workspace_id AND p.project_id=n.project_id
      JOIN pm_units u ON u.id=n.unit_id AND u.workspace_id=n.workspace_id AND u.project_id=n.project_id AND u.property_id=p.id
      WHERE f.workspace_id=? AND f.project_id=? AND f.id=? AND p.archived_at IS NULL${vis.sql}`,
      [s.workspaceId,s.projectId,Number(id),...vis.args]);
    if(!file || !Buffer.isBuffer(file.image_data) || digest(file.image_data)!==file.image_sha256) fail(404,'Photo not found.');
    return reply.type('image/jpeg').send(file.image_data);
  }catch(e){
    if(!e.crm) throw e;
    return reply.code(e.statusCode).send({error:e.message});
  }
}

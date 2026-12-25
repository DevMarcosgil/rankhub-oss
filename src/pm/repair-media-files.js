import path from 'node:path';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {fail} from '../crm/store.js';
import {stripMetadata} from '../field/exif-strip.js';
import {SNIFF,saveTemp,storageDir} from '../field/photo-ingest.js';

const run=promisify(execFile);
const MB=1024*1024;
const formats={
  'image/png':['png_pipe','png'],
  'image/jpeg':['jpeg_pipe','mjpeg'],
  'image/webp':['webp_pipe','webp'],
  'video/mp4':['mov','h264,hevc,aac'],
  'video/quicktime':['mov','h264,hevc,aac'],
  'video/webm':['matroska','vp8,vp9,opus,vorbis']
};
export const mediaRoot=s=>path.join(storageDir(),'pm-repairs',String(s.workspaceId),String(s.projectId));
const cleanup=async file=>{if(file) await fs.unlink(file).catch(()=>{});};
const unsupported=()=>fail(415,'Choose a readable JPEG, PNG, WebP or short MP4, MOV or WebM video.');
const execOptions={timeout:18000,killSignal:'SIGKILL',maxBuffer:64*1024,env:{PATH:process.env.PATH,LC_ALL:'C'}};
let processing=0;

// Fixed local demuxers only, no shell, networking, input playlists or original file names.
// Re-encode all frames. The source, audio, embedded tags, attachments and chapters stay out.
async function normalize(source,out){
  const video=source.mime.startsWith('video/');
  const [format,codecs]=formats[source.mime];
  const input=['-v','error','-max_alloc','134217728','-protocol_whitelist','file','-threads','1','-f',format,'-codec_whitelist',codecs];
  try{
    if(!video){
      const clean=stripMetadata(await fs.readFile(source.tmp));
      if(!clean) unsupported();
      await fs.writeFile(source.tmp,clean);
    }
    const probe=await run('ffprobe',[...input,'-show_entries','stream=codec_type,codec_name,width,height:format=duration','-of','json',source.tmp],execOptions);
    const info=JSON.parse(probe.stdout);
    const streams=info.streams.filter(x=>x.codec_type==='video');
    const v=streams[0];
    if(streams.length!==1||!codecs.split(',').includes(v.codec_name)||!(v.width>0&&v.height>0)||
        v.width*v.height>(video?9000000:32000000)||v.width>10000||v.height>10000) unsupported();
    if(video&&!(Number(info.format.duration)>0&&Number(info.format.duration)<=30.05))
      fail(415,'Use a video up to 30 seconds with a readable duration.');
    const options=video?
      ['-t','30','-vf','scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=24',
        '-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast','-crf','24','-maxrate','2400k','-bufsize','2400k','-movflags','+faststart','-f','mp4']:
      ['-vf','scale=min(1920\\,iw):min(1920\\,ih):force_original_aspect_ratio=decrease','-frames:v','1','-c:v','mjpeg','-q:v','3','-f','image2pipe'];
    await run('ffmpeg',['-nostdin','-xerror','-filter_threads','1',...input,'-i',source.tmp,'-map','0:v:0',
      '-an','-sn','-dn','-map_metadata','-1','-map_metadata:s:v','-1','-map_chapters','-1','-threads','1',...options,out],execOptions);
    const stat=await fs.stat(out);
    if(!stat.size||stat.size>12*MB) unsupported();
    return {mime:video?'video/mp4':'image/jpeg',bytes:stat.size};
  }catch(e){
    if(e.crm) throw e;
    if(e.code==='ENOENT'||/Unknown encoder|Encoder .* not found/i.test(e.stderr||''))
      fail(503,'Media processing is unavailable. Your request is still saved. Contact the office to share the file.');
    unsupported();
  }
}

export async function ingestRepairMedia(req,scope,resident,save){
  if(!req.isMultipart?.()) fail(400,'Select a photo or video.');
  if(processing>=2) fail(429,'Other files are processing. Try again in a moment.');
  processing++;
  let source,out,keep=false;
  try{
    let stage=resident?'resident':null;
    for await(const part of req.parts({limits:{files:1,fileSize:25*MB,fields:1,fieldSize:40,parts:2}})){
      if(part.type==='field'){
        if(resident||part.fieldname!=='stage'||!['before','during','after'].includes(part.value)) fail(400,'Choose before, during or after.');
        stage=part.value;
      }else{
        if(part.fieldname!=='original'||!Object.hasOwn(formats,part.mimetype)){
          part.file.resume();
          unsupported();
        }
        source=await saveTemp(part,storageDir(),{limit:part.mimetype.startsWith('video/')?25*MB:12*MB,sniff:SNIFF[part.mimetype]});
      }
    }
    if(!source||!stage) fail(400,'Choose a repair stage and one file.');
    const root=mediaRoot(scope);
    await fs.mkdir(root,{recursive:true,mode:0o700});
    const storageKey=randomUUID();
    out=path.join(root,storageKey);
    const file=await normalize(source,out);
    await fs.chmod(out,0o600);
    const result=await save({...file,stage,storageKey,hash:source.sha256});
    keep=!result.duplicate;
    return result;
  }catch(e){
    if(e.crm) throw e;
    if(e.statusCode===413||e.code?.startsWith('FST_')) fail(413,'Upload one photo up to 12 MB or video up to 25 MB.');
    throw e;
  }finally{
    processing--;
    await cleanup(source?.tmp);
    if(!keep) await cleanup(out);
  }
}

// The isolated kit shares this code with the in-app editor. No network,
// local cache, account identifiers, original filenames or location tags.
(function(){
  'use strict';
  const sheet=document.querySelector('[data-visit-sheet]');
  if(!sheet) return;
  const find=key=>sheet.querySelector('[data-'+key+']');
  const file=find('visit-file'),date=find('visit-date'),kind=find('visit-kind');
  const choices=Array.from(sheet.querySelectorAll('[data-area]'));
  const areaField=id=>choices.find(el=>el.dataset.area===id);
  const review=document.querySelector('[data-visit-review]');
  const photoArea=find('photo-area'),gallery=find('photo-preview'),secret=find('photo-secret');
  const locked=find('locked-visit'),unlock=find('unlock');
  const validChoice=(field,value)=>field&&Array.from(field.options).some(option=>option.value===value);
  let key,photos=[],encrypted=null,busy=false;
  function message(value){
    find('visit-status').textContent=value;
    if(value) find('visit-status').scrollIntoView({block:'nearest'});
  }
  function warning(){
    find('visit-alert').hidden=!choices.some(el=>el.value==='leak'||el.value==='urgent');
    find('visit-count').textContent=choices.filter(el=>el.value).length+' of '+choices.length+' areas checked';
    if(photoArea) for(const option of photoArea.options) option.disabled=Boolean(option.value&&!areaField(option.value).value);
  }
  function encode(bytes){
    let text='';
    for(let i=0;i<bytes.length;i+=16384) text+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(text).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  }
  function decode(value){
    if(typeof value!=='string'||!/^[A-Za-z0-9_-]+$/.test(value)) throw Error();
    return Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
  }
  const imageURL=jpeg=>'data:image/jpeg;base64,'+jpeg.replaceAll('-','+').replaceAll('_','/');
  function render(){
    find('visit-reference').textContent='Sheet '+key.slice(0,8).toUpperCase();
    warning();
    if(!gallery) return;
    gallery.replaceChildren();
    find('protect').hidden=!photos.length;
    if(!photos.length) secret.value='';
    photos.forEach((photo,index)=>{
      const box=document.createElement('figure'),img=document.createElement('img'),remove=document.createElement('button');
      const area=Array.from(photoArea.options).find(o=>o.value===photo.area).textContent;
      img.src=imageURL(photo.jpeg);img.alt='Photo of '+area;
      remove.type='button';remove.textContent='Remove · '+area;
      remove.addEventListener('click',()=>{if(!busy){photos.splice(index,1);render();message('Photo removed.');}});
      box.append(img,remove);gallery.append(box);
    });
  }
  function resetLock(){
    locked.hidden=true;encrypted=null;unlock.value='';find('unlock-error').textContent='';
  }
  function newSheet(){
    const bytes=crypto.getRandomValues(new Uint8Array(16));
    bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
    const hex=Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
    key=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    const parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
    date.max=date.value=['year','month','day'].map(k=>parts.find(p=>p.type===k).value).join('-');
    for(const el of choices) el.value='';
    if(photoArea) photoArea.value='';
    photos=[];kind.value='walkthrough';file.value='';resetLock();render();message('');
  }
  function snapshot(){
    if(busy){message('Please wait until the current file finishes.');return null;}
    if(!date.reportValidity()) return null;
    const conditions={};
    for(const el of choices) if(el.value) conditions[el.dataset.area]=el.value;
    if(!Object.keys(conditions).length){message('Choose at least one condition before continuing.');choices[0].focus();return null;}
    if(photos.some(p=>!conditions[p.area])){message('Choose a condition for each photographed area or remove its photo.');return null;}
    const data={version:1,key,observed:date.value,conditions};
    if(photos.length||kind.value!=='walkthrough') Object.assign(data,{version:2,kind:kind.value,photos});
    return JSON.stringify(data);
  }
  async function cipher(passphrase,salt){
    const source=await crypto.subtle.importKey('raw',new TextEncoder().encode(passphrase),'PBKDF2',false,['deriveKey']);
    return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:310000,hash:'SHA-256'},source,
      {name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  }
  async function protect(payload){
    const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
    const token=await cipher(secret.value,salt);
    const bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv},token,new TextEncoder().encode(payload));
    return JSON.stringify({format:'rankhub-visit-1',salt:encode(salt),iv:encode(iv),content:encode(new Uint8Array(bytes))});
  }
  async function compress(picked){
    if(picked.size>20000000||!['image/jpeg','image/png','image/webp'].includes(picked.type)) throw Error();
    const source=URL.createObjectURL(picked);
    try{
      const image=new Image();
      image.src=source;await image.decode();
      const size=Math.max(image.naturalWidth,image.naturalHeight);
      if(!size||image.naturalWidth*image.naturalHeight>50000000) throw Error();
      const canvas=document.createElement('canvas');
      const context=canvas.getContext('2d',{alpha:false});
      for(const edge of [1280,960,720,540,400]){
        const scale=Math.min(1,edge/size);
        canvas.width=Math.max(1,Math.round(image.naturalWidth*scale));
        canvas.height=Math.max(1,Math.round(image.naturalHeight*scale));
        context.drawImage(image,0,0,canvas.width,canvas.height);
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.8));
        if(blob?.type==='image/jpeg'&&blob.size<=180000) return encode(new Uint8Array(await blob.arrayBuffer()));
      }
      throw Error();
    }finally{URL.revokeObjectURL(source);}
  }
  async function addPhoto(event){
    const picked=event.target.files?.[0];
    event.target.value='';
    if(!picked||busy) return;
    if(photos.length>=4){message('Remove a photo before adding another.');return;}
    const area=photoArea.value;
    if(!areaField(area)?.value){message('Choose a checked area before taking a photo.');photoArea.focus();return;}
    busy=true;
    try{
      const jpeg=await compress(picked);
      if(photos.some(p=>p.jpeg===jpeg)){message('This photo is already included.');return;}
      photos.push({area,jpeg});render();message('Photo added. Check the image for private details.');
    }catch{message('Try a JPEG, PNG or WebP under 20 MB. The rest of your visit is unchanged.');}
    finally{busy=false;}
  }
  sheet.addEventListener('change',event=>{
    const el=event.target;
    if(el.dataset.area && photoArea && el.value) photoArea.value=el.dataset.area;
    warning();
  });
  if(photoArea){
    find('photo-file').addEventListener('change',addPhoto);
    find('photo-camera').addEventListener('change',addPhoto);
    photoArea.closest('fieldset').addEventListener('click',event=>{
      if(event.target.type==='file'&&!areaField(photoArea.value)?.value){
        event.preventDefault();message('Select a condition and its photo area first.');photoArea.focus();
      }
    });
  }
  find('visit-save').addEventListener('click',async()=>{
    const raw=snapshot();
    if(!raw) return;
    if(photos.length&&!crypto.subtle){message('Protected photo files require a secure browser. Reconnect in the app to review, or remove photos and save conditions only.');return;}
    if(photos.length&&secret.value.trim().length<10){message('Use at least 10 characters to protect this photo file.');secret.focus();return;}
    busy=true;
    try{
      const payload=photos.length?await protect(raw):raw;
      const url=URL.createObjectURL(new Blob([payload],{type:'application/json'}));
      const link=document.createElement('a');
      link.download='field-visit-'+date.value+'-'+key.slice(0,8)+'.json';
      link.href=url;document.body.appendChild(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
      message('Check Downloads for '+link.download+'. Import it in Field notes when connected. Nothing has been submitted.');
    }catch{message('Download failed. Keep this visit open and try again in a secure browser.');}
    finally{busy=false;}
  });
  find('visit-new').addEventListener('click',()=>{
    if(busy||((choices.some(el=>el.value)||photos.length)&&!window.confirm('Start a new visit? Save this sheet first if you need to keep these choices.'))) return;
    newSheet();
  });
  function loadSheet(data,protectedFile){
    const v2=data.version===2;
    const schema=v2?'conditions|key|kind|observed|photos|version':'conditions|key|observed|version';
    if(Object.keys(data).sort().join('|')!==schema || ![1,2].includes(data.version)||typeof data.key!=='string'||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.key)||
        typeof data.observed!=='string'||!/^\d{4}-\d\d-\d\d$/.test(data.observed)||
        data.observed<date.min||data.observed>date.max||!data.conditions||typeof data.conditions!=='object'||
        !Object.keys(data.conditions).length || (v2&&(!validChoice(kind,data.kind)||!Array.isArray(data.photos)))) throw Error();
    const checkDate=new Date(data.observed+'T12:00:00Z');
    if(checkDate.toISOString().slice(0,10)!==data.observed) throw Error();
    for(const [area,condition] of Object.entries(data.conditions)){
      if(!condition||!validChoice(areaField(area),condition)) throw Error();
    }
    const images=v2?data.photos:[];
    if(images.length>4 || (images.length && (!protectedFile||!photoArea))) throw Error();
    for(const p of images){
      if(!p||Object.keys(p).sort().join('|')!=='area|jpeg'||!Object.hasOwn(data.conditions,p.area)||
        typeof p.jpeg!=='string'||p.jpeg.length>240000||!/^_9j_[A-Za-z0-9_-]+$/.test(p.jpeg)) throw Error();
    }
    if((choices.some(el=>el.value)||photos.length) && !window.confirm('Replace the open sheet with the saved visit?')) return;
    for(const field of choices) field.value=data.conditions[field.dataset.area]||'';
    key=data.key;date.value=data.observed;kind.value=data.kind||'walkthrough';photos=images;
    if(secret) secret.value='';
    if(photoArea) photoArea.value='';
    resetLock();render();message('Loaded saved choices. Verify the observations and date before continuing.');
  }
  file.addEventListener('change',async()=>{
    const picked=file.files?.[0];file.value='';
    if(!picked||busy) return;
    busy=true;resetLock();
    try{
      if(picked.size>1300000) throw Error();
      const data=JSON.parse(await picked.text());
      if(data.format==='rankhub-visit-1'){
        if(!photoArea){message('Editing documents and full job access are required for protected visits.');return;}
        if(!crypto.subtle){message('Open this file in a secure browser to unlock photos.');return;}
        if(Object.keys(data).sort().join('|')!=='content|format|iv|salt'||data.iv.length!==16||data.salt.length!==22) throw Error();
        encrypted=data;locked.hidden=false;unlock.focus();
      }else loadSheet(data,false);
    }catch{message('Choose a valid visit JSON file up to 1.3 MB. Your open sheet is unchanged.');}
    finally{busy=false;}
  });
  find('unlock-visit').addEventListener('click',async()=>{
    if(busy||!encrypted) return;
    busy=true;
    try{
      const token=await cipher(unlock.value,decode(encrypted.salt));
      const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(encrypted.iv)},token,decode(encrypted.content));
      loadSheet(JSON.parse(new TextDecoder().decode(bytes)),true);
    }catch{find('unlock-error').textContent='Check the passphrase and file. Your open visit is unchanged.';unlock.focus();}
    finally{busy=false;}
  });
  if(review) review.addEventListener('submit',event=>{
    const payload=snapshot();
    if(!payload || !navigator.onLine){
      event.preventDefault();
      if(!navigator.onLine) message('You are offline. Save a file first and review it once connected.');
    }else review.querySelector('[name=payload]').value=payload;
  });
  newSheet();
  const resume=document.querySelector('[data-resume-visit]');
  if(resume){
    try{loadSheet(JSON.parse(resume.value),true);}catch{message('Reopen the saved visit before editing.');}
  }
})();

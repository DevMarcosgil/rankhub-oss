// Browser conversion keeps oversized photographs and embedded metadata out of the request.
(()=>{
  const form=document.querySelector('[data-invoice-reader]');
  if(!form||form.dataset.bound) return;
  form.dataset.bound='1';
  const file=form.querySelector('[data-reader-file]');
  const status=form.querySelector('[data-reader-status]');
  const button=form.querySelector('button');
  const {kind,document:source,text}=form.elements;
  let revision=0;

  async function prepare(entry){
    if(entry.type==='application/pdf'||/\.pdf$/i.test(entry.name)){
      if(entry.size>450000) throw Error('Use a PDF up to 450 KB or paste the text.');
      const bytes=new Uint8Array(await entry.arrayBuffer());
      let binary='';
      for(let i=0;i<bytes.length;i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
      return ['pdf',btoa(binary)];
    }
    if(entry.size>8000000||!['image/jpeg','image/png'].includes(entry.type))
      throw Error('Use a JPEG or PNG up to 8 MB, or a searchable PDF.');
    const image=await createImageBitmap(entry);
    try{
      const canvas=document.createElement('canvas');
      for(const limit of [1750,1400,1100,900,720,600]){
        const scale=Math.min(1,limit/Math.max(image.width,image.height));
        canvas.width=Math.round(image.width*scale);
        canvas.height=Math.round(image.height*scale);
        const ctx=canvas.getContext('2d');
        ctx.fillStyle='#fff';
        ctx.fillRect(0,0,canvas.width,canvas.height);
        ctx.drawImage(image,0,0,canvas.width,canvas.height);
        // Greyscale limits photo size without sacrificing as much text resolution.
        const frame=ctx.getImageData(0,0,canvas.width,canvas.height);
        const d=frame.data;
        for(let i=0;i<d.length;i+=4) d[i]=d[i+1]=d[i+2]=Math.round((d[i]+2*d[i+1]+d[i+2])/32)*8;
        ctx.putImageData(frame,0,0);
        const data=canvas.toDataURL('image/png').split(',')[1];
        if(data?.length<=600000) return ['png',data];
      }
      throw Error('Crop the photo to the invoice or paste the text.');
    }finally{image.close();}
  }

  form.querySelector('[data-file-tools]').hidden=false;
  file.addEventListener('change',async()=>{
    const current=++revision;
    const entry=file.files[0];
    source.value=kind.value=status.textContent='';
    button.disabled=Boolean(entry);
    text.required=!entry;
    file.setCustomValidity('');
    if(!entry) return;
    status.textContent='Preparing the file…';
    try{
      const [type,bytes]=await prepare(entry);
      if(current!==revision) return;
      kind.value=type;
      source.value=bytes;
      status.textContent='Ready to preview. Clear the file to use pasted text instead.';
    }catch(error){
      if(current!==revision) return;
      file.value='';
      text.required=true;
      status.textContent=error.name==='Error'?error.message:'Unable to read this image. Paste invoice text instead.';
    }finally{
      if(current===revision) button.disabled=false;
    }
  });
  text.required=true;
  const check=()=>file.setCustomValidity(text.value.trim()&&file.files.length?'Choose a single file or paste text.':'');
  text.addEventListener('input',check);
  file.addEventListener('change',check);
})();

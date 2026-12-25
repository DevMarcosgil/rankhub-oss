(() => {
  const copy=document.querySelector('[data-copy-invitation]');
  if(copy){
    copy.hidden=false;
    copy.addEventListener('click',async()=>{
      const box=document.querySelector('[data-application-link]');
      const message=document.querySelector('[data-copy-status]');
      try{
        await navigator.clipboard.writeText(box.value);
        message.textContent='Private link copied. Send it only to the invited applicant.';
      }catch{
        box.select();
        message.textContent='Copy the selected address using your device’s Copy command.';
      }
    });
  }

  const form=document.querySelector('[data-application-form]');
  if(!form||typeof createImageBitmap!=='function') return;
  const picker=form.querySelector('[data-application-image]');
  const message=form.querySelector('[data-file-status]');
  const field=form.elements.namedItem('image');
  form.querySelector('[data-file-label]').hidden=false;
  let generation=0;
  picker.addEventListener('change',async()=>{
    const current=++generation;
    field.value='';
    const file=picker.files[0];
    if(!file){
      message.textContent='';
      picker.setCustomValidity('');
      return;
    }
    picker.setCustomValidity('Wait for the image to finish preparing.');
    message.textContent='Preparing your image…';
    let bitmap;
    try{
      if(file.size>10*1024*1024||!['image/jpeg','image/png'].includes(file.type)) throw new Error();
      bitmap=await createImageBitmap(file);
      if(current!==generation) return;
      const canvas=document.createElement('canvas');
      const ctx=canvas.getContext('2d');
      for(const side of [1600,1200,900,700,500]){
        const scale=Math.min(1,side/Math.max(bitmap.width,bitmap.height));
        canvas.width=Math.max(1,Math.round(bitmap.width*scale));
        canvas.height=Math.max(1,Math.round(bitmap.height*scale));
        ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
        const encoded=canvas.toDataURL('image/png').split(',')[1];
        if(encoded&&encoded.length<=1000000){
          field.value=encoded;
          message.textContent='One image ready. The original file and location metadata stay on this device.';
          picker.setCustomValidity('');
          return;
        }
      }
      throw new Error();
    }catch{
      if(current!==generation) return;
      picker.value='';
      picker.setCustomValidity('');
      message.textContent='Image could not be attached. Try a smaller JPEG or PNG, or paste your letter above.';
    }finally{bitmap?.close();}
  });
})();

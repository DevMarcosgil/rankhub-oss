// Canvas strips names and original metadata. No image is sent until the form is submitted.
async function vendorImage(file){
  if(!['image/jpeg','image/png'].includes(file.type)||file.size>10000000) throw Error();
  const image=await createImageBitmap(file);
  try{
    const canvas=document.createElement('canvas');
    for(const edge of [1500,1100,850,650,480]){
      const scale=Math.min(1,edge/Math.max(image.width,image.height));
      canvas.width=Math.max(1,Math.round(image.width*scale));
      canvas.height=Math.max(1,Math.round(image.height*scale));
      canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
      const payload=canvas.toDataURL('image/png').split(',')[1];
      if(payload&&payload.length<=1000000) return payload;
    }
    throw Error();
  } finally{ image.close(); }
}
if(window.createImageBitmap) for(const form of document.querySelectorAll('[data-vendor-proof]')){
  const fields=form.querySelector('[data-files]'),state=form.querySelector('[data-image-state]');
  fields.hidden=false;
  for(const field of fields.querySelectorAll('input')){
    field.addEventListener('change',async()=>{
      const data=form.elements.namedItem(field.dataset.field);
      const file=field.files[0];
      field.setCustomValidity('');
      data.value='';
      state.textContent='';
      if(!file) return;
      field.setCustomValidity('Wait for your image to finish processing.');
      state.textContent='Preparing image…';
      try{
        const value=await vendorImage(file);
        if(field.files[0]!==file) return;
        data.value=value;
        field.setCustomValidity('');
        state.textContent='Image ready. Keep the original for your records.';
      }catch{
        if(field.files[0]!==file) return;
        state.textContent='Choose a PNG or JPEG up to 10 MB, or remove the image.';
        field.setCustomValidity(state.textContent);
      }
    });
  }
}

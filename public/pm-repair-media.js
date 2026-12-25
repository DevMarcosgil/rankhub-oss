(() => {
  const token=document.querySelector('meta[name="csrf-token"]')?.content;
  document.querySelectorAll('[data-repair-upload]').forEach(form=>{
    if(form.dataset.ready) return;
    form.dataset.ready='1';
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const status=form.querySelector('[role=status]'),button=form.querySelector('button');
      const file=form.elements.original.files[0];
      if(!file||button.disabled) return;
      if(!token){status.textContent='Reload the page before uploading.';return;}
      const video=file.type.startsWith('video/');
      if(file.size>(video?25:12)*1024*1024){status.textContent='This file is too large. Choose a smaller file.';return;}
      const body=new FormData();
      if(form.elements.stage) body.append('stage',form.elements.stage.value);
      body.append('original',file);
      button.disabled=true;
      status.textContent='Checking and saving your attachment…';
      try{
        const response=await fetch(form.action,{method:'POST',body,headers:{'x-csrf-token':token,'accept':'application/json'}});
        const result=await response.json();
        if(!response.ok||!result.id){status.textContent=result.message||'Could not save. Check the file and try again.';return;}
        const gallery=form.closest('[data-repair-evidence]');
        const link=document.createElement('a');
        const url=new URL(form.action);
        if(form.elements.stage) url.searchParams.set('file',result.id);
        else url.pathname+='/'+result.id;
        link.href=url.href;
        link.target='_blank';
        link.rel='noreferrer';
        link.textContent='View attachment';
        status.textContent=result.duplicate?'Already saved. ':'Attachment saved. ';
        status.append(link);
        form.elements.original.value='';
        if(!gallery.querySelector('figure')) gallery.querySelector('p').textContent='Refresh to see the updated gallery.';
      }catch{
        status.textContent='Could not confirm the upload. Refresh before trying again.';
      }finally{
        button.disabled=false;
      }
    });
  });
})();

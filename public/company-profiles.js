// Files are read locally for review. The preview request sends a bounded text
// field only when the owner chooses to proceed.
(() => {
  const root=document.querySelector('.profiles');
  if (!root) return;
  const form=root.querySelector('[data-cp-form]');
  if (form) {
    const metric=form.elements.metric;
    const channel=form.elements.channel;
    const update=()=>{
      const entry=metric.selectedOptions[0].dataset;
      for(const group of channel.querySelectorAll('optgroup')){
        group.hidden=group.disabled=group.dataset.platform!==entry.platform;
      }
      const active=channel.querySelector('optgroup:not([disabled])');
      if(channel.selectedOptions[0]?.parentElement!==active) {
        channel.selectedIndex=active.querySelector('option').index;
      }
      const states=JSON.parse(entry.options);
      const field=document.createElement(states.length?'select':'input');
      field.name='value';
      field.required=true;
      if(states.length){
        field.add(new Option('Choose a value',''));
        for(const state of states) field.add(new Option(state,state));
      }else{
        field.type='number';
        field.min='0';
        field.max=entry.max;
        field.step=entry.step;
      }
      form.elements.value.replaceWith(field);
      form.querySelector('[data-cp-unit]').textContent=entry.unit?'· '+entry.unit:'';
      const registry=entry.platform==='registry';
      form.querySelector('[data-cp-registry]').hidden=!registry;
      form.elements.recordRef.disabled=!registry;
      const expires=metric.value==='license';
      form.querySelector('[data-cp-expiry]').hidden=!expires;
      form.elements.expiresOn.disabled=!expires;
      const licensed=entry.platform==='bbb';
      form.querySelector('[data-cp-bbb]').open=licensed;
      form.elements.permission.required=form.elements.rights.required=licensed;
    };
    metric.addEventListener('change',update);
    update();
  }
  for(const picker of root.querySelectorAll('[data-cp-file]')) {
    picker.closest('label').hidden=false;
    const target=picker.form.elements.csv;
    const status=picker.form.querySelector('[data-cp-file-status]');
    const submit=picker.form.querySelector('button');
    let token=0;
    picker.addEventListener('change',async()=>{
      const file=picker.files[0], key=++token;
      target.value='';
      if(!file) return;
      submit.disabled=true;
      try{
        if(file.size>60000) throw new Error();
        const content=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
        if(key!==token) return;
        if(!content.trim()||content.includes('\0')) throw new Error();
        target.value=content;
        status.textContent='Loaded locally. Verify the rows before previewing.';
      }catch{
        if(key===token) status.textContent='Choose UTF-8 CSV text up to 60 KB.';
      }finally{
        if(key===token) submit.disabled=false;
      }
    });
  }
  function openPanel(){
    const node=document.getElementById(location.hash.slice(1));
    if(node?.matches('.profiles details')){
      node.open=true;
      node.scrollIntoView({block:'start'});
    }
  }
  window.addEventListener('hashchange',openPanel);
  openPanel();
})();

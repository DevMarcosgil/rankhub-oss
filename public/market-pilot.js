(()=>{
  const root=document.querySelector('#pilot.mp');
  if(!root)return;
  const alert=root.querySelector('[role=alert]');
  if(alert)alert.focus();
  // Each editor is a separate POST. Never submit another week or close the
  // experiment with edits pending in a form that wouldn't be sent.
  const editors=[...root.querySelectorAll('form[data-editor]')];
  if(editors.length){
    const status=root.querySelector('[data-pilot-status]');
    const fields=new Map(editors.map(form=>[form,Object.entries(JSON.parse(form.dataset.saved))
      .map(([name,saved])=>({field:form.elements.namedItem(name),saved}))]));
    const dirty=form=>fields.get(form).some(({field,saved})=>field.validity.badInput||
      (field.type==='checkbox'?field.checked:field.value)!==saved);
    let active;
    function warn(e){
      e.preventDefault();
      e.returnValue=true;
    }
    function review(form){
      const week=form.closest('details');
      if(week)week.open=true;
      fields.get(form)[0].field.focus();
    }
    function sync(){
      const next=editors.find(dirty);
      if(next)window.addEventListener('beforeunload',warn);
      else window.removeEventListener('beforeunload',warn);
      if(next===active)return;
      active=next;
      const label=active?.dataset.editor;
      const message=active?'Save or revert your changes to '+label+' before editing another section.':'All sections available.';
      status.textContent=message;
      for(const form of editors){
        const locked=!!active&&form!==active;
        if(locked)form.elements.confirm.checked=false;
        for(const control of form.querySelectorAll('input:not([type=hidden]),select,button[type=submit]')){
          control.disabled=locked;
        }
        const note=form.querySelector('.mp-edits');
        note.hidden=!active;
        if(!active)continue;
        note.querySelector('[data-pilot-message]').textContent=message;
        note.querySelector('[data-pilot-action]').textContent=locked?'Return to '+label:'Revert '+label;
      }
    }
    for(const form of editors){
      form.addEventListener('input',sync);
      form.addEventListener('change',sync);
      form.addEventListener('submit',event=>{
        sync();
        if(active&&active!==form){
          event.preventDefault();
          review(active);
          return;
        }
        // Native validation has passed. Suppress the warning for this save.
        queueMicrotask(()=>{if(!event.defaultPrevented)window.removeEventListener('beforeunload',warn);});
      });
      form.querySelector('[data-pilot-action]').addEventListener('click',()=>{
        if(!active)return;
        if(active!==form)return review(active);
        // A rejected POST displays the invalid draft. Revert to the server's
        // saved figures, which can differ from the form's initial values.
        for(const {field,saved} of fields.get(form)){
          if(field.type==='checkbox')field.checked=saved;
          else field.value=saved;
        }
        form.elements.confirm.checked=false;
        sync();
        review(form);
      });
    }
    for(const link of root.querySelectorAll('a[href^="#pilot-week-"]')){
      link.addEventListener('click',()=>{document.getElementById(link.hash.slice(1)).open=true;});
    }
    window.addEventListener('pageshow',sync);
    sync();
  }
  const form=root.querySelector('#pilot-start');
  if(!form)return;
  const {baseline,target,startDay}=form.elements;
  const note=root.querySelector('[data-baseline-note]');
  const day=(ms,offset)=>new Date(ms+86400000*offset).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
  function update(){
    const unit=form.querySelector('[name="idea"]:checked')?.dataset.unit||'results';
    const ms=startDay.valueAsNumber;
    target.min=baseline.validity.valid?String(baseline.valueAsNumber+1):'1';
    note.textContent=Number.isFinite(ms)?
      'Count '+unit+' from '+day(ms,-30)+' through '+day(ms,-1)+'. Your test runs through '+day(ms,29)+' UTC.':
      'Choose a start date to see the baseline period.';
  }
  form.addEventListener('input',update);
  update();
})();

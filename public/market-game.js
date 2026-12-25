(() => {
  const root=document.querySelector('.pl.mg');
  if(!root)return;
  const copy=root.querySelector('[data-copy]');
  copy?.addEventListener('click',async()=>{
    const area=root.querySelector('[data-brief]');
    const status=root.querySelector('[data-copy-status]');
    try{
      await navigator.clipboard.writeText(area.value);
      status.textContent='Copied. Review before sharing.';
    }catch{
      area.focus();
      area.select();
      status.textContent='Brief selected. Use your device’s copy command.';
    }
  });
  const orders=root.querySelector('#orders');
  const forecast=root.querySelector('[data-forecast]');
  const comparison=root.querySelector('#market-comparison, #market-hiring, #market-strategy, #market-channels, #market-opportunities');
  if(comparison && orders){
    const notice=orders.querySelector('[data-draft-notice]');
    let updating=false;
    const show=message=>{notice.textContent=message;notice.hidden=false;};
    const stale=()=>{
      if(updating)return;
      show('Draft changed. Run the simulation again to update the results below.');
      const staleNote=comparison.querySelector('[data-hiring-stale], [data-strategy-stale], [data-channels-stale], [data-opportunities-stale]');
      if(staleNote)staleNote.hidden=false;
    };
    orders.addEventListener('input',stale);
    orders.addEventListener('change',stale);
    for(const button of comparison.querySelectorAll('[data-target-area]')){
      button.hidden=false;
      button.addEventListener('click',()=>{
        const target=orders.elements.namedItem('area');
        target.value=button.dataset.targetArea;
        target.dispatchEvent(new Event('change',{bubbles:true}));
        show('Target area updated. Review the draft before playing the month.');
        target.focus({preventScroll:true});
        orders.scrollIntoView({block:'start'});
      });
    }
    for(const button of comparison.querySelectorAll('[data-plan-order]')){
      button.hidden=false;
      button.addEventListener('click',()=>{
        const order=JSON.parse(button.dataset.planOrder);
        updating=true;
        for(const key of ['area','focus','difficulty','price','ads','prospect','seo','hire','train','vans','stock']){
          const field=orders.elements.namedItem(key);
          if(field)field.value=String(order[key]);
        }
        const target=orders.elements.namedItem('area');
        target.dispatchEvent(new Event('change',{bubbles:true}));
        updating=false;
        show('Plan loaded for review. Your campaign has not advanced.');
        target.focus({preventScroll:true});
        orders.scrollIntoView({block:'start'});
      });
    }
  }
  if(forecast) {
    const invalidate=()=>{forecast.hidden=true;};
    orders.addEventListener('input',invalidate);
    orders.addEventListener('change',invalidate);
  }
  root.querySelectorAll('.mg-plot a, .mg-milestones a[href^="#month-"]').forEach(a=>a.addEventListener('click',()=>{
    const row=document.getElementById(a.hash.slice(1));
    if(row)row.open=true;
  }));
  const alert=root.querySelector('[role=alert]');
  if(alert){alert.tabIndex=-1;alert.focus();}
  if(!alert && comparison)comparison.focus();
  else if(!alert && forecast)forecast.scrollIntoView({block:'center'});
})();

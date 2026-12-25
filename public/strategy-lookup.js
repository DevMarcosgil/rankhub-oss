(function(){
  'use strict';
  const root=document.getElementById('move-library');
  if(!root) return;
  const items=[...root.querySelectorAll('a[data-task]')];
  const filter=root.querySelector('[type=search]');
  const state=root.querySelector('select');
  const update=()=>{
    let n=0;
    const words=filter.value.trim().toLowerCase().split(/\s+/);
    for(const item of items){
      const content=(item.textContent+' '+item.dataset.task).toLowerCase();
      item.hidden=(state.value!==''&&item.dataset.state!==state.value)||!words.every(w=>content.includes(w));
      if(!item.hidden)n++;
    }
    root.querySelector('output').textContent=n+' of '+items.length+' moves';
  };
  filter.addEventListener('input',update);
  state.addEventListener('change',update);
  update();
})();

// Native scroll snap supports touch and trackpads. Buttons and arrow keys
// provide the same destinations without a gesture.
(()=>{
  const root=document.querySelector('[data-home-screens]');
  if(!root)return;
  const $=q=>root.querySelector(q);
  const all=q=>[...root.querySelectorAll(q)];
  const track=$('.hs-track'), pages=all('.hs-page'), buttons=all('[data-screen]');
  const key='rh.home.v1.'+root.dataset.homeScreens;
  const dialog=$('dialog'), pins=$('.hs-pins'), input=$('input'), select=$('select');
  const options=new Map(all('[data-widget]').map(el=>[el.dataset.widget,el]));
  const initial=['next-visit','missed-calls','invoice-review','local-reach','estimates','market-turn'].filter(id=>options.has(id));
  const defaults=initial.length ? initial : [...options.keys()].slice(0,4);
  let selected=defaults.slice(),index=0,frame=0,local=true;
  try{
    const saved=JSON.parse(localStorage.getItem(key));
    if(Array.isArray(saved))selected=[...new Set(saved.filter(id=>options.has(id)))].slice(0,8);
  }catch{local=false;}
  function save(){
    try{localStorage.setItem(key,JSON.stringify(selected));}catch{local=false;}
  }
  function measure(){
    track.style.height=Math.ceil(pages[index].getBoundingClientRect().height)+'px';
  }
  const hashFor=['#apps','#widgets','#games'];
  const landing=()=>Math.max(0,hashFor.slice(0,pages.length).indexOf(location.hash));
  let started=false;
  function update(i){
    if(started && index!==i){
      try{history.replaceState(history.state,'',hashFor[i]);}catch{}
    }
    index=i;
    requestSnapshots();
    for(const button of buttons)button.setAttribute('aria-pressed',String(Number(button.dataset.screen)===i));
    for(const [n,page] of pages.entries())page.inert=n!==i;
    $('.hs-status').textContent=pages[i].getAttribute('aria-label')+' · '+(i+1)+' of '+pages.length;
    measure();
  }
  function go(i,instant=false){
    if(i<0||i>=pages.length)return;
    update(i);
    const behavior=instant||matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth';
    track.scrollTo({left:i*track.clientWidth,behavior});
  }
  for(const button of buttons)button.addEventListener('click',()=>go(Number(button.dataset.screen)));
  root.addEventListener('keydown',e=>{
    if(dialog.open||e.altKey||e.ctrlKey||e.metaKey)return;
    const next=({ArrowRight:index+1,ArrowLeft:index-1,Home:0,End:pages.length-1})[e.key];
    if(!Number.isInteger(next))return;
    e.preventDefault();
    if(next>=0&&next<pages.length){
      buttons[next].focus({preventScroll:true});
      go(next);
    }
  });
  track.addEventListener('scroll',()=>{
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
      const i=Math.max(0,Math.min(pages.length-1,Math.round(track.scrollLeft/track.clientWidth)));
      if(pages[i]&&i!==index)update(i);
    });
  },{passive:true});
  if('ResizeObserver' in window){
    const observer=new ResizeObserver(measure);
    pages.forEach(el=>observer.observe(el));
  }
  window.addEventListener('resize',()=>go(index,true));
  const refresh=$('[data-refresh]'), arrange=$('[data-arrange]'), summary=$('.hs-summary');
  let arranging=false, timer, pending, checked=0, displayed='', cards={};
  const idsForRead=()=>selected.filter(id=>options.get(id).dataset.group!=='games').sort().join(',');
  function requestSnapshots(force=false){
    clearTimeout(timer);
    const ids=idsForRead();
    const enabled=!!root.dataset.snapshots && !!ids;
    refresh.hidden=!enabled;
    if(ids!==displayed||force){
      pending?.abort();
      pending=null;
      refresh.disabled=false;
      checked=0;
      cards={};
      displayed=ids;
      summary.textContent='';
      renderPins();
    }
    if(!enabled || index!==1 || dialog.open || pending || Date.now()-checked<60000)return;
    // Swiping across Widgets to Games should not run business reports.
    timer=setTimeout(()=>readPins(ids),force?0:260);
  }
  async function readPins(ids){
    const controller=pending=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),12000);
    refresh.disabled=true;
    summary.textContent='Checking your widgets…';
    try{
      const res=await fetch(root.dataset.snapshots+'?'+new URLSearchParams({ids}),{
        cache:'no-store',mode:'same-origin',signal:controller.signal,
      });
      if(!res.ok)throw new Error();
      const data=await res.json();
      if(pending!==controller)return;
      const time=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'}).format(new Date(data.asOf));
      const missing=data.unavailable.length;
      cards=data.widgets;
      checked=Date.now();
      summary.textContent='Checked '+time+(missing?' · '+missing+' shortcut'+(missing===1?'':'s')+' only':'');
    }catch{
      if(pending!==controller)return;
      checked=0;
      cards={};
      summary.textContent='Couldn’t refresh. You can still open each tool.';
    }finally{
      clearTimeout(timeout);
      if(pending===controller){
        pending=null;
        refresh.disabled=false;
        paintValues();
      }
    }
  }
  function paintValues(){
    for(const link of all('[data-pinned]')){
      const id=link.dataset.pinned, card=cards[id];
      link.querySelector('.hs-number')?.remove();
      const detail=link.querySelector('small');
      detail.textContent=card?.detail||options.get(id).querySelector('small').textContent;
      if(card){
        const value=document.createElement('span');
        value.className='hs-number';
        value.textContent=card.value;
        detail.before(value);
      }
    }
    measure();
  }
  function renderPins(){
    const children=[];
    if(selected.length<2)arranging=false;
    arrange.hidden=selected.length<2;
    arrange.setAttribute('aria-pressed',String(arranging));
    arrange.textContent=arranging?'Done arranging':'Arrange';
    $('.hs-tools').hidden=!selected.length;
    for(const [n,id] of selected.entries()){
      const link=options.get(id).querySelector('a').cloneNode(true);
      link.dataset.pinned=id;
      if(!arranging){children.push(link);continue;}
      const panel=document.createElement('div'), bar=document.createElement('div');
      panel.className='hs-reorder';
      panel.append(link,bar);
      for(const delta of [-1,1]){
        const button=document.createElement('button'), to=n+delta;
        const label=delta<0?'Earlier':'Later';
        button.type='button';
        button.textContent=label;
        button.setAttribute('aria-label','Move '+link.querySelector('strong').textContent+' '+label.toLowerCase());
        button.disabled=to<0||to>=selected.length;
        button.addEventListener('click',()=>{
          [selected[n],selected[to]]=[selected[to],selected[n]];
          save();renderPins();
          const moves=pins.children[to].querySelectorAll('button');
          const next=moves[delta<0?0:1];
          (next.disabled?moves[delta<0?1:0]:next).focus();
        });
        bar.append(button);
      }
      children.push(panel);
    }
    pins.replaceChildren(...children);
    $('.hs-empty').hidden=selected.length>0;
    paintValues();
  }
  refresh.addEventListener('click',()=>requestSnapshots(true));
  arrange.addEventListener('click',()=>{arranging=!arranging;renderPins();});
  dialog.addEventListener('close',()=>requestSnapshots());
  function filter(){
    const words=input.value.trim().toLowerCase().split(/\s+/);
    let count=0;
    for(const [id,el] of options){
      const pinned=selected.includes(id);
      const button=el.querySelector('button');
      const content=el.querySelector('a').textContent.toLowerCase();
      el.hidden=(select.value && el.dataset.group!==select.value)||!words.every(w=>content.includes(w));
      if(!el.hidden)count++;
      button.textContent=pinned?'Unpin':'Pin';
      button.setAttribute('aria-pressed',String(pinned));
      button.setAttribute('aria-label',button.textContent+' '+el.querySelector('strong').textContent);
      button.disabled=!pinned&&selected.length>=8;
    }
    $('.hs-count').textContent=(count?count+' matches':'No matches')+' · '+selected.length+'/8 pinned'+
      (selected.length===8?' · Unpin one to add more':'')+(local?'':' · This visit only');
  }
  for(const [id,el] of options)el.querySelector('button').addEventListener('click',()=>{
    if(selected.includes(id))selected=selected.filter(i=>i!==id);
    else if(selected.length<8)selected.push(id);
    save();requestSnapshots();renderPins();filter();
  });
  $('input').addEventListener('input',filter);
  select.addEventListener('change',filter);
  $('[data-reset]').addEventListener('click',()=>{
    selected=defaults.slice();save();requestSnapshots();renderPins();filter();
  });
  if(typeof dialog.showModal==='function'){
    for(const b of all('[data-pick]')){
      b.hidden=false;
      b.addEventListener('click',()=>{
        clearTimeout(timer);
        input.value=select.value='';filter();
        dialog.showModal();dialog.scrollTop=0;
        input.focus({preventScroll:true});
      });
    }
    $('[data-done]').addEventListener('click',()=>{
      dialog.close();go(1,true);buttons[1].focus({preventScroll:true});
    });
  }
  $('.hs-controls').hidden=$('.hs-pagination').hidden=false;
  renderPins();
  go(landing(),true);
  started=true;
  window.addEventListener('hashchange',()=>go(landing(),true));
  window.addEventListener('pageshow',e=>{if(e.persisted)requestSnapshots(true);});
})();

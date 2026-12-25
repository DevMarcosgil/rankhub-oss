(async function(){
  'use strict';
  const root=document.getElementById('sales-board');
  if(!root) return;
  // Recheck license and session if a browser restores an old tab from memory.
  window.addEventListener('pageshow',e=>{if(e.persisted) location.reload();});
  const $=q=>root.querySelector(q);
  const all=q=>[...root.querySelectorAll(q)];
  const areas=JSON.parse($('#sales-data').textContent);
  const filter=$('#sale-name');
  const output=$('#tr-evidence');
  let metric='closed',map;
  const credits=['listLeaders','buyLeaders','listOffices','buyOffices'];
  const measure=()=>all('[data-measure]').find(b=>b.dataset.measure===metric)?.textContent;
  const record=a=>a[metric].find(r=>!filter.value||r.name===filter.value);
  const office=a=>metric==='buyerShare'?a.competition?.buyer:a.competition?.listing;
  const annualOffice=()=>['listingShare','buyerShare','listingHHI'].includes(metric);
  const value=a=>annualOffice()?(metric==='listingHHI'?office(a)?.hhi:office(a)?.topPct)??null:credits.includes(metric)?record(a)?.count??null:metric==='opportunity'?
    (a.opportunity?1:a.turnoverPct!=null&&a.supplyMonths!=null?0:null):a[metric];
  function label(a) {
    const v=value(a);
    if(v==null) return '—';
    if(metric==='listingHHI') return String(v);
    if(annualOffice() || metric==='turnoverPct') return v+'%';
    if(metric==='opportunity') return v?'★':'·';
    if(v>=1000) return Math.round(v/100)/10+'k';
    return String(v);
  }
  function explain(a){
    const v=value(a);
    if(annualOffice()){
      const side=office(a);
      return a.name+' · '+measure()+' · '+(v==null?'Insufficient attributed closings':label(a)+' · '+side.leaders[0].name+' leads · '+side.named+' named sides over 12 months');
    }
    if(credits.includes(metric)){
      const entry=record(a);
      return a.name+' · '+measure()+' · '+(entry?entry.name+' credited on '+entry.count+' of '+a.closed+' closings':'No named match among the top five');
    }
    return a.name+' · '+measure()+' · '+(v==null?'Unknown':metric==='opportunity'?a.next[0]:v+(metric==='turnoverPct'?'%':metric==='supplyMonths'?' months':''));
  }
  function select(id,refocus=false) {
    const chosen=Number(id);
    $('#sale-area').value=String(chosen);
    for(const e of all('[data-sales-area]')) e.hidden=Number(e.dataset.salesArea)!==chosen;
    const area=areas.find(a=>a.id===chosen);
    if(output) output.textContent=area?explain(area):'No area center for this market. See the figures in the selected market panel.';
    for(const c of all('.tm-chip')) c.setAttribute('aria-pressed',String(c.dataset.tmKey==='a:'+chosen));
    if(refocus && matchMedia('(max-width:900px)').matches)
      root.querySelector('aside').scrollIntoView({block:'start'});
  }
  $('#sale-area')?.addEventListener('change',e=>select(e.target.value));
  for(const b of all('[data-sales-row]')) b.addEventListener('click',()=>select(b.dataset.salesRow,true));
  if(!areas.length){
    for(const b of all('[data-show]')) b.disabled=true;
    return;
  }
  function render(){
    if(!map) return;
    const maximum=areas.reduce((m,a)=>Math.max(m,value(a)||0),1);
    const points=areas.map(a=>{
      const v=value(a);
      const weight=v===null?0:v/maximum;
      return {lat:a.lat,lon:a.lon,id:a.id,title:explain(a),label:label(a),
        color:v==null?'#8babbf':weight>=.67?'#2df2bc':weight>=.34?'#ffc15a':'#72b9ff',weight};
    });
    const active=Number($('#sale-area').value);
    const labels=points.map((p,i)=>({...p,name:areas[i].name,pointOnly:true,radiusKm:0,
      label:credits.includes(metric)?record(areas[i])?.name||'No match':measure()+' · '+p.label}))
      .sort((a,b)=>Number(b.id===active)-Number(a.id===active)).slice(0,35);
    map.render({areas:labels,points,selected:active});
    $('#sales-legend').textContent=annualOffice()?'Higher values indicate more concentrated office activity over 12 months. Mint ≥ 67% of displayed maximum · Gold ≥ 34% · Blue < 34% · — insufficient evidence':
      metric==='opportunity'?'★ Review this area · Dot = threshold unmet · — incomplete evidence':
      'Mint ≥ 67% of visible maximum · Gold ≥ 34% · Blue < 34% · — missing or outside the top five';
    select($('#sale-area').value);
  }
  function setLayer(key,name=''){
    metric=key;
    const ranked=credits.includes(key);
    $('#sale-filter').hidden=!ranked;
    if(ranked){
      filter.replaceChildren(new Option('Top name in each market',''));
      for(const n of [...new Set(areas.flatMap(a=>a[key].map(r=>r.name)))].sort()) filter.add(new Option(n,n));
      if(name) filter.value=name;
    }
    for(const b of all('[data-measure]')) b.setAttribute('aria-pressed',String(metric===b.dataset.measure));
    render();
  }
  for(const b of all('[data-measure]')) b.addEventListener('click',()=>setLayer(b.dataset.measure));
  for(const b of all('[data-show]')) b.addEventListener('click',()=>{
    if(!areas.some(a=>a[b.dataset.show].some(entry=>entry.name===b.dataset.credit))) {
      output.textContent='This credit has no mapped area center.';
      output.scrollIntoView({block:'nearest'});
      return;
    }
    setLayer(b.dataset.show,b.dataset.credit);
    $('#sale-filter').scrollIntoView({block:'nearest'});
  });
  filter.addEventListener('change',render);
  $('#sale-fit').addEventListener('click',()=>map?.fit());
  $('#sale-streets').checked=false;
  $('#sale-streets').addEventListener('change',e=>map?.streets(e.target.checked));
  try {
    map=await window.RankHubMap($('#tr-geo'),{onPoint:p=>select(p.id),onSelect:id=>select(id)});
    render();
  } catch {
    $('#tr-geo').textContent='Map unavailable. Compare markets in the table.';
    $('#sale-streets').disabled=true;
  }
})();

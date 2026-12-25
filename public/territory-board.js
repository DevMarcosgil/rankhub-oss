(async function(){
  'use strict';
  const root=document.querySelector('#territory');
  if(!root) return;
  const $=q=>root.querySelector(q);
  const all=q=>[...root.querySelectorAll(q)];
  const data=JSON.parse($('#territory-model').textContent);
  const green='#2df2bc',amber='#ffc15a',orange='#ff8f4c',gray='#8babbf',blue='#72b9ff';
  const params=new URLSearchParams(location.search);
  const company=$('#tr-company');
  for(const c of new Set([...data.companies.permits,...data.companies.offices].map(f=>f.domain))) company.add(new Option(c,c));
  if(params.get('domain')) company.value=params.get('domain');
  const palette={unknown:gray,scout:blue,contested:amber,lead:green,cross:green};
  const areas=data.areas.map(a=>({...a,color:palette[a.tier]}));
  let selected=data.active,layer=['permits','offices','movement','close','rivals','rank','jobs'].includes(params.get('layer'))?params.get('layer'):'cross',map;
  const form=$('#new-area');
  const info=$('#tr-evidence');
  const rivalPicker=$('#tr-rival');
  const byName=r=>JSON.stringify([r.name,r.domain]);
  const rivals=new Map();
  for(const p of data.points) for(const s of p.samples) for(const r of s.rivals) {
    const key=byName(r);
    const item=rivals.get(key)||{name:r.name+(r.domain?' · '+r.domain:''),count:0};
    item.count++;
    rivals.set(key,item);
  }
  rivalPicker.add(new Option('All rivals',''));
  for(const [key,r] of [...rivals].sort((a,b)=>b[1].count-a[1].count)) rivalPicker.add(new Option(r.name,key));
  function pin(p) {
    form.open=true;
    $('#new-area [name=lat]').value=p.lat.toFixed(6);
    $('#new-area [name=lon]').value=p.lon.toFixed(6);
    if(p.name) $('#new-area [name=name]').value=p.name;
    if(p.radiusKm) $('#new-area [name=radiusKm]').value=Math.min(250,Math.max(0.5,p.radiusKm));
    form.scrollIntoView({block:'nearest'});
    $('#new-area [name=name]').focus({preventScroll:true});
  }
  $('#open-area').addEventListener('click',()=>{form.open=true;});
  $('#tr-center')?.addEventListener('change',e=>{
    const p=data.suggestions[e.target.value];
    if(p) pin(p);
  });
  function legend(items) {
    const box=$('#tr-legend');
    box.replaceChildren();
    for(const [color,title] of items) {
      const item=document.createElement('span');
      const dot=document.createElement('b');
      dot.textContent='⬡ ';
      dot.style.color=color;
      item.append(dot,title);
      box.append(item);
    }
  }
  function companyPoints(){
    const grouped=new Map();
    for(const r of data.companies[layer]){
      if(company.value&&r.domain!==company.value) continue;
      const key=[r.lat,r.lon].join(',');
      const p=grouped.get(key)||{lat:r.lat,lon:r.lon,entries:[],count:0};
      p.count+=r.count||1;
      p.entries.push(r);
      grouped.set(key,p);
    }
    const unit=layer==='permits'?'permit matches':'office observations';
    const result=[...grouped.values()];
    const max=Math.max(1,...result.map(p=>p.count));
    legend([[orange,'Higher count'],[blue,'Lower count'],[gray,'Area centers · '+unit]]);
    return result.map(p=>({...p,label:String(p.count),color:p.count>=max*.66?orange:blue,weight:p.count/max,
      title:(p.entries[0].zone||p.entries[0].value)+' · '+p.count+' '+unit}));
  }
  const stateLabels={
    taken:[green,'↑','You gained first'],lost:[orange,'↓','You lost first'],
    defended:[blue,'◆','You held first'],held:['#9385ed','•','Rival held first'],
    changed:[amber,'↔','Rival changed'],mixed:['#ff9ddb','±','Gains and losses'],
    new:[gray,'+','New comparison'],unknown:[gray,'?','Unclear leader']
  };
  function movementPoints(){
    const close=layer==='close';
    legend(close?[[amber,'Your rank 2 or 3 behind a known leader'],[gray,'No such result']]:
      Object.values(stateLabels).map(([c,l,t])=>[c,l+' '+t]));
    return data.movement.map(p=>{
      const [c,l,t]=stateLabels[p.state];
      const title=p.lat+', '+p.lon+' · '+(close?p.close+' close searches':t)+' · '+p.entries.length+' measurements';
      return {lat:p.lat,lon:p.lon,changes:p.entries,title,label:close?String(p.close):l,
        color:close?p.close?amber:gray:c,weight:close?p.close/p.entries.length:['lost','mixed','taken'].includes(p.state)?1:.35};
    });
  }
  function points(){
    if(layer==='movement'||layer==='close') return movementPoints();
    if(layer==='offices'||layer==='permits') return companyPoints();
    if(layer==='jobs'){
      legend([[blue,'Completed jobs per approximate location'],[green,'3 or more']]);
      return (data.jobs||[]).map(j=>({...j,title:j.count+' completed · approximate center '+j.lat+', '+j.lon,
        color:j.count>=3?green:blue,label:String(j.count),weight:Math.min(1,j.count/5)}));
    }
    if(layer==='rivals') legend([[orange,'Best rival ranks first'],[amber,'Ranks 2–3'],[blue,'Ranks 4+'],[gray,'Not observed']]);
    if(layer==='cross') legend([[green,'First across 2+ searches'],[amber,'One first or top three'],[orange,'Rival leads'],[gray,'Unknown']]);
    if(layer==='rank') legend([[green,'Best rank 1'],[amber,'2–3'],[orange,'4+'],[gray,'Outside results']]);
    return data.points.map(p=>{
      const samples=p.samples;
      const first=samples.filter(s=>s.ours===1).length;
      const top=samples.filter(s=>s.ours>0&&s.ours<=3).length;
      const rivals=samples.flatMap(s=>s.rivals).filter(r=>!rivalPicker.value||rivalPicker.value===byName(r));
      const ours=Math.min(...samples.map(s=>s.ours||Infinity));
      const rank=layer==='rivals'?Math.min(...rivals.map(r=>r.position)):ours;
      const cross=layer==='cross';
      const label=cross?first+'/'+samples.length:rank<Infinity?'#'+rank:'—';
      const color=cross?(first>=2?green:top?amber:samples.some(s=>s.rivals.some(r=>r.position===1))?orange:gray):
        rank===Infinity?gray:rank===1?(layer==='rivals'?orange:green):rank<=3?amber:layer==='rank'?orange:blue;
      const title=p.lat+', '+p.lon+' · '+(cross?label+' ranked first':layer==='rank'?'Our best '+label:'Best rival '+label);
      return {...p,title,label,color,weight:cross ? .25+.75*first/samples.length : rank===Infinity ? .1 : Math.max(.2,1/rank)};
    });
  }
  function showPoint(p){
    const title=document.createElement('strong');
    title.textContent=p.title;
    info.replaceChildren(title);
    for(const change of p.changes||[]){
      const row=document.createElement('div');
      row.textContent=change.term+' · '+(change.prior||'Unknown')+' → '+(change.current||'Unknown')+
        ' · '+stateLabels[change.state][2]+' · You '+(change.position?'#'+change.position:'outside results');
      info.append(row);
    }
    for(const r of p.entries||[]){
      const row=document.createElement('div');
      const link=document.createElement('a');
      link.href='/ros/grow/companies?project='+encodeURIComponent(params.get('project'))+'&domain='+encodeURIComponent(r.domain);
      link.textContent=r.domain;
      row.append(link,' · '+r.label+' · '+r.value+' · '+r.observedOn);
      info.append(row);
    }
    for(const s of p.samples||[]){
      const row=document.createElement('div');
      row.textContent=s.day+' · '+s.keyword+' · You '+(s.ours?'#'+s.ours:'outside results');
      const matches=s.rivals.filter(r=>layer!=='rivals'||!rivalPicker.value||byName(r)===rivalPicker.value);
      if(matches.length) row.append(' · '+matches.slice(0,4).map(r=>r.name+' #'+r.position).join(' · '));
      info.append(row);
    }
    const add=document.createElement('button');
    add.type='button';
    add.textContent='Start a territory here';
    add.onclick=()=>pin(p);
    info.append(add);
  }
  for(const link of all('[data-move]')) link.addEventListener('click',()=>{
    layer=link.dataset.move;
    update();
    map?.fit();
    $('#tr-geo').scrollIntoView({block:'center'});
  });
  function update(){
    const companyView=layer==='permits'||layer==='offices';
    $('#tr-company-filter').hidden=!companyView;
    $('#tr-choose-rival').hidden=layer!=='rivals';
    for(const b of all('[data-layer]')) b.setAttribute('aria-pressed',String(b.dataset.layer===layer));
    const pointData=points();
    map?.render({areas:companyView&&pointData.length?[]:areas,points:pointData,selected});
    info.textContent=pointData.length?'Select a measurement for details or open space to place a territory.':'No measurements for this layer. Select open space to place a territory.';
  }
  company.addEventListener('change',()=>{update();map?.fit();});
  function choose(id) {
    selected=Number(id);
    $('#tr-area').value=String(selected);
    for(const panel of all('[data-area]')) panel.hidden=Number(panel.dataset.area)!==selected;
    update();
    map?.fit(selected);
    const u=new URL(location.href);
    u.searchParams.set('area',String(selected));
    u.searchParams.delete('saved');
    history.replaceState(null,'',u);
  }
  $('#tr-area').addEventListener('change',e=>choose(e.target.value));
  for(const b of all('[data-layer]')) b.addEventListener('click',()=>{layer=b.dataset.layer;update();map?.fit();});
  for(const b of all('[data-rival]')) b.addEventListener('click',()=>{
    rivalPicker.value=b.dataset.rival;
    layer='rivals';
    update();
    map?.fit(selected);
    $('#tr-choose-rival').scrollIntoView({block:'nearest'});
  });
  rivalPicker.addEventListener('change',update);
  $('#tr-fit').addEventListener('click',()=>map?.fit());
  $('#tr-streets').checked=false;
  $('#tr-streets').addEventListener('change',e=>map?.streets(e.target.checked));
  try {
    map=await window.RankHubMap($('#tr-geo'),{onSelect:choose,onPin:pin,onPoint:showPoint});
    update();
    if(!['permits','offices'].includes(layer) && selected && new URLSearchParams(location.search).has('area')) map.fit(selected);
  } catch {
    $('#tr-geo').textContent='Map unavailable. Use the point list and the territory selector below.';
    $('#tr-streets').disabled=true;
  }
})();

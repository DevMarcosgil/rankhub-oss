// Simulations never request external tiles. RankHubMap's default mode uses
// the same-origin county atlas, with a local projection if WebGL is absent.
(() => {
  'use strict';
  const root = document.querySelector('#market-board');
  if (!root) return;
  const all = q => [...root.querySelectorAll(q)];
  const get = q => root.querySelector(q);
  const field = document.querySelector('select#market-area');
  const locations = all('[data-mb-area]');
  const articles = all('[data-mb-info]');
  const modes = all('[data-mb-mode]');
  const layers = all('[data-mb-layer]');
  const geo = get('[data-mb-geo]');
  const order = get('[data-mb-order]');
  const caption = get('[data-mb-caption]');
  if (!locations.length) return;
  const located = locations.filter(b => b.hasAttribute('data-lat'));
  const max = Math.max(...locations.map(b => Number(b.dataset.demand)));
  const min = Math.min(...locations.map(b => Number(b.dataset.demand)));
  const legends = {
    share: {lead:'Ahead', tie:'Tied', behind:'Behind', quiet:'No sales'},
    demand: min === max ? {water:'Same demand'} : {lead:'Highest', water:'Between', quiet:'Lowest'},
    pressure: {lead:'0–33', water:'34–66', behind:'67–100'},
  };
  const colors = {lead:'#67f0bc', tie:'#ffd87f', behind:'#ffa089', water:'#81dfff', quiet:'#c1b8fd'};
  const pressed = (button,value) => button.setAttribute('aria-pressed', String(value));
  const current = locations.find(b => b.getAttribute('aria-pressed') === 'true');
  let selected = Number(current?.dataset.mbArea || 0);
  let map, mode = 'plan', layer = locations.some(b => b.dataset.share !== '') ? 'share' : 'demand';

  function tone({dataset:d}) {
    if (layer === 'share') return d.rank;
    if (layer === 'movement') return d.gain;
    if (layer === 'pressure') return d.pressure > 66 ? 'behind' : d.pressure > 33 ? 'water' : 'lead';
    return min === max ? 'water' : Number(d.demand) === max ? 'lead' : Number(d.demand) === min ? 'quiet' : 'water';
  }
  function paint() {
    if (!map || mode !== 'geo') return;
    const button = locations[selected];
    const strip = button.parentElement;
    strip.scrollLeft = button.offsetLeft - (strip.clientWidth - button.offsetWidth) / 2;
    const areas = located.map(button => {
      const d = button.dataset;
      return {
        id:Number(d.mbArea), lat:Number(d.lat), lon:Number(d.lng),
        radiusKm:Number(d.km), pointOnly:!(Number(d.km) > 0),
        name:button.title, color:colors[d.tone], label:button.querySelector('.mb-reading').textContent,
      };
    });
    const points = areas.map(a => ({
      ...a, title:a.name+' · '+a.label, label:String(a.id+1), weight:a.id === selected ? 1 : .4,
    }));
    map.render({areas,points,selected});
  }
  function setLayer(next) {
    layer = next;
    for (const button of layers) pressed(button,button.dataset.mbLayer === layer);
    for (const button of locations) {
      const d = button.dataset;
      d.tone = tone(button);
      const unit = layer === 'share' ? '%' : layer === 'demand' ? ' / month' : layer === 'pressure' ? ' / 100' : '';
      button.querySelector('.mb-reading').textContent = d[layer] === '' ? '—' : d[layer]+unit;
    }
    const legend = get('[data-mb-legend]');
    legend.replaceChildren();
    for (const [key,label] of Object.entries(legends[layer])) {
      const item = document.createElement('span');
      item.dataset.tone = key;
      item.textContent = label;
      legend.append(item);
    }
    paint();
  }
  function show(next) {
    mode = next;
    root.dataset.mode = mode;
    if (geo) geo.hidden = mode !== 'geo';
    for (const b of modes) pressed(b,b.dataset.mbMode === mode);
    caption.textContent = located.length+' of '+locations.length+' areas have map coordinates. '+
      (mode === 'geo' ? 'Pins mark saved locations. Colors show simulated activity.' : 'Diagram positions and terrain are illustrative.');
    paint();
  }
  function choose(index,fromOrder=false) {
    if (!Number.isInteger(index) || !locations[index]) return;
    selected = index;
    for (const [i,button] of locations.entries()) pressed(button,i === index);
    for (const [i,panel] of articles.entries()) panel.hidden = i !== index;
    if (mode === 'geo' && !locations[index].hasAttribute('data-lat')) show('plan');
    else paint();
    // Changing focus must never place an order or transmit coordinates.
    if (!fromOrder && !reviewing() && field && field.value !== String(index)) {
      field.value = String(index);
      field.dispatchEvent(new Event('change',{bubbles:true}));
    }
  }
  const time=get('[data-mb-time]');
  const frames=time?JSON.parse(time.dataset.mbTime):[];
  const slider=get('[data-mb-month]');
  const firm=get('[data-mb-firm]');
  const play=get('[data-mb-play]');
  const latest=frames.length-1;
  let timer;
  function reviewing(){
    return time && (timer || Number(slider.value)!==latest || firm.value!=='0');
  }
  function pause(){
    clearInterval(timer);
    timer=null;
    play.textContent='Play history';
  }
  // The replay uses only the saved turns. No predicted sales or new market
  // requests. Compute leadership from exact sales so ties stay ties.
  function displayFrame(){
    const month=Number(slider.value), who=Number(firm.value);
    const frame=frames[month], before=frames[month-1];
    const p=frame.firms[who];
    const label=month?'Month '+month:'Opening';
    const name=firm.selectedOptions[0].textContent;
    const money=n=>n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
    const focus={quality:'Quality',local:'Local',coverage:'All areas'}[p.focus];
    const target=p.focus==='coverage'?'':focus?' in '+locations[p.area].title:'';
    const strategy=focus?' · '+focus+target+' · '+money(p.ads)+' on ads':'';
    get('[data-mb-current]').textContent=label;
    get('[data-mb-title]').textContent='Simulated market · '+label;
    get('[data-mb-stats]').textContent=name+strategy+' · Team of '+p.staff+' · SEO '+p.seo+
      ' · Reputation '+p.reputation+' · '+money(p.profit)+' total profit · '+money(p.cash)+' cash';
    get('[data-mb-note]').hidden=!reviewing();
    get('[data-mb-layer="share"]').textContent=who?'Rival share':'Our share';
    order.textContent=reviewing()?'Use this area in my plan →':'Review this month’s plan →';
    let best=0;
    for(const [index,a] of frame.areas.entries()){
      const d=locations[index].dataset, article=articles[index];
      const total=a.sales.reduce((n,x)=>n+x,0);
      const share=n=>total?Math.round(1000*n/total)/10:'';
      const gap=a.sales[who]-Math.max(...a.sales.filter((_,i)=>i!==who));
      const changes=a.sales.map((n,i)=>n-(before?.areas[index].sales[i]??0));
      best=Math.max(best,changes[who]);
      d.share=share(a.sales[who]);
      d.rank=!total?'quiet':gap>0?'lead':gap===0?'tie':'behind';
      d.movement=changes[who]?'+'+changes[who]:'0';
      article.dataset.tone=d.rank;
      article.querySelector('.mb-standing').textContent=!total?'No sales yet':!gap?'Tied in sales':
        Math.abs(gap)+' sale'+(Math.abs(gap)===1?'':'s')+(gap>0?' ahead':' behind');
      article.querySelectorAll('.mb-record:not(.mb-column-labels)').forEach((row,i)=>{
        row.classList.toggle('mb-own',i===who);
        const [pct,sales]=row.querySelectorAll('span');
        const meter=row.querySelector('progress');
        pct.textContent=total?share(a.sales[i])+'%':'—';
        sales.textContent=a.sales[i];
        meter.hidden=!total;
        meter.value=share(a.sales[i])||0;
      });
      article.querySelector('[data-mb-results]').textContent=month?
        label+' · '+a.activity+' prospects · '+name+' received '+a.visitors[who]+' inquiries, '+
        a.booked[who]+' bookings and '+changes[who]+' completed sales.':'Opening position before sales.';
    }
    legends.movement=best?{lead:'Most new sales',water:'Other gains',quiet:'No gains'}:{quiet:'No new sales'};
    for(const b of locations){
      const amount=Number(b.dataset.movement);
      b.dataset.gain=!amount?'quiet':amount===best?'lead':'water';
    }
    if(!reviewing() && field && Number(field.value)!==selected)choose(Number(field.value),true);
    setLayer(layer);
  }
  function restore(index){
    pause();
    slider.value=String(latest);
    firm.value='0';
    displayFrame();
    choose(index);
  }
  if(time){
    time.hidden=false;
    const inspect=()=>{pause();displayFrame();};
    slider.addEventListener('input',inspect);
    firm.addEventListener('change',inspect);
    get('[data-mb-latest]').addEventListener('click',()=>restore(field?Number(field.value):Number(current?.dataset.mbArea||0)));
    play.addEventListener('click',()=>{
      if(timer)return inspect();
      if(Number(slider.value)===latest)slider.value='0';
      play.textContent='Pause history';
      timer=setInterval(()=>{
        slider.stepUp();
        if(Number(slider.value)===latest)pause();
        displayFrame();
      },1600);
      displayFrame();
    });
    document.addEventListener('visibilitychange',()=>{if(document.hidden && timer)inspect();});
    window.addEventListener('pagehide',()=>{if(timer)inspect();});
    displayFrame();
  }
  locations.forEach((b,i) => b.addEventListener('click',()=>choose(i)));
  layers.forEach(b=>b.addEventListener('click',()=>setLayer(b.dataset.mbLayer)));
  modes.forEach(b=>b.addEventListener('click',()=>show(b.dataset.mbMode)));
  if (field && !field.disabled) {
    order.hidden = false;
    order.addEventListener('click',()=>{
      if(time)restore(selected);
      field.focus({preventScroll:true});
      field.scrollIntoView({block:'center'});
    });
    field.addEventListener('change',()=>time?restore(Number(field.value)):choose(Number(field.value),true));
  }
  get('[data-mb-layers]').hidden = false;
  get('.mb-locations').hidden = false;
  setLayer(layer);
  choose(selected);
  if (!geo || !window.RankHubMap) return;
  window.RankHubMap(geo,{onSelect:choose,onPoint:p=>choose(p.id)}).then(api=>{
    map = api;
    get('[data-mb-views]').hidden = false;
    if (locations[selected]?.hasAttribute('data-lat')) show('geo');
    window.addEventListener('pagehide',e=>{if (!e.persisted) map.destroy();});
  }).catch(()=>{
    show('plan');
    get('[data-mb-views]').hidden = true;
    caption.textContent = 'Map unavailable. Use the illustrated diagram or select a target in your plan.';
  });
})();

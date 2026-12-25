// The river and the four cross streets are also the edges of the six
// districts. Reuse the same curves for the terrain, borders and hit targets.
let fieldMapCount=0;

export function drawMap(container,state,selectedIndex,onPick){
  const doc=container.ownerDocument;
  const prefix='field-city-'+(++fieldMapCount)+'-';
  const link=key=>'url(#'+prefix+key+')';
  const ink='#112f3c',paper='#fffef5',teal='#007564';
  const colors=[teal,'#cf7615','#7661ac','#869697'];
  const names=['You','Apex','Juniper'];
  const svg=(parent,tag,attrs={},text)=>{
    const el=doc.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);
    if(text!==undefined)el.textContent=text;
    if(parent)parent.append(el);
    return el;
  };
  const group=(p,transform)=>svg(p,'g',{transform});
  const move=(x,y,angle=0)=>'translate('+x+' '+y+') rotate('+angle+')';
  const box=(p,x,y,width,height,fill,rx=0,extra={})=>svg(p,'rect',{x,y,width,height,fill,rx,...extra});
  const dot=(p,cx,cy,r,fill,extra={})=>svg(p,'circle',{cx,cy,r,fill,...extra});
  const path=(p,d,fill,extra={})=>svg(p,'path',{d,fill,...extra});
  const line=(p,d,stroke,width,extra={})=>path(p,d,'none',{stroke,'stroke-width':width,'stroke-linejoin':'round',...extra});
  const use=(p,key,x,y,scale=1,angle=0)=>svg(p,'use',{href:'#'+prefix+key,transform:move(x,y,angle)+' scale('+scale+')'});
  const root=svg(null,'svg',{viewBox:'0 0 760 480',width:'100%',class:'fc-city',
    role:'group','aria-label':'Simulated city. Select a district to target this month.',
    style:'display:block;height:auto;overflow:hidden;isolation:isolate'});
  const defs=svg(root,'defs');
  const art=svg(root,'g',{'aria-hidden':'true','pointer-events':'none'});
  svg(defs,'style',{},[
    '.fc-city .fc-place{cursor:pointer;outline:none;touch-action:manipulation}',
    '.fc-city .fc-focus,.fc-city .fc-wash{opacity:0}',
    '.fc-city .fc-place:hover .fc-wash{opacity:.13}',
    '.fc-city .fc-place:focus-visible .fc-focus{opacity:1}',
    '.fc-city text{text-anchor:middle;font-family:system-ui,sans-serif;font-variant-numeric:tabular-nums;user-select:none}',
    '.fc-city .fc-sign{pointer-events:none}',
    '@container fieldcity (max-width:580px){.fc-city .fc-sign{transform:scale(1.12)}}',
    '@container fieldcity (max-width:420px){.fc-city .fc-sign{transform:scale(1.28)}}',
    '@container fieldcity (max-width:360px){.fc-city .fc-sign{transform:scale(1.36)}}',
    '@media(forced-colors:active){.fc-city .fc-focus{stroke:Highlight}.fc-city .fc-place[aria-pressed=true] .fc-hit{stroke:Highlight;stroke-width:6}}'
  ].join('\n'));

  // Integer seed keeps every building and tree in place as the months advance.
  let seed=9463;
  function random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
  const pick=list=>list[Math.floor(random()*list.length)];
  const tree=svg(defs,'g',{id:prefix+'tree'});
  dot(tree,2,3,5,'#486e5e',{opacity:.31});
  dot(tree,0,0,5,'#5b9370');
  dot(tree,-1,-1.5,4,'#8ab27b');
  dot(tree,-2,-2.5,2,'#aec987');
  const pine=svg(defs,'g',{id:prefix+'pine'});
  path(pine,'M-3 4L4 -4L8 6H-3Z','#507862',{opacity:.32});
  path(pine,'M0 -9L-4 0H-2L-6 5H6L2 0H4Z','#3c7963');
  path(pine,'M0 -9L-4 0H-2L-6 5H0Z','#76a573');
  const grove=(nodes,count,radius=15,kind='tree')=>{
    for(const [x,y] of nodes)for(let i=0;i<count;i++){
      const t=random()*Math.PI*2,r=radius*Math.sqrt(random());
      use(art,kind,Math.round(x+r*Math.cos(t)),Math.round(y+r*Math.sin(t)),.62+random()*.54);
    }
  };
  // Two blocks per tile in each direction. Roof pitches, courtyards and
  // pocket gardens distinguish the old town from the denser waterfront.
  const blocks=[
    [62,48,-14,'#dce2ce',['#c3ae8e','#cdbb9f','#ceac8d']],
    [68,52,11,'#dfe6d3',['#b2c1ac','#d3baa2','#c3bba7']],
    [50,46,-22,'#d9dcd3',['#9ab7bb','#b0c2c2','#d4bca0']],
    [52,44,16,'#e7decd',['#d8b99b','#c99e80','#ddbb95']],
    [64,48,-7,'#e0e0cc',['#bfc9b4','#d1baa2','#b5c8bd']],
    [72,57,22,'#deddd3',['#b3bec0','#a0b5b6','#d0b093']]
  ];
  blocks.forEach(([w,h,angle,ground,roofs],i)=>{
    const pat=svg(defs,'pattern',{id:prefix+'blocks'+i,patternUnits:'userSpaceOnUse',
      width:w*2,height:h*2,patternTransform:'rotate('+angle+')'});
    box(pat,0,0,w*2,h*2,'#faf7e9');
    for(let b=0;b<4;b++){
      const tile=group(pat,move((b%2)*w,Math.floor(b/2)*h));
      const green=b===1&&i!==2&&i!==5;
      box(tile,2.2,2.2,w-4.4,h-4.4,green?'#c6d7b3':ground,3,{stroke:'#cbcbb8','stroke-width':.7});
      if(green){
        line(tile,'M4 4L'+(w-4)+' '+(h-4),'#f3efd5',2.5);
        for(let j=0;j<6;j++)use(tile,'tree',9+random()*(w-18),8+random()*(h-16),.75);
        continue;
      }
      const nx=i===5?1:2,ny=b===2?1:2;
      for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
        const px=6+x*(w-10)/nx,py=6+y*(h-10)/ny;
        const rw=Math.floor((w-11)/nx-3-random()*4),rh=Math.floor((h-11)/ny-3-random()*3);
        const roof=pick(roofs);
        box(tile,px+2,py+2,rw,rh,'#809085',1,{opacity:.42});
        box(tile,px,py,rw,rh,roof,1);
        box(tile,px,py,rw,rh/2,'#fff8de',1,{opacity:.35});
        if(i===5||ny===1)box(tile,px+3,py+3,rw*.45,4,'#eef2df',.5,{opacity:.8});
      }
      if(b!==2)use(tile,'tree',w-9,h-8,.68);
    }
  });

  const west=[[0,192],[66,166,121,193,165,222],[188,239,211,251,241,254]];
  const middle=[[241,254],[297,260,322,244,365,215],[405,188,451,175,508,203]];
  const east=[[508,203],[557,227,573,274,644,280],[704,285,717,239,760,236]];
  const nw=[[214,0],[214,48,260,64,268,107],[273,154,223,182,241,254]];
  const ne=[[505,0],[523,55,452,101,508,203]];
  const sw=[[241,254],[251,302,295,332,269,393],[253,430,224,429,219,480]];
  const se=[[508,203],[479,260,467,294,510,353],[545,401,500,442,514,480]];
  const forward=c=>c.slice(1).map(row=>'C'+row.join(' ')).join('');
  const back=c=>c.slice(1).map(([x1,y1,x2,y2],i)=>'C'+[x2,y2,x1,y1,...c[i].slice(-2)].join(' ')).reverse().join('');
  const river='M-10 196L0 192'+forward(west)+forward(middle)+forward(east)+'L770 235';
  const shapes=[
    'M0 0H214'+forward(nw)+back(west)+'Z',
    'M214 0H505'+forward(ne)+back(middle)+back(nw)+'Z',
    'M505 0H760V236'+back(east)+back(ne)+'Z',
    'M0 192'+forward(west)+forward(sw)+'H0Z',
    'M241 254'+forward(middle)+forward(se)+'H219'+back(sw)+'Z',
    'M508 203'+forward(east)+'V480H514'+back(se)+'Z',
  ];
  const districts=state.areas.map((area,i)=>{
    const total=area.sales.reduce((sum,n)=>sum+n,0),best=Math.max(...area.sales);
    const leader=total&&area.sales.indexOf(best)===area.sales.lastIndexOf(best)?area.sales.indexOf(best):3;
    const share=total?area.shares[0]:0;
    return {area,i,total,best,leader,share,color:colors[leader],d:shapes[i]};
  });
  box(art,0,0,760,480,'#e7e6d6');
  for(const {i,d} of districts)path(art,d,link('blocks'+i));

  // Forest ridge and contour lines, the lake, and two park corridors.
  path(art,'M0 0H191Q153 21 138 44T74 69Q48 72 40 109T0 144Z','#b4cda3');
  for(let i=0;i<5;i++)line(art,'M-8 '+(30+i*22)+'C42 '+(-7+i*16)+' '+(43+i*23)+' '+(38+i*12)+' '+(69+i*23)+' -7','#8fb78b',1.6);
  grove([[14,33],[65,23],[20,92],[110,29],[41,51]],10,24,'pine');
  path(art,'M240 0H454Q417 33 379 37T296 64Q268 53 240 0Z','#b1d098');
  path(art,'M276 8Q297 -2 311 9T357 14Q381 10 365 23T326 31Q308 53 282 34T276 8Z','#75b8c3',{stroke:'#f9f5d9','stroke-width':4});
  line(art,'M292 15l16 4m-6 5l12 3m18 -5h12','#cae5db',2);
  grove([[265,12],[375,22],[340,40],[427,5],[301,55]],7,13);
  path(art,'M-4 371 Q35 388 32 420 T80 484H0Z M390 480H274Q240 451 292 413L335 384Z M760 304Q713 323 745 349L760 358Z','#bed6a7');
  grove([[8,401],[18,460],[299,433],[271,475],[747,329]],8,17);

  // Main roads continue underneath the embankments. The bridge decks below
  // use their same straight approaches, keeping all four crossings connected.
  const roads=[
    'M133 -10C168 46 129 96 105 155L78 227Q58 276 75 339T110 497',
    'M347 -10Q322 60 303 106T286 209L321 282C356 358 335 389 312 491',
    'M428 -10C460 29 452 99 447 149L440 228C433 285 460 342 454 406L442 491',
    'M712 -10Q648 40 658 108T660 244L645 314Q631 380 711 491',
    'M-8 125Q120 161 247 124T458 87Q578 49 770 116',
    'M-8 274Q70 237 191 309T366 305C519 218 526 370 770 346',
    'M-8 430Q79 394 194 391T442 394C549 394 617 471 770 418'
  ];
  for(const [color,width] of [['#c8c5af',12],['#fffbeb',9],['#efdbac',3]])for(const d of roads)line(art,d,color,width);
  for(const [x,y] of [[110,140],[300,111],[450,89],[658,83],[80,398],[453,394],[642,345]]){
    dot(art,x,y,10,'#fffbeb',{stroke:'#d5cdae','stroke-width':1.5});
    dot(art,x,y,5,'#8ab78e');
  }
  // Water and waterfront promenade.
  const water=svg(defs,'linearGradient',{id:prefix+'water',x1:'0%',y1:'0%',x2:'0%',y2:'100%'});
  for(const [offset,color] of [['0%','#75bcca'],['54%','#64aec2'],['100%','#78c4cd']])svg(water,'stop',{offset,'stop-color':color});
  for(const [color,width] of [['#adc998',73],['#fff9df',62],['#acc9a8',56],['#e6e1c5',50],['#5d9faa',46],[link('water'),41]]){
    line(art,river,color,width);
  }
  for(const y of [-12,-5,5,13]){
    line(art,river,'#dbf2ea',1.4,{transform:'translate(0 '+y+')',opacity:.68,
      'stroke-linecap':'round','stroke-dasharray':'12 37 6 18 16 51 22 29','stroke-dashoffset':y*5});
  }
  grove([[26,145],[127,156],[201,195],[199,287],[265,301],[357,273],[415,143],[485,146],[552,180],[702,219],[730,296]],4,10);
  const bridge=svg(defs,'g',{id:prefix+'bridge'});
  box(bridge,-8,-34,22,70,'#24536c',2,{opacity:.3});
  box(bridge,-10,-34,20,68,'#536f76',2);
  box(bridge,-7,-35,14,70,'#fff4d6');
  box(bridge,-4,-35,8,70,'#ddba86');
  line(bridge,'M0 -33V33',paper,1.4,{'stroke-dasharray':'5 4'});
  for(const x of [-9,9])for(const y of [-23,23]){
    box(bridge,x-3,y-4,6,8,'#3b6070',1);
    box(bridge,x-2,y-4,4,5,'#ffe1af',1);
  }
  for(const [x,y,a] of [[92,189,20],[303,245,-26],[444,190,5],[652,280,12]])use(art,'bridge',x,y,1,a);
  const boat=svg(defs,'g',{id:prefix+'boat'});
  path(boat,'M-25 -6L-9 -2M-25 6L-9 2','none',{stroke:'#cdf4ed','stroke-width':1.6});
  path(boat,'M-10 -4H4L12 0L4 4H-10Z','#fff7de',{stroke:'#467487','stroke-width':1.3});
  box(boat,-6,-2,8,4,'#c66640',1);
  for(const [x,y,a] of [[33,184,-4],[176,231,35],[358,219,-32],[548,230,41],[732,246,-31]])use(art,'boat',x,y,1,a);

  // Water tower, downtown office towers, courthouse, athletics field and docks.
  const tower=group(art,move(146,54));
  line(tower,'M-8 0L-6 -19L7 0M8 0L6 -19L-7 0','#4a6062',2.5);
  box(tower,-12,-27,24,14,'#b76649',3);
  box(tower,-8,-27,10,14,'#db9164');
  line(tower,'M-12 -23H12M-12 -16H12','#ffe8bc',1.6);
  path(tower,'M-15 -27L0 -36L15 -27Z','#426977');
  for(const [x,y,w,h] of [[515,154,20,28],[540,179,22,54],[567,182,21,37],[592,197,17,28],[708,186,25,35]]){
    const building=group(art,move(x,y));
    path(building,'M0 0l12 6 18 -6 -5 -9Z','#5f746e',{opacity:.38});
    box(building,0,-h,w,h,'#638291');
    box(building,0,-h,w*.62,h,'#86a6ad');
    for(let k=6;k<h-3;k+=6)line(building,'M3 -'+k+'h'+(w-6),'#d1e3d8',2,{'stroke-dasharray':'3 2'});
    box(building,-1,-h-3,w+2,7,'#edf0db',1);
    box(building,3,-h-1,w*.43,3,'#b2c6bd');
  }
  const hall=group(art,move(155,451));
  box(hall,-50,-39,100,52,'#e9dab9',8,{stroke:'#fffae6','stroke-width':3});
  box(hall,-37,-26,74,25,'#c2956d');
  path(hall,'M-42 -23L-33 -38H33L42 -23Z','#ba6247');
  for(const x of [-30,-21,-12,12,21,30])box(hall,x-2,-22,4,21,'#fff6db');
  box(hall,-9,-47,18,46,'#f9e9c6');
  path(hall,'M-12 -45L0 -61L12 -45Z','#395d69');
  dot(hall,0,-36,5,paper,{stroke:'#977856','stroke-width':1.5});
  line(hall,'M0 -40V-36H3',ink,1.3);
  box(hall,-4,-16,8,15,'#5e7471',3);
  for(const y of [1,5,9])box(hall,-19-y,-1+y,38+y*2,3,'#fff3d1');
  grove([[107,433],[212,430],[133,471],[189,470]],5,12);
  const arena=group(art,move(384,438,-8));
  box(arena,-52,-33,104,70,'#7f9c94',29);
  box(arena,-52,-36,104,68,'#fbf6dc',29);
  box(arena,-47,-31,94,58,'#7396a3',26);
  box(arena,-41,-26,82,48,'#b96e57',22,{stroke:paper,'stroke-width':2});
  box(arena,-32,-19,64,34,'#74ae77',4);
  line(arena,'M-28 -16H28V12H-28ZM0 -16V12',paper,1.3);
  dot(arena,0,-2,6,'none',{stroke:paper,'stroke-width':1.3});
  const docks=group(art,move(553,283,32));
  box(docks,-43,-7,104,42,'#c0c4b5',2,{stroke:'#f3efe1','stroke-width':3});
  for(const x of [-33,-11,11,33]){
    box(docks,x,-28,9,24,'#8e8168');
    box(docks,x,-28,7,21,'#debb85');
  }
  for(const x of [-35,-12,11,34])for(const y of [6,18]){
    box(docks,x,y,19,9,pick(['#b9664b','#467b89','#d69c4f']),1);
    line(docks,'M'+(x+2)+' '+(y+2)+'h15','#fff2d4',1.7,{opacity:.62});
  }
  line(art,'M533 289L541 253L550 300M534 282L549 280','#405d66',3);
  line(art,'M522 250L576 265','#e5a334',5);
  line(art,'M524 248L541 242L574 263V278','#405d66',1.6);
  box(art,535,249,13,10,'#edb549',2);

  // Rank using completed sales, never rounded percentages. The selected
  // territory has a dark outline even when another company is in front.
  for(const {d,leader,color} of districts){
    if(leader!==3)path(art,d,color,{opacity:.19});
  }
  for(const edge of [nw,ne,sw,se]){
    const d='M'+edge[0].join(' ')+forward(edge);
    line(art,d,paper,4,{opacity:.9});
    line(art,d,colors[3],2,{'stroke-dasharray':'6 5'});
  }
  for(const {d,leader,color} of districts)if(leader!==3)line(art,d,color,2.6);
  const chosen=districts[selectedIndex];
  if(chosen){
    path(art,chosen.d,'#fff8c9',{opacity:.12});
    line(art,chosen.d,paper,8);
    line(art,chosen.d,ink,4.6);
  }
  const centers=[[121,106],[378,100],[636,109],[128,324],[382,333],[637,387]];
  const controls=[];
  for(const {i,area,leader,best,total,share,color,d} of districts){
    const selected=i===selectedIndex;
    const lead=leader===3?'Tied':names[leader];
    const owner=area.sales[0];
    const description=total?
      (leader===3?'Tied for first':(leader===0?'Your company':lead)+' leads')+' with '+best+'. Your sales '+owner+' of '+total+', '+share+' percent.':
      'No sales yet. Monthly demand '+area.demand+'.';
    const place=svg(root,'g',{class:'fc-place',role:'button',tabindex:0,'aria-pressed':selected,
      'aria-label':area.name+'. '+description+' Select this district.'});
    controls.push(place);
    path(place,d,'transparent',{class:'fc-hit','pointer-events':'all'});
    path(place,d,paper,{class:'fc-wash','pointer-events':'none'});
    line(place,d,ink,9,{class:'fc-focus','pointer-events':'none'});
    line(place,d,'#ffef81',5,{class:'fc-focus','pointer-events':'none','stroke-dasharray':'11 6'});
    const sign=svg(group(place,move(...centers[i])),'g',{class:'fc-sign'});
    box(sign,-76,-23,156,58,'#173d45',11,{opacity:.2});
    box(sign,-78,-29,156,58,selected?ink:paper,11,{stroke:selected?paper:color,'stroke-width':selected?3:2});
    if(selected)path(sign,'M-10 28L0 39L10 28',ink,{stroke:paper,'stroke-width':2.5,'stroke-linejoin':'round'});
    if(total){
      box(sign,-39,-50,78,24,leader===3?'#4c6570':leader===1?'#9b5010':leader===2?'#654d99':teal,7,
        {stroke:paper,'stroke-width':2});
      svg(sign,'text',{x:0,y:-33,fill:paper,'font-size':16,'font-weight':750},lead);
    }
    svg(sign,'text',{x:0,y:-4,fill:selected?paper:ink,'font-size':19.5,'font-weight':780},area.name);
    svg(sign,'text',{x:0,y:17,fill:selected?'#abe8d5':'#35585f','font-size':17,'font-weight':660},
      total?'You '+owner+' · '+share+'%':'Demand '+area.demand);
    place.addEventListener('click',()=>onPick(i));
    place.addEventListener('keydown',event=>{
      if(event.key==='Enter'||event.key===' '){
        event.preventDefault();
        if(!event.repeat)onPick(i);
        return;
      }
      const next={ArrowUp:i-3,ArrowDown:i+3,ArrowLeft:i%3?i-1:i,ArrowRight:i%3===2?i:i+1}[event.key];
      if(Number.isInteger(next)){
        event.preventDefault();
        controls[next]?.focus();
      }
    });
  }
  const previous=[...container.querySelectorAll('.fc-place')].indexOf(doc.activeElement);
  const wrapper=doc.createElement('div');
  wrapper.style.container='fieldcity / inline-size';
  wrapper.append(root);
  container.replaceChildren(wrapper);
  if(previous!==-1)controls[previous]?.focus({preventScroll:true});
}

/* Local-first, north-up map of measured positions and owner-defined areas.
 * MapLibre handles the camera. The overlay, keyboard controls and visible
 * streets layer use the same Web Mercator coordinates with or without GL. */
(function () {
  'use strict';
  const PI = Math.PI, DEG = PI / 180, EARTH = 6371, MAX_LAT = 85.05112878;
  const clamp = (n,min,max) => Math.min(max,Math.max(min,n));
  const wrap = x => x - Math.floor(x);
  const valid = p => Number.isFinite(p?.lat) && Math.abs(p.lat) <= MAX_LAT && Number.isFinite(p.lon) && Math.abs(p.lon) <= 180;
  const color = hex => /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex) ? hex : '#7dd3fc';
  function project({lat,lon}) {
    return {x:(lon+180)/360, y:(1-Math.asinh(Math.tan(clamp(lat,-MAX_LAT,MAX_LAT)*DEG))/PI)/2};
  }
  function unproject({x,y}) {
    return {lon:wrap(x)*360-180,lat:Math.atan(Math.sinh(PI*(1-2*clamp(y,0,1))))/DEG};
  }

  // Public, simplified Census cartography. The fixed same-origin asset carries
  // no selections, coordinates, project IDs or referrer. No map server is involved.
  const usBounds = [
    [-125,24,-66,50], [-180,51,-129,72], [172,50,180,55], [-161,18,-154,23],
    [-68,17,-64,19], [144,13,147,21], [-172,-15,-168,-10],
  ];
  function countyViewport(view,width,height) {
    if (view.zoom<2 || !width || !height) return false;
    const p=project(view), scale=512*2**view.zoom;
    const north=unproject({x:p.x,y:p.y-height/2/scale}).lat;
    const south=unproject({x:p.x,y:p.y+height/2/scale}).lat;
    const half=180*width/scale;
    return usBounds.some(([west,low,east,high])=>north>=low && south<=high &&
      [view.lon,view.lon-360,view.lon+360].some(x=>x+half>=west && x-half<=east));
  }
  function bounds(vertices) {
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
    for(const p of vertices) {
      left=Math.min(left,p.x); top=Math.min(top,p.y);
      right=Math.max(right,p.x); bottom=Math.max(bottom,p.y);
    }
    return {left,top,right,bottom,x:(left+right)/2,y:(top+bottom)/2};
  }
  function decodeCounties(data) {
    // TopoJSON arcs are delta-encoded. Shared boundaries are projected once,
    // then clipped to the camera by their bounding boxes on each redraw.
    if(data?.type!=='Topology' || !data.objects?.counties || !data.objects?.states) throw Error('Invalid atlas');
    const {scale,translate}=data.transform;
    const arcId=n=>n<0 ? ~n : n;
    const stateLines=new Set(data.objects.states.geometries.flatMap(g=>g.arcs.flat(2)).map(arcId));
    const arcs=data.arcs.map((arc,i)=>{
      let x=0,y=0;
      const vertices=arc.map(([dx,dy])=>{
        x+=dx; y+=dy;
        return project({lon:x*scale[0]+translate[0],lat:y*scale[1]+translate[1]});
      });
      return {...bounds(vertices),vertices,state:stateLines.has(i)};
    });
    const statesById=new Map(data.objects.states.geometries.map(g=>[g.id,g.properties.name]));
    function region(g) {
      const paths=g.type==='Polygon' ? g.arcs : g.arcs.flat();
      const rings=paths.map(path=>{
        const vertices=path.flatMap(n=>n<0 ? arcs[~n].vertices.slice().reverse() : arcs[n].vertices);
        return {...bounds(vertices),vertices};
      });
      const largest=rings.reduce((a,b)=>(a.right-a.left)*(a.bottom-a.top)>(b.right-b.left)*(b.bottom-b.top)?a:b);
      const contains=p=>{
        let inside=false;
        for(const ring of rings) {
          if (p.x<ring.left || p.x>ring.right || p.y<ring.top || p.y>ring.bottom) continue;
          let a=ring.vertices.at(-1);
          for(const b of ring.vertices) {
            if ((a.y>p.y)!==(b.y>p.y) && p.x<(b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x) inside=!inside;
            a=b;
          }
        }
        return inside;
      };
      // Pick an interior anchor on the widest interval of a central scanline.
      // This also handles concave counties whose box center lies outside.
      const y=largest.y, hits=[];
      let a=largest.vertices.at(-1);
      for (const b of largest.vertices) {
        if ((a.y>y)!==(b.y>y)) hits.push((b.x-a.x)*(y-a.y)/(b.y-a.y)+a.x);
        a=b;
      }
      hits.sort((a,b)=>a-b);
      let x=largest.x, span=0;
      for(let i=1;i<hits.length;i+=2) {
        if(hits[i]-hits[i-1]>span) { span=hits[i]-hits[i-1]; x=(hits[i]+hits[i-1])/2; }
      }
      return {id:g.id,name:g.properties.name,state:statesById.get(g.id.slice(0,2)),x,y,span,contains};
    }
    const regions=geometries=>geometries.map(region).sort((a,b)=>b.span-a.span);
    return {arcs,counties:regions(data.objects.counties.geometries),states:regions(data.objects.states.geometries)};
  }

  let atlasPromise;
  async function parseAtlas(bytes) {
    // Hosts with a Content-Encoding header already return decoded JSON.
    const raw=bytes[0]===31 && bytes[1]===139
      ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json()
      : JSON.parse(new TextDecoder().decode(bytes));
    return decodeCounties(raw);
  }
  function localAtlas() {
    atlasPromise ??= (async()=>{
      const url='/static/maps/us-counties-2017.topo.gz';
      let cache;
      try {
        cache=await window.caches.open('rankhub-public-counties-2017-v1');
        const saved=await cache.match(url);
        if(saved) return await parseAtlas(new Uint8Array(await saved.arrayBuffer()));
      } catch {
        // Storage may be unavailable, disabled, evicted or unreadable.
      }
      const response=await fetch(url,{
        mode:'same-origin',credentials:'omit',referrerPolicy:'no-referrer',cache:'force-cache',redirect:'error',
      });
      if(!response.ok) throw Error('No local atlas');
      const bytes=new Uint8Array(await response.arrayBuffer());
      const result=await parseAtlas(bytes);
      // Persist only the public atlas bytes, never the page, pins or street tiles.
      if(cache) cache.put(url,new Response(bytes)).catch(()=>{});
      return result;
    })().catch(()=>null);
    return atlasPromise;
  }

  // Sample a geodesic circle rather than drawing a radius in screen pixels.
  function ring({lat,lon,radiusKm}) {
    const phi = lat*DEG;
    const d = radiusKm/EARTH;
    return Array.from({length:72},(_,i) => {
      const angle = i*PI/36;
      const y = Math.asin(clamp(Math.sin(phi)*Math.cos(d)+Math.cos(phi)*Math.sin(d)*Math.cos(angle),-1,1));
      const x = Math.atan2(Math.sin(angle)*Math.sin(d)*Math.cos(phi), Math.cos(d)-Math.sin(phi)*Math.sin(y));
      return {lat:y/DEG,lon:lon+x/DEG};
    });
  }

  function frame(areas,points,width,height) {
    const xy = [...areas.flatMap(a=>[a,...ring(a)]), ...points].map(project);
    if (!xy.length) return null;
    // Drop the largest empty arc to keep adjacent date-line points together.
    const xs = xy.map(p=>wrap(p.x)).sort((a,b)=>a-b);
    let left = xs[0], gap = 1+left-xs.at(-1), top = 1, bottom = 0;
    for (let i=0;i<xs.length;i++) {
      if (i && xs[i]-xs[i-1] > gap) { gap=xs[i]-xs[i-1]; left=xs[i]; }
      top=Math.min(top,xy[i].y);
      bottom=Math.max(bottom,xy[i].y);
    }
    const extent = Math.max(0,1-gap);
    const center = unproject({x:left+extent/2,y:(top+bottom)/2});
    const scale = Math.min(Math.max(80,width-130)/(extent||1e-10), Math.max(80,height-138)/(bottom-top||1e-10));
    return {...center,zoom:clamp(Math.log2(scale/512),0,15)};
  }

  // OSM raster tiles use 256px at z, MapLibre coordinates use 512px.
  // Only intersecting tiles are requested, after explicit opt-in and once
  // panning settles. No background downloads or application cache.
  function visibleTiles(view,width,height) {
    const z = clamp(1+Math.floor(view.zoom),0,19);
    const n = 2**z;
    const size = 512*2**view.zoom/n;
    const center = project(view);
    const x0 = center.x*n-width/size/2, y0 = center.y*n-height/size/2;
    const tiles = [];
    for (let y=Math.max(0,Math.floor(y0)); y<Math.min(n,y0+height/size); y++) {
      for (let x=Math.floor(x0);x<x0+width/size;x++) {
        tiles.push({z,x:(x%n+n)%n,column:x,y,left:(x-x0)*size,top:(y-y0)*size,size});
      }
    }
    return tiles;
  }

  // Group close symbols in screen space while keeping every source row.
  function groups(rows) {
    const cells = new Map(), clusters = [];
    const key = (x,y) => x+','+y;
    for (const row of rows) {
      const col = Math.floor(row.x/44), line = Math.floor(row.y/44);
      let hit;
      for (let i=col-1;i<=col+1&&!hit;i++) for (let j=line-1;j<=line+1&&!hit;j++) {
        hit = cells.get(key(i,j))?.find(c=>Math.hypot(row.x-c.x,row.y-c.y)<44);
      }
      if (hit) hit.items.push(row);
      else {
        const cluster = {x:row.x,y:row.y,items:[row]};
        clusters.push(cluster);
        const k = key(col,line);
        if (!cells.has(k)) cells.set(k,[]);
        cells.get(k).push(cluster);
      }
    }
    return clusters;
  }

  function add(parent, tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  function button(parent, className, label, text, action) {
    const node = add(parent,'button',className,text);
    node.type = 'button';
    node.title = label;
    node.setAttribute('aria-label',label);
    node.addEventListener('click',event=>{ event.stopPropagation(); action(node); });
    return node;
  }
  function place(node,x,y) {
    node.style.left = x+'px';
    node.style.top = y+'px';
  }
  function metersLabel(km) {
    return km>=1 ? Number(km.toPrecision(3))+' km' : Math.round(km*1000)+' m';
  }

  window.RankHubMap = async function (element, {onSelect,onPin,onPoint} = {}) {
    if (!element) throw new TypeError('A map container is required');
    const root = add(element,'div','tm-root');
    root.setAttribute('role','region');
    root.setAttribute('aria-label','Territory map');
    const surface = add(root,'div','tm-surface');
    const tiles = add(root,'div','tm-tiles');
    const overlay = add(root,'canvas','tm-overlay');
    const ctx = overlay.getContext('2d');
    const markers = add(root,'div','tm-markers');
    const controls = add(root,'div','tm-controls');
    const north = add(root,'span','tm-north','N');
    const scale = add(root,'span','tm-scale');
    const coordinates = add(root,'span','tm-coordinates');
    const credit = add(root,'a','tm-credit','© OpenStreetMap contributors');
    credit.href = 'https://www.openstreetmap.org/copyright';
    credit.rel = 'noopener noreferrer';
    credit.target = '_blank';
    credit.hidden = true;
    const county=add(root,'div','tm-county');
    const countyName=add(county,'strong');
    add(county,'small','','US Census 2017 · us-atlas');
    county.hidden=true;
    let atlas=null, atlasRequested=false;
    const menu = add(root,'div','tm-menu');
    menu.hidden = true;
    const status = add(root,'span','tm-status');
    status.setAttribute('role','status');
    status.hidden = true;
    for (const decorative of [overlay,tiles,north]) decorative.setAttribute('aria-hidden','true');

    let map = null, view = {lat:20,lon:0,zoom:0}, width = 0, height = 0;
    let areas = [], points = [], selected = null, initial = true, streetMode = false;
    let redraw = 0, tileTimer = 0, messageTimer = 0, disposed = false;
    let focusReturn = null;
    const tileNodes = new Map();
    const listener = new AbortController();
    function listen(node,type,fn,options={}) {
      node.addEventListener(type,fn,{...options,signal:listener.signal});
    }
    function announce(text) {
      status.textContent=text;
      status.hidden=false;
      clearTimeout(messageTimer);
      messageTimer=setTimeout(()=>{status.hidden=true;},4500);
    }
    function closeMenu(restore=false) {
      menu.hidden = true;
      menu.replaceChildren();
      if (restore && focusReturn?.isConnected) focusReturn.focus({preventScroll:true});
      focusReturn=null;
    }
    function showChoices(items,trigger) {
      closeMenu();
      focusReturn=trigger;
      menu.hidden=false;
      add(menu,'strong','',items.length+' nearby measurements');
      const dismiss=button(menu,'tm-close','Close measurements','\u00d7',()=>closeMenu(true));
      for (const {source} of items) {
        const text = source.title || source.label || 'Measurement';
        const option=button(menu,'tm-option',text,text,()=>{ closeMenu(true); onPoint?.(source); });
        option.style.setProperty('--tm-color',color(source.color));
        add(option,'small','',source.lat.toFixed(5)+'\u00b0, '+source.lon.toFixed(5)+'\u00b0');
      }
      dismiss.focus({preventScroll:true});
    }
    function size() { return 512*2**view.zoom; }
    function screen(point) {
      const center = project(view), target = project(point);
      const dx = target.x-center.x;
      return {x:width/2+(dx-Math.round(dx))*size(), y:height/2+(target.y-center.y)*size()};
    }
    function at(x,y) {
      const p = project(view);
      return unproject({x:p.x+(x-width/2)/size(),y:p.y+(y-height/2)/size()});
    }
    function setView(next) {
      if (!next || disposed) return;
      view = {...next,zoom:clamp(next.zoom,0,19)};
      map?.jumpTo({center:[view.lon,view.lat],zoom:view.zoom});
      schedule();
    }
    function zoom(delta,x=width/2,y=height/2) {
      const target = project(at(x,y)), zoom = clamp(view.zoom+delta,0,19);
      const pixels = 512*2**zoom;
      setView({...unproject({x:target.x-(x-width/2)/pixels,y:target.y-(y-height/2)/pixels}),zoom});
    }
    function fit(id=null) {
      const target = id == null ? frame(areas,points,width,height) :
        frame(areas.filter(a=>a.id===id),[],width,height);
      if (!target) return false;
      initial = false;
      setView(target);
      return true;
    }

    // Let browser HTTP caching and OSM response headers govern retention.
    // Referrer-Policy on the rest of this site stays same-origin. Individual
    // tile requests send only the website origin, never a project URL.
    function drawTiles(load) {
      if (!streetMode || disposed) return;
      const shown = new Set();
      for (const tile of visibleTiles(view,width,height)) {
        const key = tile.z+'/'+tile.column+'/'+tile.y;
        shown.add(key);
        let image = tileNodes.get(key);
        if (!image && load) {
          image = add(tiles,'img','tm-tile');
          image.alt='';
          image.crossOrigin='anonymous';
          image.referrerPolicy='strict-origin-when-cross-origin';
          image.addEventListener('error',()=>{
            if (streetMode && image.isConnected) {
              image.hidden=true;
              announce('Street tiles are unavailable. Measured locations still work.');
            }
          },{once:true});
          image.src = 'https://tile.openstreetmap.org/'+tile.z+'/'+tile.x+'/'+tile.y+'.png';
          tileNodes.set(key,image);
        }
        if (image) {
          place(image,tile.left,tile.top);
          image.style.width = image.style.height = (tile.size+0.5)+'px';
        }
      }
      for (const [key,node] of tileNodes) {
        if (!shown.has(key)) { node.remove(); tileNodes.delete(key); }
      }
    }
    function streets(enabled) {
      streetMode = enabled === true;
      credit.hidden = !streetMode;
      root.classList.toggle('tm-streets',streetMode);
      clearTimeout(tileTimer);
      if (!streetMode) {
        for (const node of tileNodes.values()) { node.removeAttribute('src'); node.remove(); }
        tileNodes.clear();
        status.hidden=true;
      }
      schedule();
      return streetMode;
    }

    function grid() {
      ctx.clearRect(0,0,width,height);
      const kmPerPixel = 2*PI*EARTH*Math.cos(view.lat*DEG)/size();
      const raw = kmPerPixel*Math.min(100,width*0.24);
      const base = 10**Math.floor(Math.log10(raw));
      const km = base*(raw/base>=5 ? 5 : raw/base>=2 ? 2 : 1);
      scale.style.width = km/kmPerPixel+'px';
      scale.textContent = metersLabel(km);
      coordinates.textContent = view.lat.toFixed(4)+'\u00b0, '+view.lon.toFixed(4)+'\u00b0';
      if (streetMode) return;
      // Grid follows projected coordinates while zooming and dragging.
      const spacing = 64*2**(view.zoom-Math.floor(view.zoom));
      const center = project(view);
      const x0=(width/2-center.x*size())%spacing, y0=(height/2-center.y*size())%spacing;
      ctx.lineWidth=1;
      ctx.strokeStyle='rgba(139,186,220,.09)';
      ctx.beginPath();
      for (let x=x0;x<width;x+=spacing) { ctx.moveTo(x,0); ctx.lineTo(x,height); }
      for (let y=y0;y<height;y+=spacing) { ctx.moveTo(0,y); ctx.lineTo(width,y); }
      ctx.stroke();
      ctx.fillStyle='rgba(150,203,232,.24)';
      for (let x=x0;x<width;x+=spacing) for(let y=y0;y<height;y+=spacing) ctx.fillRect(x-1,y-1,2,2);
    }

    function drawCounties() {
      county.hidden=true;
      if(streetMode || !countyViewport(view,width,height)) return;
      if(!atlasRequested) {
        atlasRequested=true;
        localAtlas().then(data=>{
          if(disposed || !data) return;
          atlas=data;
          schedule();
        });
      }
      if(!atlas) return;
      const center=project(view), scale=size();
      const halfX=width/(2*scale), halfY=height/(2*scale);
      const edges=[[],[]];
      for(const arc of atlas.arcs) {
        if(!arc.state && view.zoom<4.6) continue;
        const x=center.x-Math.round(center.x-arc.x);
        if(arc.right<x-halfX || arc.left>x+halfX || arc.bottom<center.y-halfY || arc.top>center.y+halfY) continue;
        edges[arc.state?1:0].push(arc);
      }
      const here=atlas.counties.find(c=>c.contains(center));
      if(!here && !edges[0].length && !edges[1].length) return;
      county.hidden=false;
      countyName.textContent=here ? here.name+', '+here.state : '';
      ctx.save();
      ctx.lineJoin='round';
      for(const [i,lines] of edges.entries()) {
        if(!lines.length) continue;
        ctx.beginPath();
        for(const arc of lines) {
          const x=center.x-Math.round(center.x-arc.x);
          let start=true;
          for(const p of arc.vertices) {
            const px=width/2+(p.x-x)*scale, py=height/2+(p.y-center.y)*scale;
            if(start) ctx.moveTo(px,py); else ctx.lineTo(px,py);
            start=false;
          }
        }
        ctx.lineWidth=i ? 1.8 : 1.1;
        ctx.strokeStyle=i ? 'rgba(135,196,224,.76)' : 'rgba(120,174,207,.46)';
        ctx.stroke();
      }
      const stateMode=view.zoom<5.4;
      ctx.textAlign='center';
      ctx.textBaseline='middle';
      ctx.font=stateMode ? '650 13px system-ui' : '550 12px system-ui';
      ctx.fillStyle=stateMode ? '#c4e1ef' : '#a1c4d7';
      ctx.strokeStyle='#0a2136';
      ctx.lineWidth=3;
      const labels=[];
      const occupied=points.map(screen);
      const pins=areas.map(screen);
      for(const region of stateMode?atlas.states:atlas.counties) {
        const dx=region.x-center.x;
        const x=width/2+(dx-Math.round(dx))*scale, y=height/2+(region.y-center.y)*scale;
        if(x<0 || x>width || y<58 || y>height-48 || region.span*scale<30) continue;
        const half=ctx.measureText(region.name).width/2;
        if(x-half<8 || x+half>width-8 || (y<166 && x+half>width-68)) continue;
        if(half*2>region.span*scale*1.5 || !region.contains(region)) continue;
        if(labels.some(p=>Math.abs(x-p.x)<half+p.half+14 && Math.abs(y-p.y)<24) ||
            pins.some(p=>Math.abs(x-p.x)<half+84 && Math.abs(y-p.y)<83) ||
            occupied.some(p=>Math.abs(x-p.x)<half+38 && Math.abs(y-p.y)<39)) continue;
        ctx.strokeText(region.name,x,y);
        ctx.fillText(region.name,x,y);
        labels.push({x,y,half});
      }
      ctx.restore();
    }

    function outline(area) {
      if (area.pointOnly) return;
      const active=selected===area.id;
      const center=screen(area);
      const anchor=project(area);
      const vertices=ring(area).map(point=>{
        const target=project(point);
        return {x:center.x+(target.x-anchor.x)*size(), y:center.y+(target.y-anchor.y)*size()};
      });
      ctx.save();
      ctx.beginPath();
      for (const [i,p] of vertices.entries()) {
        if (i===0) ctx.moveTo(p.x,p.y); else ctx.lineTo(p.x,p.y);
      }
      ctx.closePath();
      ctx.fillStyle=ctx.strokeStyle=color(area.color);
      ctx.globalAlpha=active ? .16 : .07;
      ctx.fill();
      ctx.globalAlpha=active ? 1 : .76;
      ctx.lineWidth=active ? 2.4 : 1.5;
      if (!active) ctx.setLineDash([6,5]);
      ctx.stroke();
      ctx.restore();
    }

    function drawMarkers() {
      const focusKey = markers.contains(document.activeElement) ? document.activeElement.dataset.tmKey : null;
      const fragment = document.createDocumentFragment();
      const visible = p => p.x>=0 && p.y>=0 && p.x<=width && p.y<=height;
      const dots = points.map(source=>({...screen(source),source})).filter(visible);
      const boxes = [{left:width-63,top:0,right:width,bottom:155}];
      for (const group of groups(dots)) {
        const {x,y,items} = group, source = items[0].source;
        const weight = clamp(Number(source.weight)||0,0,1);
        const cluster=items.length>1;
        const tint = items.every(item=>item.source.color===source.color) ? color(source.color) : '#d4edff';
        const label = cluster ? String(items.length) : String(source.label || '\u2022');
        const title = cluster ? 'Inspect '+items.length+' nearby measurements' : source.title || label;
        // Screen-sized hexagons indicate a sample, not an inferred polygon
        // of market coverage. Clusters remain neutral until inspected.
        if (!cluster) {
          const radius=23+weight*9;
          ctx.save();
          ctx.beginPath();
          for (let i=0;i<6;i++) {
            const angle=i*PI/3;
            ctx.lineTo(x+radius*Math.cos(angle),y+radius*Math.sin(angle));
          }
          ctx.closePath();
          ctx.fillStyle=ctx.strokeStyle=color(source.color);
          ctx.globalAlpha=.13+weight*.24;
          ctx.fill();
          ctx.globalAlpha=.52+weight*.38;
          ctx.stroke();
          ctx.restore();
        }
        const node = button(fragment,'tm-dot',title,'',trigger=>{
          if (cluster) showChoices(items,trigger);
          else { closeMenu(); onPoint?.(source); }
        });
        node.dataset.tmKey='p:'+source.lat+','+source.lon;
        node.style.setProperty('--tm-color',tint);
        node.style.setProperty('--tm-size',(cluster ? 32 : 25+weight*11)+'px');
        node.style.setProperty('--tm-halo',(cluster ? 4 : 2+weight*6)+'px');
        node.classList.toggle('tm-bundle',cluster);
        add(node,'span','',label);
        place(node,x,y);
        boxes.push({left:x-23,top:y-23,right:x+23,bottom:y+23});
      }
      // Keep a pin at the true area centre, with a short leader to a label
      // offset away from evidence markers. Selected areas get first choice.
      for (const area of [...areas].sort((a,b)=>Number(b.id===selected)-Number(a.id===selected))) {
        const p = screen(area);
        if (!visible(p)) continue;
        const w = Math.max(40,Math.min(156,width-72,Math.max(108,area.name.length*9+26,(area.label||'').length*8+29)));
        // Search near the centre first, then the ring's perimeter. A chip
        // may sit outside the area, so always connect it to the true pin.
        const candidates = [];
        for (const step of [1,2,3,4,5]) {
          const dy = 54*step;
          candidates.push([0,-dy],[0,dy],[-dy*1.35,0],[dy*1.35,0]);
          for (const l of [-1,1]) for (const k of [-1,1]) candidates.push([dy*l,dy*k]);
        }
        const placed = candidates.map(([dx,dy])=>({
          x:clamp(p.x+dx,w/2+6,width-w/2-6),y:clamp(p.y+dy,29,height-56),
        })).find(({x,y})=>!boxes.some(b=>x+w/2>b.left && x-w/2<b.right && y+26>b.top && y-26<b.bottom));
        if (!placed) continue;
        const {x,y}=placed;
        boxes.push({left:x-w/2,top:y-24,right:x+w/2,bottom:y+24});
        const label = area.name+(area.label?' \u00b7 '+area.label:'');
        const chip = button(fragment,'tm-chip',label,'',()=>{ closeMenu(); onSelect?.(area.id); });
        chip.dataset.tmKey='a:'+area.id;
        chip.style.maxWidth=w+'px';
        chip.setAttribute('aria-pressed',String(area.id===selected));
        chip.style.setProperty('--tm-color',color(area.color));
        add(chip,'strong','',area.name);
        if (area.label) add(chip,'small','',area.label);
        place(chip,x,y);
        ctx.save();
        ctx.strokeStyle=ctx.fillStyle=color(area.color);
        ctx.beginPath(); ctx.moveTo(x,y); ctx.lineTo(p.x,p.y); ctx.stroke();
        ctx.beginPath(); ctx.arc(p.x,p.y,3.5,0,2*PI); ctx.fill();
        ctx.restore();
      }
      markers.replaceChildren(fragment);
      if (focusKey) [...markers.children].find(b=>b.dataset.tmKey===focusKey)?.focus({preventScroll:true});
    }

    function draw() {
      redraw=0;
      if (disposed || !width || !height) return;
      if (streetMode) {
        drawTiles(false);
        clearTimeout(tileTimer);
        tileTimer=setTimeout(()=>drawTiles(true),180);
      }
      grid();
      drawCounties();
      for (const a of areas) outline(a);
      drawMarkers();
    }
    function schedule() {
      if (!disposed && !redraw) redraw=requestAnimationFrame(draw);
    }
    function resize() {
      width=root.clientWidth;
      height=root.clientHeight;
      if (!width || !height) return;
      const ratio=Math.min(window.devicePixelRatio||1,2);
      overlay.width=Math.round(width*ratio);
      overlay.height=Math.round(height*ratio);
      ctx.setTransform(ratio,0,0,ratio,0,0);
      map?.resize();
      if (initial && (areas.length || points.length)) fit();
      schedule();
    }
    function render(data={}) {
      closeMenu();
      areas=(data.areas || []).filter(a=>valid(a) && Number.isFinite(a.radiusKm) && (a.radiusKm>0 || (a.pointOnly && a.radiusKm===0)));
      points=(data.points || []).filter(valid);
      selected=data.selected??null;
      if (initial && width && height && (areas.length || points.length)) fit();
      schedule();
    }

    function pick(point) {
      if (!menu.hidden) { closeMenu(); return; }
      const inside=areas.filter(a=>{
        const d = Math.sin((point.lat-a.lat)*DEG/2)**2+
          Math.cos(point.lat*DEG)*Math.cos(a.lat*DEG)*Math.sin((point.lon-a.lon)*DEG/2)**2;
        return 2*EARTH*Math.asin(Math.sqrt(clamp(d,0,1)))<=a.radiusKm;
      }).sort((a,b)=>a.radiusKm-b.radiusKm);
      if (inside.length) onSelect?.(inside[0].id);
      else onPin?.({lat:+point.lat.toFixed(6),lon:+point.lon.toFixed(6)});
    }

    function fallback() {
      root.dataset.engine='mercator';
      surface.replaceChildren();
      surface.tabIndex=0;
      let drag=null;
      listen(surface,'pointerdown',event=>{
        if (event.button!==0) return;
        surface.setPointerCapture(event.pointerId);
        drag={x:event.clientX,y:event.clientY,center:project(view)};
      });
      listen(surface,'pointermove',event=>{
        if (!drag) return;
        const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
        if (Math.hypot(dx,dy)>4) {
          drag.moved=true;
          setView({...unproject({x:drag.center.x-dx/size(),y:drag.center.y-dy/size()}),zoom:view.zoom});
        }
      });
      listen(surface,'pointerup',event=>{
        const rect=surface.getBoundingClientRect();
        if (drag && !drag.moved) pick(at(event.clientX-rect.left,event.clientY-rect.top));
        drag=null;
      });
      listen(surface,'pointercancel',()=>{drag=null;});
      listen(surface,'wheel',event=>{
        event.preventDefault();
        const rect=surface.getBoundingClientRect();
        zoom(-Math.sign(event.deltaY)*.4,event.clientX-rect.left,event.clientY-rect.top);
      },{passive:false});
    }

    button(controls,'tm-plus','Zoom in','+',()=>zoom(1));
    button(controls,'tm-minus','Zoom out','\u2212',()=>zoom(-1));
    button(controls,'tm-fit','Fit all territories','',()=>fit());
    surface.tabIndex=0;
    surface.setAttribute('aria-label','Map. Arrow keys pan, plus and minus zoom, Enter selects the center.');
    listen(root,'keydown',event=>{
      if (event.key==='Escape' && !menu.hidden) { closeMenu(true); return; }
      if (event.target!==surface && event.target!==map?.getCanvas()) return;
      const move={ArrowLeft:[-80,0],ArrowRight:[80,0],ArrowUp:[0,-80],ArrowDown:[0,80]}[event.key];
      if (move) setView({...at(width/2+move[0],height/2+move[1]),zoom:view.zoom});
      else if (event.key==='+' || event.key==='=') zoom(1);
      else if (event.key==='-') zoom(-1);
      else if (event.key==='Enter') pick(view);
      else return;
      event.preventDefault();
    });
    try {
      if (!window.WebGL2RenderingContext) throw Error('WebGL unavailable');
      if (!document.querySelector('link[href*="/static/vendor/maplibre-gl.css"]')) {
        const link=add(document.head,'link');
        link.rel='stylesheet';
        link.href='/static/vendor/maplibre-gl.css';
      }
      const {Map:NativeMap}=await import('/static/vendor/maplibre-gl.mjs');
      map = new NativeMap({
        container:surface,center:[view.lon,view.lat],zoom:view.zoom,minZoom:0,maxZoom:19,
        attributionControl:false,keyboard:false,dragRotate:false,pitchWithRotate:false,doubleClickZoom:false,
        maxPitch:0,touchPitch:false,trackResize:false,
        style:{version:8,sources:{},layers:[{id:'base',type:'background',paint:{'background-color':'#0a1d31'}}]},
      });
      map.touchZoomRotate.disableRotation();
      map.getCanvas().tabIndex=-1;
      root.dataset.engine='maplibre';
      map.on('move',()=>{
        if (!map) return;
        const center=map.getCenter();
        view={lat:center.lat,lon:center.wrap().lng,zoom:map.getZoom()};
        schedule();
      });
      map.on('click',event=>pick(at(event.point.x,event.point.y)));
      map.on('webglcontextlost',()=>{
        const old=map;
        map=null;
        old?.remove();
        fallback();
        resize();
      });
    } catch {
      map?.remove();
      map=null;
      fallback();
    }
    const observer=new ResizeObserver(resize);
    observer.observe(root);
    resize();
    function destroy() {
      disposed=true;
      observer.disconnect();
      listener.abort();
      cancelAnimationFrame(redraw);
      clearTimeout(tileTimer);
      clearTimeout(messageTimer);
      map?.remove();
      root.remove();
    }
    return {render,fit,streets,destroy};
  };
})();

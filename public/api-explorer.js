// Documentation only. The only requests made here are same-origin catalog reads.
(()=>{
  const root=document.getElementById('api-explorer');
  if(!root)return;
  const get=id=>root.querySelector('#ae-'+id);
  const query=get('query'),kind=get('kind'),method=get('method');
  const more=get('more'),results=get('results'),status=get('status');
  const browse=get('browse'),coverage=get('report-status');
  const labels={available:'Available',partial:'Partial',not_available:'Unavailable'};
  const entries=[],errors=[];
  let limit=12;
  const element=(tag,label)=>{
    const node=document.createElement(tag);
    node.textContent=label;
    return node;
  };
  const normalize=value=>String(value||'').toLowerCase().replace(/[-_/.]+/g,' ');
  function entry(group,verb,name,summary,terms,data){
    entries.push({group,verb,name,summary,data,index:normalize([name,summary,terms,verb].join(' '))});
  }
  function schemaLink(name,label){
    const link=element('a',label);
    link.href='/api/v1/catalog/'+name.split('/').map(encodeURIComponent).join('/')+'/schema';
    link.setAttribute('aria-label',label+' for '+name);
    return link;
  }
  const reportName=name=>typeof name==='string'&&/^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)?$/i.test(name);
  function reportDetails(card,report){
    const info=element('p',report.catalog+' · '+report.toolkit+' · '+report.cost_class.replace(/_/g,' '));
    const links=element('p','');
    links.append(schemaLink(report.name,'View schema'));
    if(reportName(report.closest)&&['available','partial'].includes(report.closest_status)){
      links.append(' · Related report ',schemaLink(report.closest,report.closest),' ('+labels[report.closest_status]+')');
    }
    card.append(info,links);
  }
  const render=()=>{
    const tokens=normalize(query.value).trim().split(/\s+/);
    const reports=kind.value==='REPORT';
    get('coverage').hidden=!reports;
    get('method-field').hidden=reports;
    const hits=entries.filter(x=>(kind.value ? x.group===kind.value : x.group!=='REPORT') &&
      (reports ? !coverage.value||x.data.status===coverage.value : !method.value||x.verb===method.value) &&
      tokens.every(word=>x.index.includes(word)));
    const count=Math.min(hits.length,limit);
    const note=hits.length?count+' of '+hits.length+' matches':'No matches. Clear a filter or try another term.';
    status.textContent=[note,...errors].join(' · ');
    const items=document.createDocumentFragment();
    for(const {group,verb,name,summary,data} of hits.slice(0,limit)){
      const card=document.createElement('details');
      const title=document.createElement('summary');
      const badge=element('b',verb);
      badge.dataset.kind=group;
      title.append(badge,element('code',name));
      const detail=element('p',summary);
      if(group==='REPORT'){
        badge.dataset.status=data.status;
        if(data.reason)title.append(element('span',data.reason));
        card.append(title);
        if(summary&&summary!==data.reason)card.append(detail);
        reportDetails(card,data);
        items.append(card);
        continue;
      }
      const schema=element('pre','');
      card.addEventListener('toggle',()=>{
        if(card.open&&!schema.textContent)schema.textContent=JSON.stringify(data,null,2);
      });
      card.append(title,detail,schema);
      items.append(card);
    }
    results.replaceChildren(items);
    more.hidden=count>=hits.length;
  };
  browse.addEventListener('click',()=>{
    kind.value='REPORT';method.value='';coverage.value='';limit=12;
    render();query.focus();
  });
  for(const control of [query,kind,method,coverage])control.addEventListener('input',()=>{
    limit=12;
    if(control===kind)method.value='';
    if(control===method&&method.value)kind.value=method.value.startsWith('MCP')?'MCP':'REST';
    render();
  });
  more.addEventListener('click',()=>{
    const prior=limit;
    limit+=12;render();
    results.children[prior]?.querySelector('summary')?.focus();
  });
  async function collect(group,path){
    try{
      const response=await fetch(path,{headers:{accept:'application/json'},credentials:'same-origin'});
      if(group!=='REST' && response.status===401){get('auth').hidden=false;return;}
      if(!response.ok)throw Error();
      const data=await response.json();
      if(group==='REST'){
        for(const [url,pathItem] of Object.entries(data.paths))for(const [key,definition] of Object.entries(pathItem)){
          if(!['get','post','delete','put','patch'].includes(key))continue;
          entry(group,key.toUpperCase(),url,definition.summary,[definition.operationId,...definition.tags||[],definition.description].join(' '),definition);
        }
      }else if(group==='REPORT'){
        for(const report of data.reports){
          if(!reportName(report.name)||!Object.hasOwn(labels,report.status))continue;
          const terms=[report.title,report.catalog,report.toolkit,report.rankhub_tool,report.tab,
            report.status,report.usage,report.reason,report.closest].join(' ');
          entry(group,labels[report.status],report.name,report.description,terms,report);
        }
        get('report-option').hidden=false;
        browse.hidden=false;
      }else for(const tool of data.tools){
        entry(group,tool.annotations?.readOnlyHint?'MCP read':'MCP action',tool.name,tool.description,
          Object.keys(tool.inputSchema.properties||{}).join(' '),tool.inputSchema);
      }
    }catch{errors.push(group+' directory unavailable. Reload to retry.');}
  }
  Promise.all([collect('REST','/api/v1/openapi.json'),collect('MCP','/api/v1/mcp-tools'),collect('REPORT','/api/v1/catalog')]).then(()=>{
    entries.sort((a,b)=>a.group.localeCompare(b.group)||a.name.localeCompare(b.name)||a.verb.localeCompare(b.verb));
    render();
  });
})();

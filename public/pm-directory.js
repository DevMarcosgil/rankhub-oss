// The server renders only authorized links. Guides reorder copies of those links,
// never assemble a URL or grant access. With scripts off, the full directory remains.
(()=>{
  const box=document.querySelector('[data-pm-filter]');
  const guide=document.querySelector('[data-pm-guide]');
  const directory=document.querySelector('#pm-directory');
  if(!box||!guide||!directory)return;
  const search=box.querySelector('input');
  const picker=box.querySelector('select');
  const synonyms={
    trust:'escrow trust account security deposit reconcile three way',
    organizer:'audit log calendar history custom fields',
    integrations:'export csv automation webhooks api mcp delivery retry subscriptions work queues',
    'bank-feed':'simplefin bank feeds statements ofx signed adapter matching reconciliation',
    distributions:'split draw payout transfer contribution owner settlement',
    packets:'report packet owner delivery scheduled',
    moves:'move in move out electricity utilities internet keys insurance handover',
    'lease-folders':'share withdraw files folders document access revoke',
    'local-forms':'templates versions agreements documents legal jurisdictions statewide city disclosures notices rent increases',
    vendors:'scan receipt accounts payable ap bill ocr purchase approval installments verification vendor partial payment',
    equipment:'assets stock inventory parts supplies preventive maintenance service due',
    'leasing-calls':'phone transcript voice dial callback',
    'property-ledger':'accounting general ledger gl balance sheet chart of accounts intercompany corporate cash accrual',
    'year-end':'tax accounting bank feeds reconciliation 1099 filing',
    applications:'guest card applicant prospect lead coapplicant',
    association:'hoa board homeowners association dues violations',
    recoveries:'commercial cam common area maintenance utility billing billback',
    'renewal-desk':'rent increase price change renew',
    'rent-comparison':'comps pricing comparable market',
    'rent-review':'past due arrears late payment receipts',
    'fee-plans':'waive late fee charges',
    'repair-desk':'triage emergency maintenance repair dispatch',
    sanctions:'watchlist ofac sdn aliases',
    beds:'roommate bed assignment student dorm',
    installments:'payment plan deferral',
    'field-notes':'offline mobile checklist',
    listings:'vacancy syndication marketing renter page partner publication xml json checks correction',
    'resident-inbox':'tenant messages communication survey',
    signatures:'e signature sign document access code signer',
  };
  const normalize=value=>value.toLowerCase().replace(/[-_/]+/g,' ').trim();
  const byTool=new Map();
  const groups=[...directory.querySelectorAll('section')].map(section=>({
    section,rows:[...section.querySelectorAll('a')].map(link=>{
      const slug=new URL(link.href).pathname.split('/').pop();
      if(!byTool.has(slug))byTool.set(slug,link);
      const parts=[section.querySelector('h3'),link.querySelector('b'),link.querySelector('small')];
      return {link,text:normalize(parts.map(el=>el.textContent).join(' ')+' '+(synonyms[slug]||''))};
    }),
  }));
  const guides=[
    ['fill','Fill a vacancy',['units','listings','leasing-desk','applications','local-forms','signatures','leases']],
    ['move','Move in a resident',['leases','moves','inspections','lease-folders','resident-inbox']],
    ['repair','Handle a repair',['maintenance','repair-desk','approvals','equipment','vendors']],
    ['late','Follow up on unpaid rent',['rent-review','installments','collections','resident-inbox']],
    ['renew','Review a renewal',['rent-comparison','forecast','renewal-desk','local-forms','leases']],
    ['turn','Prepare a move-out',['leases','moves','inspections','turns','trust']],
    ['close','Close the month',['rent-review','vendors','bank-feed','trust','property-ledger','owner-review','distributions','packets']],
  ];
  const paths=new Map();
  for(const [value,label,slugs] of guides){
    const links=slugs.map(slug=>byTool.get(slug)).filter(Boolean);
    if(links.length<2||!byTool.has(slugs[0]))continue;
    paths.set(value,{label,links});
    picker.add(new Option(label,value));
  }
  box.querySelector('[data-pm-guide-picker]').hidden=!paths.size;
  const status=box.querySelector('[role=status]');
  function update(){
    const path=paths.get(picker.value);
    const list=guide.querySelector('ol');
    list.replaceChildren();
    guide.hidden=!path;
    directory.hidden=!!path;
    if(path){
      guide.querySelector('h3').textContent=path.label;
      for(const link of path.links){
        const item=document.createElement('li');
        const clone=link.cloneNode(true);
        clone.hidden=false;
        item.append(clone);
        list.append(item);
      }
      status.textContent=path.links.length+' steps';
      return;
    }
    const words=normalize(search.value).split(/\s+/);
    let shown=0;
    for(const {section,rows} of groups){
      const initial=shown;
      for(const {link,text} of rows){
        link.hidden=!words.every(word=>text.includes(word));
        if(!link.hidden)shown++;
      }
      section.hidden=shown===initial;
    }
    status.textContent=shown?shown+(shown===1?' tool':' tools'):'No matches. Try a shorter search.';
  }
  box.hidden=false;
  search.addEventListener('input',()=>{picker.value='';update();});
  picker.addEventListener('change',()=>{search.value='';update();});
  box.querySelector('button').addEventListener('click',()=>{search.value='';picker.value='';update();search.focus();});
  update();
})();

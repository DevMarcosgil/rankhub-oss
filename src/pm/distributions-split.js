// Keep both sides in the bank's direction. All the cents must be assigned.
// A contact tag is binding. Never guess an owner from display order, fuzzy
// amounts, memo text or a subset of lines that happens to add up.
export function resolveSplit(total,lines,allocations){
  if(!Number.isSafeInteger(total) || !total || lines.length<2 || !allocations.length) return null;
  const exact=rows=>new Set(rows.map(r=>r.id)).size===rows.length &&
    rows.every(r=>Number.isSafeInteger(r.id) && r.id>0 && Number.isSafeInteger(r.amount) && Math.sign(r.amount)===Math.sign(total)) &&
    rows.reduce((sum,r)=>sum+BigInt(r.amount),0n)===BigInt(total);
  if(!exact(lines) || !exact(allocations) ||
    lines.some(r=>r.bank || r.vendor || !['equity','liability'].includes(r.type))) return null;
  const assigned=new Map();
  const remaining=new Set(allocations);
  function attach(a,parts){
    if(!a || !remaining.delete(a) || !parts.length) return false;
    assigned.set(a.id,parts);
    return true;
  }
  function pair(parts,receipts){
    if(!parts.length) return true;
    if(receipts.length===1 && parts.reduce((sum,p)=>sum+p.amount,0)===receipts[0].amount)
      return attach(receipts[0],parts);
    // Each other match must be exact and unique on both sides. No attempt to
    // partition an unlabelled group of amounts into arbitrary owner subtotals.
    const byAmount=new Map();
    for(const receipt of receipts)
      byAmount.set(receipt.amount,byAmount.has(receipt.amount)?null:receipt);
    for(const part of parts) if(!attach(byAmount.get(part.amount),[part])) return false;
    return true;
  }
  const tagged=new Map(),unmarked=[];
  for(const line of lines){
    if(!line.contact){unmarked.push(line);continue;}
    if(!tagged.has(line.contact)) tagged.set(line.contact,[]);
    tagged.get(line.contact).push(line);
  }
  for(const [contact,parts] of tagged)
    if(!pair(parts,allocations.filter(a=>a.contact===contact))) return null;
  if(!pair(unmarked,[...remaining]) || remaining.size) return null;
  return assigned;
}

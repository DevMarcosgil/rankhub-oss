// Compare only the owner's declared observation set. No extrapolation to
// population, demographics, listing opportunity or neighborhood suitability.
const key=s=>s.normalize('NFC').trim().toLocaleLowerCase('en-US');
export function compareNeighborhoods(current,previous) {
  const prior=new Map(previous.map(p=>[key(p.name),p]));
  const valid=a=>Number.isFinite(a.turnoverPct)&&a.stock>0&&a.trailingClosed>=10;
  const rates=current.filter(valid).map(a=>a.turnoverPct).sort((a,b)=>a-b);
  const medianRate=rates.length<3?null:(rates[Math.floor((rates.length-1)/2)]+rates[Math.floor(rates.length/2)])/2;
  const areas=current.map((a,index)=>{
    const last=prior.get(key(a.name));
    const change=last==null?null:a.closed-last.closed;
    const faster=valid(a)&&medianRate!=null&&a.turnoverPct>medianRate;
    const supply=Number.isFinite(a.supplyMonths)&&a.active!=null;
    const opportunity=faster && supply && a.supplyMonths<3 && a.closed>=5;
    const next=opportunity?['Test a seller education campaign','Verify the listing pool, check active competition and compare a public market guide with your current inquiry rate. Cap spend before launch.']:
      !valid(a)?['Verify turnover coverage','Check the export window and housing units for this exact area. Thin annual samples stay out of peer rankings.']:
      !supply?['Complete the inventory snapshot','Import an authorized snapshot with active listings before estimating supply.']:
      a.supplyMonths>=6?['Study pricing and absorption','Compare time on market and recent price changes. Review buyer representation capacity before expanding.']:
      ['Check the local comparison','Review the prior month and longer seasonal history. Test one service or useful local guide and measure qualified inquiries.'];
    return {...a,id:index+1,change,faster,opportunity,next};
  });
  return {areas,medianRate,peerCount:rates.length};
}

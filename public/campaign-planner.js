(function(){
  'use strict';
  const out=document.querySelector('output[data-forecast]');
  if(!out) return;
  const form=out.closest('form');
  const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
  const cash=n=>usd.format(n/100);
  function update(){
    const [cap,margin,wins,hours,goal]=['cap','margin','wins','hours','goal'].map(k=>{
      const input=form.elements.namedItem(k);
      return input.validity.valid?input.valueAsNumber:NaN;
    });
    if(![cap,margin,wins,hours,goal].every(Number.isFinite)||wins>goal||goal>1000000){
      out.textContent='Complete the goals and limits. Wins must fit within the qualified lead goal.';
      return;
    }
    const cost=Math.round(cap*100), unit=Math.round(margin*100);
    const expected=unit*wins-cost;
    const low=Math.floor(wins/2);
    out.textContent='At full spend, '+Math.ceil(cost/unit)+' wins cover the budget. At goal, '+cash(expected)+
      ' remains before overhead, or '+cash(Math.round(expected/hours))+' per planned hour. At half the wins rounded down ('+
      low+'), '+cash(unit*low-cost)+' remains. Required close rate '+Math.round(wins/goal*1000)/10+'%.';
  }
  form.addEventListener('input',update);
  update();
})();

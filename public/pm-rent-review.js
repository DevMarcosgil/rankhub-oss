const printRent = document.querySelector('[data-print-rent]');
if(printRent) {
  printRent.hidden=false;
  printRent.addEventListener('click',()=>window.print());
  let closed=[];
  window.addEventListener('beforeprint',()=>{
    closed=Array.from(document.querySelectorAll('.pm-rent-review details:not([open])'));
    for(const item of closed) item.open=true;
  });
  window.addEventListener('afterprint',()=>{
    for(const item of closed) item.open=false;
    closed=[];
  });
}

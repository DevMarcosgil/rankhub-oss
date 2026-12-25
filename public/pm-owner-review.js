(()=>{
const printStatement=document.querySelector('[data-print-statement]');
if(printStatement) {
  printStatement.hidden=false;
  printStatement.addEventListener('click',()=>window.print());
}
const form=document.querySelector('[data-pm-preview]');
if(form) {
  const sync=()=>{
    const manual=form.elements.rentSource.value==='manual';
    form.elements.rent.disabled=!manual;
    form.elements.rent.required=manual;
  };
  sync();
  form.elements.rentSource.addEventListener('change',sync);
  form.addEventListener('input',()=>{
    const result=document.querySelector('[data-pm-result]');
    if(result) result.hidden=true;
    if(printStatement) printStatement.hidden=true;
  });
}
})();

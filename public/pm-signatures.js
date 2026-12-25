(() => {
  const box=document.querySelector('[data-invite]');
  const copy=document.querySelector('[data-copy-signature-link]');
  const status=document.querySelector('[data-copy-status]');
  if(!box||!copy||!status) return;
  copy.hidden=false;
  copy.addEventListener('click',async()=>{
    try{
      await navigator.clipboard.writeText(box.value);
      status.textContent='Copied. Share privately with this signer.';
    }catch{
      box.focus();
      box.select();
      status.textContent='Link selected. Use Copy to put it on your clipboard.';
    }
  });
})();

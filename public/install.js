// This page owns the browser's single-use install event. Keep the manual
// instructions available if a prompt is declined or platform policy forbids it.
(() => {
  const button=document.querySelector('[data-install-prompt]');
  const status=document.querySelector('[data-install-status]');
  if(!button||!status)return;
  let pending=null;
  let installed=false;
  function done(){
    installed=true;
    pending=null;
    button.hidden=true;
    status.textContent='RankHub Business is installed. Open it from your apps.';
  }
  if(window.matchMedia('(display-mode: standalone)').matches||navigator.standalone===true){
    status.textContent='You’re using RankHub in an app window.';
    return;
  }
  window.addEventListener('beforeinstallprompt',e=>{
    if(installed)return;
    e.preventDefault();
    pending=e;
    button.hidden=false;
    button.disabled=false;
    status.textContent='Your browser can install RankHub on this device.';
  });
  window.addEventListener('appinstalled',done);
  button.addEventListener('click',async()=>{
    const event=pending;
    if(!event||installed)return;
    pending=null;
    button.disabled=true;
    try{
      await event.prompt();
      const result=await event.userChoice;
      if(!installed&&!pending)status.textContent=result?.outcome==='accepted'
        ?'Installation requested. Check your apps for RankHub Business.'
        :'Installation cancelled. You can try again from the browser menu.';
    }catch{
      if(!installed&&!pending)status.textContent='The install prompt could not open. Try the steps for your device below.';
    }finally{
      if(!pending)button.hidden=true;
    }
  });
})();

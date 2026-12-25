(() => {
  function loadLocal(prefix,limit) {
    const file = document.getElementById(prefix+'-file');
    if (!file) return;
    document.getElementById(prefix+'-picker').hidden = false;
    const text = document.querySelector('#'+prefix+'-form textarea[name="csv"]');
    const status = document.getElementById(prefix+'-status');
    file.addEventListener('change', async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      text.value = '';
      if (chosen.size>limit) {
        status.textContent = 'Choose a file up to '+limit.toLocaleString('en-US')+' bytes.';
        return;
      }
      try {
        const data = new TextDecoder('utf-8',{ fatal:true }).decode(await chosen.arrayBuffer());
        if (file.files[0]!==chosen) return;
        text.value = data;
        status.textContent = 'Loaded locally. Check the fields before continuing.';
      } catch {
        status.textContent = 'This file could not be read. Choose a UTF-8 file.';
      }
    });
  }
  loadLocal('rs',400000);
  loadLocal('rs-stock',150000);
})();

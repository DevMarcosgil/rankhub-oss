(() => {
  const form = document.getElementById('claim-packet');
  const result = document.getElementById('packet-result');
  const status = document.getElementById('packet-status');
  const button = form.querySelector('button');
  const frame = document.getElementById('packet-frame');
  const open = document.getElementById('packet-open');
  const download = document.getElementById('packet-download');
  const uploads = document.getElementById('selected-uploads');
  const token = document.querySelector('meta[name="csrf-token"]')?.content;
  if (!token) {
    status.textContent = 'Reload this page before building a packet.';
    return;
  }
  let url, revision = 0;
  const clear = () => {
    if (url) URL.revokeObjectURL(url);
    url = null;
    result.hidden = true;
    frame.removeAttribute('src');
    open.removeAttribute('href');
    download.removeAttribute('href');
  };
  form.addEventListener('change', () => {
    revision++;
    clear();
    status.textContent = '';
    if (uploads) uploads.replaceChildren(...Array.from(form.elements.attachment?.files || [], file => {
      const li = document.createElement('li');
      li.textContent = file.name;
      return li;
    }));
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled) return;
    const snapshot = revision;
    clear();
    status.textContent = 'Building your packet…';
    button.disabled = true;
    try {
      const res = await fetch(form.action, {
        method: 'POST', body: new FormData(form), headers: { Accept: 'application/json, application/pdf', 'X-CSRF-Token': token },
        credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      });
      if (!res.ok || !res.headers.get('Content-Type')?.startsWith('application/pdf')) {
        const error = await res.json().catch(() => ({}));
        throw new Error(error.message || 'The packet could not be created. Reload and try again.');
      }
      const blob = await res.blob();
      if (revision !== snapshot) return;
      url = URL.createObjectURL(blob);
      frame.src = url;
      open.href = url;
      download.href = url;
      download.download = form.dataset.filename;
      result.hidden = false;
      status.textContent = 'Preview ready. No files were sent.';
      result.focus();
    } catch (err) {
      if (revision === snapshot) status.textContent = err.message || 'The packet could not be built.';
    } finally { button.disabled = false; }
  });
  window.addEventListener('pagehide', clear);
  button.disabled = false;
})();

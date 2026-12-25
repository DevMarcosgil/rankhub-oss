// Private uploads require a CSRF header before the server starts buffering bytes.
document.querySelectorAll('.twin form[method="post"]').forEach(form => {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const button = form.querySelector('button');
    const message = form.querySelector('[role=alert]') || document.createElement('p');
    message.setAttribute('role', 'alert');
    message.textContent = 'Saving…';
    form.append(message);
    form.setAttribute('aria-busy', 'true');
    button.disabled = true;
    try {
      const data = new FormData(form);
      const body = form.enctype === 'multipart/form-data' ? data : new URLSearchParams(data);
      const response = await fetch(form.getAttribute('action'), {
        method: 'POST', credentials: 'same-origin', body, redirect: 'follow',
        headers: { 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]').content },
      });
      if (!response.ok) {
        const details = await response.json().catch(() => ({}));
        message.textContent = details.message || details.error || 'Could not save. Check your files and try again.';
        return;
      }
      if (!response.redirected || new URL(response.url).pathname !== '/ros/grow/twin') {
        message.textContent = 'Your session changed. Sign in and reopen this page.';
        return;
      }
      const action = data.get('action');
      window.history.replaceState(null, '', response.url + (['setup', 'revoke'].includes(action) ? '' : '#library'));
      window.location.reload();
    } catch {
      message.textContent = 'Connection interrupted. Reload to check the saved state before trying again.';
    } finally {
      form.removeAttribute('aria-busy');
      button.disabled = false;
    }
  });
});

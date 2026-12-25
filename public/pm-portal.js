// Resident inspection photos stay on the same item so unsaved answers survive an upload.
(() => {
  const root = document.querySelector('.tenant-portal[data-portal-base]');
  if (!root) return;
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content || '';
  const uuid = () => {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  };
  root.querySelectorAll('input[data-photo-item]').forEach(input => {
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      const row = input.closest('li');
      const status = row.querySelector('[data-photo-status]');
      const submit = row.querySelector('button[type=submit]');
      input.disabled = true;
      submit.disabled = true;
      status.hidden = false;
      status.textContent = 'Uploading photo…';
      try {
        const data = new FormData();
        data.append('client_uuid', uuid());
        data.append('inspection_id', input.dataset.photoInspection);
        data.append('item_id', input.dataset.photoItem);
        data.append('original', file);
        const response = await fetch(root.dataset.portalBase + '/inspection/photo', {
          method: 'POST', body: data, headers: { 'x-csrf-token': csrf },
        });
        const result = await response.json();
        if (!response.ok || !result.id) {
          status.textContent = result.message || 'The photo could not be added. Please try again.';
          return;
        }
        const photo = document.createElement('img');
        photo.src = root.dataset.portalBase + '/thumb/' + encodeURIComponent(result.id);
        photo.alt = 'Your photo';
        photo.width = 120;
        status.before(photo);
        status.textContent = 'Photo saved. You can now complete this item.';
      } catch {
        status.textContent = 'Could not confirm the upload. Refresh to check before trying again.';
      } finally {
        input.disabled = false;
        submit.disabled = false;
        input.value = '';
      }
    });
  });
})();

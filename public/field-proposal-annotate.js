// Open the job photo editor without navigating away from an unsaved proposal.
import { annotator } from './photo-editor.js';

const dialog = document.querySelector('[data-mark-dialog]');
const template = document.querySelector('[data-mark-template]');
if (dialog && template) {
  const body = dialog.querySelector('[data-mark-body]');
  let current;
  dialog.querySelector('[data-mark-done]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { current?.abort(); body.replaceChildren(); });
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-mark-photo]');
    if (!button || dialog.open) return;
    const id = button.dataset.markPhoto;
    const { project, job, workspace } = dialog.dataset;
    const source = '/api/v1/field/photos/' + encodeURIComponent(id);
    const host = document.createElement('div');
    host.append(template.content.cloneNode(true));
    body.replaceChildren(host);
    const status = host.querySelector('#pe-status');
    status.textContent = 'Loading photo…';
    const request = new AbortController();
    current = request;
    dialog.showModal();
    host.querySelector('[data-pe-close]').addEventListener('click', () => dialog.close());
    try {
      const response = await fetch(source + '?project=' + encodeURIComponent(project), {signal:request.signal});
      if (!response.ok) throw new Error('This photo is unavailable.');
      const photo = await response.json();
      if (request.signal.aborted) return;
      if (String(photo.job_id) !== job || photo.deleted_at || !photo.has_thumb) throw new Error('This photo is unavailable on this job.');
      const editor = annotator({...photo, project, workspace_name:workspace, plain_thumb_url:source + '/thumb?project=' + encodeURIComponent(project)}, host,
        () => { if (!request.signal.aborted) { button.textContent = 'Edit photo markings'; dialog.close(); } },
        () => { status.textContent = 'The photo changed. Close and reopen it to load the current markings.'; });
      await editor.open();
      status.textContent = '';
    } catch (error) { if (!request.signal.aborted) status.textContent = error.message; }
  });
}

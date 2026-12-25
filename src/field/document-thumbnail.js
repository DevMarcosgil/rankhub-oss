// Private first-page previews. Call only after the ordinary download permission checks.
// Queue file reads as well as renders so a grid of large PDFs cannot fill memory with originals.
const images = new Map();
const pending = new Map();
let tail = Promise.resolve();

export async function documentThumbnail(doc, readBytes) {
  const key = [doc.workspace_id, doc.project_id, doc.id, doc.sha256].join('/');
  if (images.has(key)) return images.get(key);
  if (pending.has(key)) return pending.get(key);
  const render = async () => {
    const bytes = await readBytes(doc);
    if (!bytes) return null;
    const { renderThumbnailThreaded } = await import('./plan-raster-thread.js');
    const jpeg = await renderThumbnailThreaded(bytes);
    if (images.size >= 64) images.delete(images.keys().next().value);
    images.set(key, jpeg);
    return jpeg;
  };
  const task = tail.then(render).finally(() => pending.delete(key));
  pending.set(key, task);
  tail = task.catch(() => {});
  return task;
}

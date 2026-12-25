// Reuse the native controls so their pressed state, focus and editor bindings stay together.
function groupTools(parent, label, items) {
  const controls = items.filter(Boolean);
  if (!parent || !controls.length) return;
  const more = document.createElement('details');
  more.className = 'rm-more';
  const summary = document.createElement('summary');
  summary.textContent = label;
  const grid = document.createElement('div');
  grid.className = 'rm-tool-grid';
  grid.append(...controls);
  more.append(summary, grid);
  parent.append(more);
}

const sketch = document.querySelector('.rm-estimate #sk-toolbar');
if (sketch) {
  const primary = ['Rooms', 'Tool', 'Walls', 'Room scan', 'Exterior walls'];
  const groups = Array.from(sketch.children);
  groupTools(sketch, 'More sketch tools', groups.filter(g => !primary.includes(g.getAttribute('aria-label'))));
  const scan = sketch.querySelector('#sk-scan');
  if (scan) sketch.prepend(scan);
  const plans = document.querySelector('.rm-estimate .sk-plans-edit');
  const removePlan = document.querySelector('#sk-del-sketch');
  if (plans && removePlan) plans.append(removePlan);
}

const plan = document.querySelector('.rm-plan #plan-toolbar');
if (plan) {
  const keep = new Set(['plan-scale-btn', 'plan-undo', 'plan-finish', 'plan-save']);
  const mainTools = new Set(['select', 'length', 'area', 'count']);
  const groups = Array.from(plan.children);
  for (const b of plan.querySelectorAll('button')) {
    if (keep.has(b.id) || mainTools.has(b.dataset.tool)) plan.append(b);
  }
  groupTools(plan, 'Labels, snap & more tools', groups);
}

const image = document.querySelector('.rm-editor .r13-image-measure .roofr-measure-tools');
if (image) {
  groupTools(image, 'Pitch & rotation', Array.from(image.children).filter(el =>
    el.matches('[data-img^="rotate-"], [data-img="pitch-all"]') || el.querySelector('#img-pitch-default')));
}

const roof = document.querySelector('.rm-editor .roofr-measure');
if (roof) {
  const tray = roof.querySelector('.rm-tool-grid');
  if (tray) {
    for (const item of ['[data-tool="select"]', '[data-tool="lines"]', '[data-cmd="redo"]']) tray.prepend(roof.querySelector(item));
    const edgeTools = roof.querySelector('#measure-edge');
    if (edgeTools) roof.querySelector('.roofr-measure-tools').after(edgeTools);
  }
}

const tagType = document.querySelector('#rm-tag-type');
if (tagType) {
  const palette = document.querySelector('#measure-edge-palette');
  const active = () => palette.querySelector('[data-paint][aria-pressed="true"]');
  tagType.addEventListener('change', () => {
    const swatch = tagType.value ? Array.from(palette.querySelectorAll('[data-paint]')).find(b => b.dataset.paint === tagType.value) : active();
    swatch?.click();
  });
  // Keyboard shortcuts and the full palette can change the same paint selection.
  new MutationObserver(() => { tagType.value = active()?.dataset.paint || ''; })
    .observe(palette, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
}

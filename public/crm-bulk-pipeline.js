// Cross-pipeline move fix (2026-12-20): on the Bulk tab, the Stage list follows the action. For "Move to a
// stage in another pipeline" it offers the chosen TARGET pipeline's stages (and the target selector is live);
// for every other action it offers the stages of the pipeline the board is showing, as before. Options carry
// data-pipeline from the server render; this only shows/hides them — the server validates the pairing again.
(() => {
  const target = document.querySelector('[data-bulk-target]');
  const stage = document.querySelector('[data-bulk-stage]');
  const op = document.querySelector('[data-bulk-op]');
  if (!target || !stage || !op) return;
  const form = target.closest('form');
  const current = form ? (form.querySelector('input[name="pipeline_id"]') || {}).value : '';
  const apply = () => {
    const cross = op.value === 'pipeline';
    target.disabled = !cross;
    const wanted = String(cross ? target.value : current);
    let firstShown = null;
    stage.querySelectorAll('option').forEach((o) => {
      const show = String(o.dataset.pipeline || '') === wanted;
      o.hidden = !show; o.disabled = !show;
      if (show && !firstShown) firstShown = o;
    });
    if (firstShown && (stage.selectedOptions.length === 0 || stage.selectedOptions[0].disabled)) stage.value = firstShown.value;
  };
  op.addEventListener('change', apply);
  target.addEventListener('change', apply);
  apply();
})();

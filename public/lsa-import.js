// Google LSA import page: a chosen JSON or text file is read in the browser into the text box, then Preview / Import
// post it like a paste. Nothing is uploaded until a button is pressed.
(() => {
  const file = document.querySelector('[data-lsa-file]');
  const box = document.querySelector('[data-lsa-input]');
  if (!file || !box) return;
  file.addEventListener('change', () => {
    const f = file.files && file.files[0];
    if (!f) return;
    if (f.size > 900 * 1024) { alert('That file is more than 900 KB. Split it first.'); file.value = ''; return; }
    f.text().then((t) => { box.value = t; }).catch(() => alert('Could not read that file.'));
  });
})();

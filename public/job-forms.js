(() => {
  const root = document.getElementById('job-forms');
  if (!root) return;
  const printButton = root.querySelector('[data-jf-print]');
  if (printButton) {
    printButton.hidden = false;
    printButton.addEventListener('click', () => window.print());
  }
  const builder = root.querySelector('#form-builder');
  if (!builder) return;
  const rows = builder.querySelector('[data-jf-rows]');
  const add = builder.querySelector('[data-jf-add]');
  const status = builder.querySelector('[role="status"]');
  function refresh() {
    const count = rows.children.length;
    Array.from(rows.children).forEach((row, i) => {
      row.querySelector('[data-jf-number]').textContent = i + 1;
      row.querySelector('.jf-row-tools').hidden = false;
      row.querySelector('[data-jf-up]').disabled = i === 0;
      row.querySelector('[data-jf-down]').disabled = i === count - 1;
      row.querySelector('[data-jf-remove]').disabled = count === 1;
    });
    add.disabled = count >= 40;
  }
  add.hidden = false;
  refresh();
  add.addEventListener('click', () => {
    if (rows.children.length >= 40) return;
    const row = rows.firstElementChild.cloneNode(true);
    row.querySelector('input').value = '';
    row.querySelector('[name="kind"]').value = 'text';
    const visibility = row.querySelector('[name="question_visibility"]');
    if (visibility) visibility.value = 'visible';
    rows.append(row);
    refresh();
    row.querySelector('input').focus();
    status.textContent = 'Question added.';
  });
  rows.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const row = button.closest('fieldset');
    const next = row.nextElementSibling;
    const prev = row.previousElementSibling;
    if (button.hasAttribute('data-jf-remove') && (next || prev)) {
      row.remove();
      (next || prev).querySelector('input').focus();
      status.textContent = 'Question removed.';
    } else {
      if (button.hasAttribute('data-jf-up') && prev) rows.insertBefore(row, prev);
      if (button.hasAttribute('data-jf-down') && next) rows.insertBefore(next, row);
      row.querySelector('input').focus();
      status.textContent = 'Question moved.';
    }
    refresh();
  });
})();

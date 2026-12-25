for (const fieldset of document.querySelectorAll('[data-question-template]')) {
  const picker = fieldset.form.elements.namedItem('template_id');
  const update = () => {
    fieldset.hidden = fieldset.dataset.questionTemplate !== picker.value;
    fieldset.disabled = fieldset.hidden;
  };
  picker.addEventListener('change', update);
  update();
}

const builder = document.getElementById('form-builder');
if (builder) {
  const add = builder.querySelector('[data-add-question]');
  add.hidden = false;
  add.addEventListener('click', () => {
    const fields = builder.querySelectorAll('[data-form-question]');
    const next = fields[0].cloneNode(true);
    next.querySelector('[name="label"]').value = '';
    for (const select of next.querySelectorAll('select')) select.selectedIndex = 0;
    fields[fields.length - 1].after(next);
    next.querySelector('input').focus();
    add.disabled = fields.length + 1 >= 40;
  });
}

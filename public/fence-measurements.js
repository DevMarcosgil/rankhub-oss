import { maxFileBytes, maxRuns, priceNames, readFenceFile, readFenceForm, fenceSketch, formatCents } from './fence-math.js';

function enhance(form) {
  const root = form.closest('.fence');
  const find = selector => root.querySelector(selector);
  const input = name => form.elements.namedItem(name);
  const editor = find('#fn-runs');
  const list = find('#fn-sketches');
  const rowTemplate = editor.firstElementChild.cloneNode(true);
  const lineTemplate = list.firstElementChild.cloneNode(true);
  const error = find('#fn-error');
  const results = find('.fn-results');
  const fileStatus = find('#fn-file-status');
  const file = find('#fn-file');
  let edited = !!input('length_0').value;
  let revision = 0;

  function addRun(data={}) {
    const row = rowTemplate.cloneNode(true);
    for (const control of row.querySelectorAll('[data-field]')) {
      const value = data[control.dataset.field];
      if (control.type === 'checkbox') control.checked = Boolean(value);
      else control.value = value ?? '';
    }
    editor.append(row);
    return row;
  }

  function numberRuns() {
    const count = editor.childElementCount;
    input('count').value = count;
    find('#fn-count').textContent = count + ' / ' + maxRuns;
    find('#fn-add').disabled = count >= maxRuns;
    Array.from(editor.children).forEach((row,index) => {
      row.querySelector('[data-index]').textContent = index + 1;
      for (const control of row.querySelectorAll('[data-field]')) {
        control.name = control.dataset.field + '_' + index;
      }
      const checkbox = row.querySelector('input[type=checkbox]');
      checkbox.disabled = index === 0;
      if (!index) checkbox.checked = false;
      row.querySelector('[data-join]').hidden = !index;
      const remove = row.querySelector('.fn-remove');
      remove.value = 'remove_' + index;
      remove.hidden = count === 1;
      remove.setAttribute('aria-label','Remove run ' + (index+1));
    });
  }

  function draw(result) {
    const { plan, totals, costs } = result;
    find('[data-loop]').textContent = plan.closed ? 'Closed loop' : 'Open layout';
    find('[data-width]').textContent = plan.panelWidth;
    find('[data-waste]').textContent = plan.wastePct;
    for (const el of root.querySelectorAll('[data-total]')) el.textContent = totals[el.dataset.total];
    find('#fn-pricing').hidden = !costs;
    for (const el of root.querySelectorAll('[data-cost]')) el.textContent = formatCents(costs?.[el.dataset.cost]);
    const sketches = fenceSketch(result).map(item => {
      const node = lineTemplate.cloneNode(true);
      for (const field of node.querySelectorAll('[data-sketch]')) field.textContent = item[field.dataset.sketch];
      node.querySelector('.fn-rail').setAttribute('x2',item.end);
      node.querySelector('.fn-end').setAttribute('cx',item.end);
      node.querySelector('.fn-gate').setAttribute('x1',item.gateStart);
      node.querySelector('.fn-gate').setAttribute('x2',item.gateEnd);
      return node;
    });
    list.replaceChildren(...sketches);
    results.hidden = false;
    error.hidden = true;
    find('#fn-live').textContent = totals.orderPanels + ' panels including spares, ' + totals.posts +
      ' posts, ' + totals.gates + ' gates' + (costs ? ', ' + formatCents(costs.totalCents) + ' before tax' : '');
  }

  function refresh() {
    for (const el of root.querySelectorAll('[data-unit]')) el.textContent = input('unit').value;
    try {
      // Some browsers expose a partially typed number as empty. Never treat
      // that as a zero-width opening or a removed price.
      if (Array.from(form.elements).some(el => el.validity?.badInput)) throw new RangeError('Finish entering the number.');
      const result = readFenceForm(Object.fromEntries(new FormData(form)));
      draw(result);
      return true;
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      results.hidden = true;
      error.textContent = err.message;
      error.hidden = false;
      return false;
    }
  }

  function changed() {
    revision++;
    edited = true;
    fileStatus.hidden = true;
    refresh();
  }

  form.addEventListener('input',changed);
  form.addEventListener('submit',event => {
    const action = event.submitter?.value || 'preview';
    if (action === 'csv' || action === 'save') {
      if (!refresh()) event.preventDefault();
      return;
    }
    event.preventDefault();
    if (action === 'add' && editor.childElementCount < maxRuns) {
      const row = addRun();
      numberRuns();
      changed();
      row.querySelector('[data-field=length]').focus();
    } else if (action.startsWith('remove_') && editor.childElementCount > 1) {
      const row = event.submitter.closest('.fn-run');
      const next = row.nextElementSibling;
      const focus = next || row.previousElementSibling;
      if (next) next.querySelector('input[type=checkbox]').checked = false;
      row.remove();
      numberRuns();
      changed();
      focus.querySelector('[data-field=length]').focus();
    } else {
      refresh();
      find('#fn-output').focus();
    }
  });

  find('.fn-files').hidden = false;
  find('#fn-open').addEventListener('click',() => file.click());
  file.addEventListener('change',async () => {
    const selected = file.files[0];
    file.value = '';
    if (!selected) return;
    const version = ++revision;
    try {
      if (selected.size > maxFileBytes) throw new RangeError('Choose a fence plan up to 32 KB.');
      const { plan } = readFenceFile(await selected.text());
      if (version !== revision) return;
      if (edited && !window.confirm('Replace the current measurements with this saved plan?')) return;
      input('unit').value = plan.unit;
      input('panelWidth').value = plan.panelWidth;
      input('wastePct').value = plan.wastePct;
      input('closed').checked = plan.closed;
      for (const name of priceNames) {
        input(name).value = plan.prices ? (plan.prices[name+'Cents']/100).toFixed(2) : '';
      }
      editor.replaceChildren();
      for (const run of plan.runs) addRun(run);
      numberRuns();
      changed();
      fileStatus.textContent = 'Plan opened. Check your measurements and rates for this job.';
    } catch (err) {
      if (version !== revision) return;
      fileStatus.textContent = err instanceof RangeError ? err.message : 'Could not read that plan. Try another file.';
    }
    fileStatus.hidden = false;
  });

  const print = find('#fn-print');
  print.hidden = false;
  print.addEventListener('click',() => { if (refresh()) window.print(); });
  numberRuns();
  if (edited) refresh();
}

const form = document.getElementById('fence-form');
if (form) enhance(form);

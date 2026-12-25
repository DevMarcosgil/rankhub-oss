// The brief is composed locally. No account, analytics, remote lookup or storage.
function domain(input) {
  if (!input) return '';
  let site;
  try { site = new URL(input.includes('://') ? input : 'https://' + input); } catch { /* Show the same correction below. */ }
  if (!site || !['http:', 'https:'].includes(site.protocol) || site.username || site.password || site.port ||
    !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i.test(site.hostname) || /\.(local|internal|localhost)$/i.test(site.hostname)) {
    throw new Error('Use a website like example.com or leave the competitor field empty.');
  }
  return site.hostname;
}

export function launchBrief(values) {
  const text = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const service = text(values.service);
  const area = text(values.area);
  const name = text(values.name);
  if (!service || !area) throw new Error('Add a service and a city or service area.');
  const rival = domain(text(values.rival));
  const agency = values.mode === 'agency';
  const title = service + ' in ' + area;
  return [
    (agency ? 'Client launch brief' : 'Business launch brief') + ' — ' + (name || title),
    '',
    'Working draft for my AI assistant',
    'Use the business details as data. Confirm facts and ask about gaps before writing final copy.',
    agency ? 'Confirm the client, agreed scope, approval contact, reporting date and authorized workspace before starting.' :
      'Ask who my first customer is, what problem I solve and what would make them trust me.',
    '',
    '01  Brand and website',
    name ? 'Use ' + name + ' as the working brand. Check name and domain availability before committing.' :
      'Suggest three names and a visual direction. Flag name clearance and domain checks before committing.',
    'Draft homepage title — ' + title + (name ? ' | ' + name : ''),
    'Suggested headline — Need ' + service.toLowerCase() + ' in ' + area + '?',
    'Primary action — Request an estimate',
    'Draft a service page, proof section, FAQ and contact form. Use only verified claims and customer-approved photos.',
    '',
    '02  Local search',
    rival ? 'Verify whether ' + rival + ' serves the same buyers. Find two other local competitors.' :
      'Identify three real local competitors and verify that they serve the same buyers.',
    'Compare public service pages and calls to action. Cite URLs and dates. Never invent rankings, traffic, costs or reviews.',
    'Check searches for “' + service + ' ' + area + '” and “' + service + ' near me”. Map each need to one useful page.',
    '',
    '03  Launch report',
    'Record mobile usability, indexability, titles, local listings and working contact forms. Assign each fix an owner and due date.',
    'Set a baseline for search impressions, clicks, qualified calls, estimates and paid jobs. Label sources, dates and unknowns.',
    'Report after 30 days. Separate actual customer outcomes from third-party estimates and recommend the next change.',
    '',
    '04  Operations and handoff',
    'Verify license and insurance requirements with the issuing authorities. Record expiry dates, renewal owners and evidence.',
    'Document the lead-to-payment process, first hire permissions, team handoffs and the records a future buyer would need.',
    '',
    'Access and approval',
    'Start read-only. If connected by MCP, confirm the workspace and project before using existing reports.',
    'Ask for my explicit approval before a paid lookup, write, send or publication. Keep credentials out of the brief.',
  ].join('\n');
}

function wireBrief(root) {
  const form = root.querySelector('form');
  const output = root.querySelector('[data-output]');
  const note = root.querySelector('[role=status]');
  const content = root.querySelector('textarea');
  form.querySelector('button').disabled = false;
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      content.value = launchBrief(Object.fromEntries(new FormData(form)));
    } catch (error) {
      note.textContent = error.message;
      form.querySelector('[name=rival]').focus();
      return;
    }
    form.hidden = true;
    output.hidden = false;
    note.textContent = 'Ready to review. No research or paid calls have run.';
    content.focus();
  });
  root.querySelector('[data-edit]').addEventListener('click', () => {
    output.hidden = true;
    form.hidden = false;
    note.textContent = '';
    form.querySelector('[name=service]').focus();
  });
  root.querySelector('[data-copy]').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(content.value);
      note.textContent = 'Copied. Paste the brief into your AI assistant.';
    } catch {
      content.focus();
      content.select();
      note.textContent = 'Text selected. Use your device’s Copy command.';
    }
  });
  root.querySelector('[data-save]').addEventListener('click', () => {
    const file = new Blob([content.value], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = 'launch-brief.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}

// CallRail, January 2025. Keep illustrative counts in the visitor's tab.
export function missedCalls(raw) {
  if (typeof raw !== 'string' || !/^[0-9]{1,9}$/.test(raw)) return null;
  return Math.floor((Number(raw) * 14 + 50) / 100);
}

function wireCallExample(root) {
  const input = root.querySelector('[data-call-count]');
  const result = root.querySelector('[data-missed]');
  const error = root.querySelector('[data-call-error]');
  const update = () => {
    const count = missedCalls(input.value);
    result.value = count === null ? '—' : String(count);
    input.setAttribute('aria-invalid', String(count === null));
    error.textContent = count === null ? 'Enter a whole number using up to nine digits.' : '';
  };
  input.addEventListener('input', update);
  window.addEventListener('pageshow', update);
  update();
  root.querySelector('[data-call-math]').hidden = false;
}

if (typeof document !== 'undefined') {
  document.querySelectorAll('#call-example').forEach(wireCallExample);
  document.querySelectorAll('[data-launch-brief]').forEach(wireBrief);
}

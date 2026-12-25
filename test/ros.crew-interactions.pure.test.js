import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Load the shipped scripts, with no network, clipboard or browser storage access.
function client(script, { crew = true, queued = 0, status = 200, body = {} } = {}) {
  const events = {}, nodes = {}, requests = [], copied = [], timers = [];
  const indicator = { hidden: true, classList: { toggle() {} }, scrollIntoView() {},
    set innerHTML(_) { assert.fail('Feedback must use plain text'); } };
  const meta = { content: 'test-csrf', getAttribute: () => 'test-csrf' };
  const document = {
    documentElement: crew ? { lang: 'es', dataset: { crewLang: 'es' } } : { lang: 'es' },
    addEventListener(type, listener) { (events[type] ||= []).push(listener); },
    getElementById(id) { return nodes[id] ||= { ...indicator, addEventListener() {} }; },
    querySelector(selector) { return selector.startsWith('meta') ? meta : indicator; },
    querySelectorAll() { return []; },
  };
  const window = {
    localStorage: { getItem: () => JSON.stringify(Array.from({ length: queued }, () => ({}))) },
    addEventListener() {},
  };
  runInNewContext(readFileSync(new URL('../public/' + script + '.js', import.meta.url), 'utf8'), {
    document, window, setTimeout(fn) { timers.push(fn); },
    FormData: class extends Map { constructor(form) { super(Object.entries(form.fields)); } },
    navigator: { onLine: false, clipboard: { async writeText(text) { copied.push(text); } } },
    async fetch(path, options) {
      requests.push({ path, options, payload: JSON.parse(options.body) });
      return { ok: status === 200, status, json: async () => body };
    },
  });
  async function fire(type, selector, attrs = {}, fields = {}) {
    const target = { fields, textContent: 'Copiar',
      closest(s) { return s === selector ? target : null; },
      getAttribute(key) { return attrs[key]; },
      setAttribute(key, value) { attrs[key] = value; },
      querySelector() { return indicator; },
      reset() { this.resetCalled = true; },
    };
    for (const listener of events[type]) await listener({ target, preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    return target;
  }
  return { fire, requests, indicator, copied, nodes, timers };
}

const ids = { 'data-job-id': '42', 'data-project-id': '7' };

test('crew clock changes visible labels only, retains clock actions, project, and CSRF', async () => {
  const c = client('ros-ops-client');
  const attrs = { ...ids, 'data-action': 'clock_in' };
  const button = await c.fire('click', '[data-ros-clock-btn]', attrs);
  assert.equal(button.textContent, 'Registrar salida');
  assert.equal(attrs['data-action'], 'clock_out');
  const [{ path, options, payload }] = c.requests;
  assert.equal(path, '/api/ros/v2/timecards/clock');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.headers['X-CSRF-Token'], 'test-csrf');
  assert.deepEqual(payload, { job_id: 42, project: 7, action: 'clock_in' });
  assert.equal((await c.fire('click', '[data-ros-clock-btn]', attrs)).textContent, 'Registrar entrada');
  const off = client('ros-ops-client', { crew: false });
  assert.equal((await off.fire('click', '[data-ros-clock-btn]', attrs)).textContent, 'Clock Out');
});

test('weather rescheduling handles one and multiple stops without changing the crew note', async () => {
  for (const n of [0, 1, 3]) {
    const c = client('ros-ops-client', { body: { batch: { affected_count: n } } });
    const fields = { reason: 'Save <b>Jobs</b>', from_date: '2026-12-12', to_date: '2026-12-13' };
    await c.fire('submit', '[data-ros-weather-delay-form]', ids, fields);
    assert.deepEqual(c.requests[0].payload, { project: 7, ...fields });
    assert.match(c.indicator.textContent, n === 1 ? /1 visita programada\b/ : new RegExp(n + ' visitas programadas'));
    assert.match(c.indicator.textContent, /mensajes/);
  }
});

test('lead capture keeps entered text intact and failed crew actions never echo provider errors', async () => {
  const fields = { customer_name: 'Jobs', need: 'Save', phone: '', address: '<b>Open Job</b>' };
  const c = client('ros-ops-client');
  const form = await c.fire('submit', '[data-ros-quick-lead-form]', ids, fields);
  assert.equal(form.resetCalled, true);
  assert.deepEqual(c.requests[0].payload, { project: 7, ...fields });
  assert.match(c.indicator.textContent, /Necesita cotización/);
  const refused = client('ros-ops-client', { status: 403, body: { error: '<img> secret' } });
  const failed = await refused.fire('submit', '[data-ros-quick-lead-form]', ids, fields);
  assert.equal(failed.resetCalled, undefined);
  assert.match(refused.indicator.textContent, /permisos/);
  assert.doesNotMatch(refused.indicator.textContent, /secret/);
  const clock = await refused.fire('click', '[data-ros-clock-btn]', { ...ids });
  assert.equal(clock.disabled, false);
  assert.match(clock.title, /permisos/);
});

test('offline photo status stays local, handles singular, plural, empty and flag off', () => {
  const queue = opts => client('ros-offline-photo-queue', opts);
  assert.equal(queue({}).indicator.hidden, true);
  assert.match(queue({ queued: 1 }).indicator.textContent, /^1 foto .*señal/);
  const two = queue({ queued: 2 });
  assert.match(two.indicator.textContent, /^2 fotos .*señal/);
  assert.deepEqual(two.requests, []);
  assert.equal(queue({ queued: 1, crew: false }).indicator.textContent, '1 photo waiting for signal — will upload automatically.');
});

test('job stage toggle labels and confirmation defaults use the crew flag, manual call data stays unchanged', async () => {
  const c = client('ros-universal-schema', { status: 409, body: { error: 'private' } });
  const attrs = { 'aria-pressed': 'false' };
  const toggle = '[data-ros-toggle-empty-stages]';
  assert.equal((await c.fire('click', toggle, attrs)).textContent, 'Ocultar etapas vacías');
  assert.equal(attrs['aria-pressed'], 'true');
  assert.equal((await c.fire('click', toggle, attrs)).textContent, 'Mostrar etapas vacías');
  await c.fire('click', '[data-ros-danger-action]');
  assert.equal(c.nodes['ros-danger-modal-title'].textContent, 'Confirmar acción');
  assert.equal(c.nodes['ros-danger-modal-body'].textContent, '¿Quieres continuar?');
  const fields = { project: '7', caller_name: 'Save', notes: 'Call Jobs' };
  await c.fire('submit', 'form[data-ros-async-form]', { action: '/api/ros/calls/manual' }, fields);
  assert.deepEqual(c.requests[0].payload, fields);
  assert.match(c.nodes['ros-alert-host'].textContent, /permisos/);
  const off = client('ros-universal-schema', { crew: false });
  assert.equal((await off.fire('click', toggle)).textContent, 'Hide empty stages');
});

test('copy feedback restores the original label and keeps the original draft, refusals stay plain text', async () => {
  const c = client('ros-wave5-client', { status: 409, body: { error: '<b>private</b>' } });
  c.indicator.value = 'Save <img> Jobs';
  const button = await c.fire('click', '[data-ros-copy]', { 'data-ros-copy': '#draft' });
  assert.deepEqual(c.copied, [c.indicator.value]);
  assert.equal(button.textContent, 'Copiado');
  c.timers[0]();
  assert.equal(button.textContent, 'Copiar');
  await c.fire('click', '[data-ros-danger-action]', { 'data-ros-danger-action': '/example' });
  assert.match(c.indicator.textContent, /409/);
  assert.doesNotMatch(c.indicator.textContent, /private|Action refused/);
  const off = client('ros-wave5-client', { crew: false });
  off.indicator.value = 'Jobs';
  assert.equal((await off.fire('click', '[data-ros-copy]', { 'data-ros-copy': '#draft' })).textContent, 'Copied');
});

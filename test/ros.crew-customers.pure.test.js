import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { config } from '../src/config.js';
import { crewTranslator, translator } from '../src/i18n.js';
import { formatNullHonestMoney as money } from '../src/ros/ros-universal-schema.js';

const note = 'Save Call <private>';
const qs = '?project=22';
const pages = {
  calls: { callsHub: { project_id: 22, tabs: [], all_calls: [] } },
  'call-log': { vm: { saved: true, converted_job_id: 31, recent_calls: [
    { id: 9, caller_name: 'Search', phone: '+15550100', direction: 'inbound', outcome: 'missed', notes: note },
    { caller_name: 'Save Lead', direction: 'outbound', outcome: 'Customer' },
  ] } },
  customers: { vm: { count: 0, search_query: note, filters: [{ key: 'active_jobs', label: 'Open Jobs' }], cards: [] } },
  customer: { title: 'Customer', view: { contact: { id: 7, name: 'Search', address: note }, summary: {},
    jobs: [{ id: 31, title: 'Save Lead', status: 'Needs Bid' }, { id: 35, title: 'Other', status: 'Search' }],
    invoices: [{ invoice_number: 'A-7', status: 'issued', total_cents: 800, balance_cents: 600 }] } },
  'customer-new': { view: { error: note }, brandKey: 'fixture' },
  'quick-lead': { vm: { error: note, sources: ['phone_call', 'repeat_customer'], saved: true, created_job_id: 31 } },
  messages: { title: 'Messages', view: { search: note, kind: 'texts', selected: { id: 91, contact_name: 'Search', channel: 'sms' },
    messages: [{ direction: 'inbound', subject: 'Search', body: note, status: 'received', created_at: '2026-12-10T13:00:00Z' }],
    conversations: [{ id: 91, contact_name: 'Search', channel: 'sms', unread: true, preview: note }] } },
  'follow-ups': { view: { stale_days: 5, count: 1, items: [{ job_id: 31, href: '/ros/jobs/31'+qs, title: 'Save Lead',
    customer_name: 'Search', days_waiting: 6, amount_display: '$8.00', sms_text: note }] } },
};

function render(key, lang = 'es', extra = {}) {
  const filename = resolve(import.meta.dirname, '../views/ros/page-' + key + '.ejs');
  const template = ejs.compile(readFileSync(filename, 'utf8'), { filename });
  const tr = translator(lang);
  return template({ projectId: 22, qs, lang, tr, asset: value => value, money,
    canEditJobs: true, canOpenRelated: () => true, crewTr: crewTranslator(lang), ...pages[key], ...extra });
}

const labels = {
  calls: ['e.g. Dana Miller', 'Ej.: Dana Miller'],
  'call-log': ['New Call Note', 'Nota de llamada'],
  customers: ['Follow-up reminders', 'Recordatorios de seguimiento'],
  customer: ['Balance $6.00', 'Saldo $6.00'],
  'customer-new': ['New customer form', 'Formulario de cliente nuevo'],
  'quick-lead': ['Lead Source', 'Origen de la consulta'],
  messages: ['Find an open conversation', 'Buscar una conversación abierta'],
  'follow-ups': ['Bid Follow-Ups', 'Seguimiento de cotizaciones'],
};

for (const [key, [en, es]] of Object.entries(labels)) {
  test(key + ' renders Spanish controls with the crew flag and preserves the English fallback', t => {
    const previous = config.crm.i18nPageBodies;
    t.after(() => { config.crm.i18nPageBodies = previous; });
    config.crm.i18nPageBodies = true;
    const page = render(key);
    assert.ok(page.includes(es), 'Missing ' + es);
    if (key !== 'calls') {
      assert.ok(page.includes('Save Call &lt;private&gt;'));
      assert.ok(!page.includes('<private>'));
    }
    const english = render(key, 'en');
    assert.ok(english.includes(en), 'Missing ' + en);
    assert.equal(render(key, 'en', { crewTr: undefined }), english);
    config.crm.i18nPageBodies = false;
    const disabled = render(key);
    assert.ok(disabled.includes(key === 'customers' ? 'Recordatorios' : en));
    assert.equal(disabled, render(key, 'es', { crewTr: undefined }));
  });
}

test('translated status labels leave stored values, private text, actions and permissions alone', t => {
  const previous = config.crm.i18nPageBodies;
  t.after(() => { config.crm.i18nPageBodies = previous; });
  config.crm.i18nPageBodies = true;
  const log = render('call-log');
  assert.match(log, /<option value="inbound">Entrante<\/option>/);
  assert.match(log, /Entrante &middot; Perdida/);
  assert.match(log, /Saliente &middot; Customer/);
  assert.match(log, /action="\/ros\/calls\/convert\?project=22"/);
  assert.match(log, /<strong>Search<\/strong>/);
  assert.match(render('quick-lead'), /<option value="phone_call"\s*>Llamada<\/option>/);
  const detail = render('customer', 'es', { canOpenRelated: () => false });
  assert.match(detail, />Save Lead<\/h3>/);
  assert.match(detail, />Search<\/p>/);
  assert.match(detail, />Necesita cotización<\/p>/);
  assert.doesNotMatch(detail, /href="\/ros\/jobs\//);
  const messages = render('messages');
  assert.match(messages, /Entrante · Recibido/);
  assert.ok(messages.includes('&amp;q=' + encodeURIComponent(note)));
  assert.match(messages, /<strong>Search<\/strong>/);
  assert.doesNotMatch(render('calls', 'es', { canEditJobs: false }), /action="\/api\/ros\/calls\/manual"/);
  assert.doesNotMatch(render('customers', 'es', { canUseServicePlans: false }), /#service-reminder/);
  const followUps = render('follow-ups');
  assert.ok(followUps.includes('más de 5 días'));
  assert.ok(followUps.includes('hace 6 días'));
  assert.match(followUps, /<a href="\/ros\/jobs\/31\?project=22">Save Lead<\/a>/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import * as i18n from '../src/i18n.js';
import { config } from '../src/config.js';
import { buildRosNativeShellLocals } from '../src/ros/ros-native-shell.js';

const shell = lang => buildRosNativeShellLocals({ auth: null, url: '/ros/ask', lang }, {}, { projectId: 21 });
test('Spanish crew body translations are per request, with English identity even for existing shell words when off', () => {
  const was = config.crm.i18nPageBodies;
  try {
    config.crm.i18nPageBodies = false;
    assert.equal(shell('es').crewTr('Jobs'), 'Jobs');
    assert.equal(shell('es').crewSpanish, false);
    config.crm.i18nPageBodies = true;
    assert.equal(shell('es').crewTr('Ask & Search'), 'Preguntar y buscar');
    assert.equal(shell('en').crewTr('Ask & Search'), 'Ask & Search');
    assert.equal(shell('es').crewSpanish, true);
    assert.equal(i18n.crewTranslator('es')('constructor'), 'constructor');
    assert.equal(i18n.crewTranslator('en')('Jobs'), 'Jobs');
    assert.equal(i18n.crewTranslator('es')('Azul <West>'), 'Azul <West>');
  } finally { config.crm.i18nPageBodies = was; }
});

test('search translates labels but preserves query text, record names and routing', () => {
  const was = config.crm.i18nPageBodies;
  const source = fs.readFileSync('views/ros/page-ask.ejs', 'utf8').replace(/<%- include\([^\n]+?%>/g, '');
  try {
    config.crm.i18nPageBodies = true;
    const render = lang => ejs.render(source, { ...shell(lang), projectId: 21, asset: s => s, view: {
      query: 'Jobs <A>', total_matches: 1, quick_chips: [], results: { jobs: [{ title: 'Customer', href: '/ros/jobs/1?project=21' }], contacts: [], invoices: [] }
    } });
    const es = render('es');
    assert.match(es, /Preguntar y buscar/);
    assert.match(es, /Jobs &lt;A&gt;/);
    assert.match(es, />Customer</);
    assert.match(es, /jobs\/1\?project=21/);
    assert.match(render('en'), /Ask &amp; Search/);
    config.crm.i18nPageBodies = false;
    assert.equal(render('es'), render('en'));
  } finally { config.crm.i18nPageBodies = was; }
});

test('the shared navigation speaks Spanish only with crew translation and preserves the English dock with the flag off', () => {
  const was = config.crm.i18nPageBodies;
  const render = (lang) => ejs.render(fs.readFileSync('views/partials/library-dock.ejs', 'utf8'), {
    ...shell(lang), icon: () => '', libDock: ['Today', 'Jobs', 'Schedule', 'Calls'].map(name => ({name, route:'/ros/today'}))
  });
  try {
    config.crm.i18nPageBodies = true;
    assert.doesNotMatch(render('es'), />(Today|Jobs|Schedule|Calls|Edit)</);
    assert.match(render('es'), />Hoy</);
    assert.match(render('es'), />Editar</);
    config.crm.i18nPageBodies = false;
    assert.equal(render('es'), render('en'));
  } finally { config.crm.i18nPageBodies = was; }
});

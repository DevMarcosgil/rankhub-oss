import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { config } from '../src/config.js';
import { crewTranslator, translator } from '../src/i18n.js';
import { buildCaptureHubViewModel } from '../src/ros/ros-capture-engine.js';
import { buildCustomerPortalViewModel } from '../src/ros/ros-customer-portal-engine.js';
import { buildBeforeAfterReportViewModel } from '../src/ros/ros-photo-report-engine.js';
import { buildCompletionRecord } from '../src/ros/ros-completion-cert-engine.js';

const original = config.crm.i18nPageBodies;
config.crm.i18nPageBodies = true;
after(() => { config.crm.i18nPageBodies = original; });
const es = crewTranslator('es'), en = crewTranslator('en');

// Render the actual page body, isolating the shared shell and navigation.
function render(name, locals, crewTr = es) {
  const src = readFileSync(new URL(`../views/ros/page-${name}.ejs`, import.meta.url), 'utf8');
  const page = ejs.compile(src, { client: true });
  const lang = crewTr === es ? 'es' : 'en';
  return page({
    projectId: 13, jobId: 42, qs: '?project=13', brandKey: 'sample', asset: s => s, canOpenRelated: () => true,
    lang, tr: translator(lang), ...(crewTr ? { crewTr } : {}), ...locals,
  }, ejs.escapeXML, (_path, args) => ejs.escapeXML(args?.pageTitle || ''));
}

test('capture and draft controls translate, preserving labels, scoped image paths and submitted identifiers', () => {
  const view = buildCaptureHubViewModel({
    projectId: 13, drafts: [{ id: 7, kind: 'photo', label: 'Before' }], jobs: [{ id: 42, title: 'Customer' }],
    recentPhotos: [{ caption: 'Before', thumb_url: '/photo?size=1', job_title: '<Roof>' }],
  });
  const capture = render('capture', { captureHub: view });
  assert.match(capture, /aria-label="Fotos recientes del trabajo"/);
  assert.match(capture, /src="\/photo\?size=1&amp;project=13" alt="Before"/);
  assert.match(capture, /Before · &lt;Roof&gt;/);
  const drafts = render('capture-drafts', { view });
  assert.match(drafts, /1 foto o escaneo pendiente de asignar/);
  assert.match(drafts, /Adjuntar al trabajo/);
  assert.match(drafts, /<strong>Before<\/strong>/);
  assert.match(drafts, /name="draft_id" value="7"/);
  assert.match(drafts, /value="42">Customer</);
  assert.match(drafts, /action="\/ros\/capture\/drafts\/attach\?project=13"/);
  assert.match(render('capture-drafts', { view: buildCaptureHubViewModel() }), /0 fotos o escaneos pendientes de asignar/);
});

test('gallery translates only supported stages, leaving captions, customers and filters intact', () => {
  const view = { selected: { id: 5, name: 'Before' }, stage: 'before', stages: ['before', 'after'], search: 'Customer',
    photos: [{ stage: 'before', customer: 'Before', caption: 'After', thumb_url: '/photo', taken_at: '2026-10-20' }] };
  const html = render('customer-gallery', { title: 'Customer gallery', view });
  assert.match(html, /Galería de clientes/);
  assert.match(html, /Antes · /);
  assert.match(html, /name="stage" value="before"/);
  assert.match(html, /value="Customer"/);
  assert.match(html, /alt="After"/);
  assert.match(html, /Ver foto · Before/);
  assert.match(html, /stage=after&amp;q=Customer/);
});

test('photo reports translate phase labels, notices and empty states while preserving captions', () => {
  const report = buildBeforeAfterReportViewModel({ job: { title: 'Customer' }, photos: [{ id: 6, phase: 'before', caption: 'After', url: '/img' }] });
  const html = render('photo-report', { report });
  assert.match(html, /Informe de fotos: Customer/);
  assert.match(html, /Fotos de antes/);
  assert.match(html, /No hay fotos de este trabajo durante la obra/);
  assert.match(html, /Agrega al menos/);
  assert.match(html, /src="\/img\?project=13" alt="After"/);
});

test('completion and portal translate fixed states, leaving the customer, warranty and milestone keys alone', () => {
  const job = { title: 'Before', stage: 'in_progress' };
  const record = buildCompletionRecord({ projectId: 13, job });
  assert.match(render('completion', { job, record }), /Marca este trabajo/);
  const done = render('completion', { job, record: { ok: true, warranty_terms: 'Before & After' } });
  assert.match(done, /Garantía: Before &amp; After/);
  const portal = buildCustomerPortalViewModel({ job, customer: { name: 'Before' } });
  const html = render('job-portal', { portal });
  assert.match(html, /Preparado para Before/);
  assert.match(html, /data-step-key="in_progress"/);
  assert.match(html, /Trabajo en curso/);
  assert.match(html, /Saldo pendiente/);
});

test('approval preserves amount, action and escaped signer name, with direct-render English fallback', () => {
  const vm = { job_title: 'Before', customer_name: 'Customer <X>', can_sign: true, amount_cents: 12400, amount_display: '$124.00' };
  const html = render('job-sign', { vm });
  assert.match(html, /Aprobar y firmar/);
  assert.match(html, /Aprobar por \$124\.00/);
  assert.match(html, /action="\/ros\/jobs\/42\/sign\?project=13"/);
  assert.match(html, /name="amount_cents" value="12400"/);
  assert.match(html, /value="Customer &lt;X&gt;"/);
  const fallback = render('job-sign', { vm }, null);
  assert.equal(fallback, render('job-sign', { vm }, en));
  assert.match(fallback, /Approve &amp; Sign/);
  assert.match(render('job-sign', { vm }, () => '<unsafe>'), /&lt;unsafe&gt;/);
});

test('when crew localization is disabled, all seven pages keep their existing labels', () => {
  const pages = {
    capture: { captureHub: { recent_photos: [{ href: '/job', thumb_url: '/photo' }] } },
    'capture-drafts': { view: buildCaptureHubViewModel() },
    'customer-gallery': { title: 'Customer gallery', view: { stages: ['before'], photos: [] } },
    'photo-report': { report: buildBeforeAfterReportViewModel() },
    completion: { job: {}, record: { ok: false } },
    'job-sign': { vm: { can_sign: false } },
    'job-portal': { portal: buildCustomerPortalViewModel() },
  };
  config.crm.i18nPageBodies = false;
  try {
    const off = crewTranslator('es');
    for (const [name, locals] of Object.entries(pages)) {
      const spanish = { ...locals, tr: translator('es'), lang: 'es' };
      assert.equal(render(name, spanish, off), render(name, spanish, null), name);
      assert.equal(render(name, locals, en), render(name, locals, null), name);
    }
  } finally {
    config.crm.i18nPageBodies = true;
  }
});

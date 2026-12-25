import test from 'node:test';
import assert from 'node:assert/strict';
import { docLogo, documentIdentity, MAX_DOC_LOGO_BYTES, NAVY } from '../src/crm/doc-brand-core.js';

const imageA = 'data:image/png;base64,AAAA';
const imageB = 'data:image/jpeg;base64,AAAB';
const project = { name: 'Acme Property Services', domain: 'www.acmefacilities.example' };
const profile = {
  trade_name: 'CPS Company', branded_domain: 'acmefacilities.example',
  phone: '555-0100', email: 'profile@example.test', address_line: '100 Company Road', city: 'Example', state: 'KY',
  postal_code: '40300', rep_name: 'Casey Example', rep_phone: '555-0130',
};
const workspaceBrand = { logo: imageA, color: '#115522' };

test('sent snapshot beats project details; representative phone only travels with its configured name', () => {
  const result = documentIdentity({
    project, profile, workspaceBrand, extra: { contact_name: 'Avery Example', contact_phone: '555-0140', logo: imageB },
    layout: { color: '#112233' }, salesRep: '  Avery Example  ',
    settings: { business_name: 'CPS Project', business_address: 'Project company address', business_phone: '555-0110' },
    snapshot: { name: 'Issued CPS Company', address: 'Issued address', phone: '555-0190', email: 'issued@example.test' },
  });
  assert.deepEqual(result, {
    name: 'Issued CPS Company', address: 'Issued address', phone: '555-0190', email: 'issued@example.test',
    logo: imageB, color: '#112233', salesperson_name: 'Avery Example', contact_name: 'Avery Example', contact_phone: '555-0140', contact_email: '',
  });
  const different = documentIdentity({ project, profile, workspaceBrand, salesRep: 'Unlisted Rep', extra: { contact_name: 'Avery Example', contact_phone: '555-0140' } });
  assert.equal(different.salesperson_name, 'Unlisted Rep');
  assert.equal(different.contact_phone, '');
  assert.equal(different.phone, '555-0100');
});

test('matching profile can fill its own address, logo and representative; unrelated project cannot inherit them', () => {
  const own = documentIdentity({ project, profile, workspaceBrand });
  assert.equal(own.address, '100 Company Road\nExample, KY 40300');
  assert.equal(own.logo, imageA);
  assert.equal(own.salesperson_name, 'Casey Example');
  assert.equal(own.contact_phone, '555-0130');
  const other = documentIdentity({ project: { name: 'Roofing Company', domain: 'roof.example' }, profile, workspaceBrand, singleProject: true });
  assert.deepEqual(other, { name: 'Roofing Company', contact_name: '', salesperson_name: '', contact_phone: '', address: '', phone: '', email: '', contact_email: '', logo: '', color: NAVY });
  const one = documentIdentity({ project: { name: 'Roofing Company', domain: 'roof.example' }, profile: {}, workspaceBrand, singleProject: true });
  assert.equal(one.logo, imageA); // one explicitly configured brand, no competing project identity
  assert.equal(documentIdentity({ project, profile, workspaceBrand, layout: { logo_position: 'none' } }).logo, '');
});

test('project reply email comes only from the project document settings, never from the domain or billing email', () => {
  assert.equal(documentIdentity({ project }).email, '');
  assert.equal(documentIdentity({ project }).contact_email, '');
  const paid = documentIdentity({ project, settings: { business_email: 'office@example.test' } });
  assert.equal(paid.email, 'office@example.test');
  assert.equal(paid.contact_email, '');
  const set = documentIdentity({ project, extra: { contact_email: 'reply@example.test' }, snapshot: { email: 'issued@example.test' } });
  assert.equal(set.email, 'issued@example.test');
  assert.equal(set.contact_email, 'reply@example.test');
  const nonCps = documentIdentity({ project: { domain: 'roof.example' }, extra: { contact_email: 'roof-reply@example.test' } });
  assert.equal(nonCps.contact_email, 'roof-reply@example.test');
  for (const domain of ['acmefacilities.example.evil.test', 'evil.acmefacilities.example', 'https://evil.test/acmefacilities.example', 'https://evil.test@acmefacilities.example', 'https://acmefacilities.example:8080', 'acmeroofing.example']) {
    assert.equal(documentIdentity({ project: { name: 'Acme Property Services', domain } }).contact_email, '');
  }
  assert.equal(documentIdentity({ project: null, profile, singleProject: true, workspaceBrand }).logo, '');
});

test('PDF image policy is local PNG/JPEG and capped, never HTTP, SVG or ambiguous bytes', () => {
  assert.equal(docLogo(imageA), imageA);
  assert.equal(docLogo(imageB), imageB);
  for (const bad of ['https://example.test/logo.png', 'data:image/svg+xml;base64,AAAA', 'data:image/png;base64,AAA', 'data:image/png;base64,AA*A', 'data:image/png;base64,' + Buffer.alloc(MAX_DOC_LOGO_BYTES + 1).toString('base64')]) {
    assert.equal(docLogo(bad), '');
  }
});

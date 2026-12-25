// test/concierge.referrals.pure.test.js — Concierge TrnKey parity (2026-12-14): the cross-workspace referral
// record (src/concierge/referrals.js, migration 809). Pure seam: no database. Covers the Wave 614 defects that
// must NOT come back — token hint is the last 6 (Mig-253), the access-code scrubber catches a bare code and
// leaves ordinary text alone — plus the fail-closed partner token, the terminal journey guard, role
// validation, referrer capture and snapshot scrubbing. The migration's static shape is checked like
// test/concierge.migration.test.js checks 160/161.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLIENT_ROLES, buildReferralRow, scrubAccessCodes, hashConciergeToken, tokenHint,
  verifyPartnerToken, advanceJourneyStatus, partnerView,
} from '../src/concierge/referrals.js';

const NOW = new Date('2026-12-14T12:00:00Z');
const baseInput = {
  workspace_id: 7, project_id: 21, client_role: 'buyer', client_name: 'Jamie Client',
  client_email: 'jamie@example.com', referrer_name: 'Rita Realtor', referrer_email: 'rita@kw.com',
  referrer_company: 'Keller Williams Commonwealth',
};

test('buildReferralRow captures the referrer (name, email, company) for partner credit', () => {
  const { row } = buildReferralRow(baseInput, NOW);
  assert.equal(row.referrer_name, 'Rita Realtor');
  assert.equal(row.referrer_email, 'rita@kw.com');
  assert.equal(row.referrer_company, 'Keller Williams Commonwealth');
  assert.equal(row.journey_status, 'submitted');
  assert.equal(row.workspace_id, 7);
  assert.equal(row.project_id, 21);
});

test('token hint is the LAST 6 characters (Mig-253), never 8', () => {
  const { row, partner_raw_token } = buildReferralRow(baseInput, NOW);
  assert.equal(row.partner_token_hint.length, 6);
  assert.equal(row.partner_token_hint, partner_raw_token.slice(-6));
  assert.equal(tokenHint('rhconc_0123456789abcdef'), 'abcdef');
  // Only the hash is stored; the raw token is not a column value anywhere in the row.
  assert.equal(row.partner_token_hash, hashConciergeToken(partner_raw_token));
  assert.ok(!Object.values(row).includes(partner_raw_token));
});

test('partner token verifies, and fails closed (404) on bad, expired and revoked tokens', () => {
  const { row, partner_raw_token } = buildReferralRow(baseInput, NOW);
  assert.deepEqual(verifyPartnerToken(partner_raw_token, row, NOW), { ok: true, status: 200 });
  assert.deepEqual(verifyPartnerToken('rhconc_deadbeef', row, NOW), { ok: false, status: 404 });
  assert.deepEqual(verifyPartnerToken('', row, NOW), { ok: false, status: 404 });
  assert.deepEqual(verifyPartnerToken(null, row, NOW), { ok: false, status: 404 });
  const afterExpiry = new Date(row.partner_token_expires_at.getTime() + 1000);
  assert.deepEqual(verifyPartnerToken(partner_raw_token, row, afterExpiry), { ok: false, status: 404 });
  assert.deepEqual(verifyPartnerToken(partner_raw_token, { ...row, partner_token_revoked_at: NOW }, NOW), { ok: false, status: 404 });
  assert.deepEqual(verifyPartnerToken(partner_raw_token, null, NOW), { ok: false, status: 404 });
});

test('scrubAccessCodes removes labelled codes, including "Gate code is 4411"', () => {
  assert.equal(scrubAccessCodes('Gate code is 4411'), '[access code removed]');
  assert.equal(scrubAccessCodes('Lockbox: 88-12, key by the door'), '[access code removed], key by the door');
  assert.equal(scrubAccessCodes('Alarm pin #4411 for entry'), '[access code removed] for entry');
});

test('scrubAccessCodes removes a bare standalone code', () => {
  assert.equal(scrubAccessCodes('4411'), '[access code removed]');
  assert.equal(scrubAccessCodes('Client is out of town. 4411'), 'Client is out of town. [access code removed]');
  assert.equal(scrubAccessCodes('*4411#'), '[access code removed]');
});

test('scrubAccessCodes leaves ordinary text alone (no over-redaction)', () => {
  const ordinary = 'Closing moved to 2026-12-20. The home is 4 bed, 2 bath, built in 1998, about 2400 sq ft. Call 859-555-1234. ZIP 41311.';
  assert.equal(scrubAccessCodes(ordinary), ordinary);
  assert.equal(scrubAccessCodes('Possession after closing, keys at the office.'), 'Possession after closing, keys at the office.');
  assert.equal(scrubAccessCodes(''), '');
});

test('the stored snapshot is scrubbed at build time', () => {
  const { row } = buildReferralRow({ ...baseInput, snapshot_notes: 'Gate code is 4411. Roof is 12 years old.' }, NOW);
  assert.ok(!row.snapshot_notes.includes('4411'));
  assert.ok(row.snapshot_notes.includes('Roof is 12 years old.'));
});

test('journey: terminal states are locked, invalid states refused', () => {
  assert.equal(advanceJourneyStatus('submitted', 'assigned'), 'assigned');
  assert.equal(advanceJourneyStatus('in_progress', 'completed'), 'completed');
  assert.equal(advanceJourneyStatus('scheduled', 'canceled'), 'canceled');
  assert.throws(() => advanceJourneyStatus('completed', 'assigned'), /terminal_status/);
  assert.throws(() => advanceJourneyStatus('canceled', 'submitted'), /terminal_status/);
  assert.throws(() => advanceJourneyStatus('submitted', 'bogus'), /invalid_journey_status/);
});

test('client roles: the six parity roles pass, anything else is refused', () => {
  assert.deepEqual(CLIENT_ROLES, ['buyer', 'seller', 'renter', 'resident', 'investor', 'commercial']);
  for (const role of CLIENT_ROLES) assert.equal(buildReferralRow({ ...baseInput, client_role: role }, NOW).row.client_role, role);
  assert.throws(() => buildReferralRow({ ...baseInput, client_role: 'agent' }, NOW), /invalid_client_role/);
  assert.throws(() => buildReferralRow({ ...baseInput, referrer_email: 'not-an-email' }, NOW), /invalid_referrer_email/);
});

test('partnerView carries credit, co-branding, status and dates — never contact details or notes', () => {
  const { row } = buildReferralRow({ ...baseInput, snapshot_notes: 'Gate code is 4411', cobrand_name: 'Rita at KW', closing_date: '2026-12-20' }, NOW);
  const view = partnerView({ ...row, id: 5, created_at: NOW, updated_at: NOW });
  assert.equal(view.partner_credit, 'Keller Williams Commonwealth');
  assert.equal(view.cobrand_name, 'Rita at KW');
  assert.equal(view.journey_status, 'submitted');
  assert.equal(view.closing_date, '2026-12-20');
  assert.ok(!('client_email' in view) && !('client_phone' in view) && !('snapshot_notes' in view));
  assert.ok(!JSON.stringify(view).includes('4411'));
});

test('migration 809 is resumable, additive, charset-free, and its hint column is CHAR(6)', () => {
  const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/809_concierge_referrals.sql'), 'utf8');
  assert.match(sql, /-- resumable/);
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /CHARACTER\s+SET|COLLATE|CHARSET/i);
  assert.doesNotMatch(sql, /\bDROP\b|\bFOREIGN KEY\b|\bREFERENCES\b/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS concierge_referrals/);
  assert.match(sql, /partner_token_hint CHAR\(6\)/);
  assert.match(sql, /partner_token_hash CHAR\(64\)/);
  assert.match(sql, /referrer_name VARCHAR\(160\)/);
  assert.match(sql, /referrer_email VARCHAR\(190\)/);
  assert.match(sql, /referrer_company VARCHAR\(160\)/);
});

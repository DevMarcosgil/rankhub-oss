import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertPurgeAllowed,
  resolveSafeWorkspaceStorageDir,
  buildPostDeleteRevocationPlan,
  redactExportRecord,
} from '../src/security/gdpr-purge-and-export-guard.js';

test('Wave 11: blocks API keys, non-owners, protected projects, and mismatched confirmation on purge', () => {
  assert.equal(assertPurgeAllowed({
    workspaceId: 99, actorRole: 'owner', isApiKey: true, typedConfirmation: 'Acme', expectedConfirmation: 'Acme',
  }).ok, false);

  assert.equal(assertPurgeAllowed({
    workspaceId: 99, actorRole: 'manager', isApiKey: false, typedConfirmation: 'Acme', expectedConfirmation: 'Acme',
  }).ok, false);

  assert.equal(assertPurgeAllowed({
    workspaceId: 1, protectedWorkspaceIds: [1], actorRole: 'owner', isApiKey: false, typedConfirmation: 'Internal', expectedConfirmation: 'Internal',
  }).ok, false);

  assert.equal(assertPurgeAllowed({
    workspaceId: 99, projectId: 22, protectedProjectIds: [1, 2, 4, 6, 20, 21], actorRole: 'owner', isApiKey: false,
    typedConfirmation: 'Dummy Test Project', expectedConfirmation: 'Dummy Test Project',
  }).ok, true);
});

test('Wave 11: enforces workspace storage directory containment before recursive rm', () => {
  assert.equal(resolveSafeWorkspaceStorageDir('/var/data/rankhub', '../etc').ok, false);
  assert.equal(resolveSafeWorkspaceStorageDir('/var/data/rankhub', '0').ok, false);
  assert.equal(resolveSafeWorkspaceStorageDir('/', '42').ok, false);

  const safe = resolveSafeWorkspaceStorageDir('/var/data/rankhub', 42);
  assert.equal(safe.ok, true);
  assert.equal(safe.dir, '/var/data/rankhub/42');
});

test('Wave 11: generates post-delete revocation plan and redacts secrets/cross-tenant records on export', () => {
  const plan = buildPostDeleteRevocationPlan({ workspaceId: 42, scope: 'workspace' });
  assert.equal(plan.ok, true);
  assert.equal(plan.steps.length, 4);

  const crossTenant = redactExportRecord({ id: 1, workspace_id: 99, email: 'a@b.com' }, { allowedWorkspaceId: 42 });
  assert.equal(crossTenant.ok, false);

  const clean = redactExportRecord(
    { id: 1, workspace_id: 42, email: 'a@b.com', password_hash: 'bcrypt$...', api_key_hash: 'sha256...' },
    { allowedWorkspaceId: 42 },
  );
  assert.equal(clean.ok, true);
  assert.equal('password_hash' in clean.record, false);
  assert.equal('api_key_hash' in clean.record, false);
  assert.equal(clean.record.email, 'a@b.com');
});

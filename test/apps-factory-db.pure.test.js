// App Factory server-side store (2026-12-24) — pure proofs for the backend
// selection the apps/factory tool makes on every call:
//   FACTORY_DB_PATH set        → the app's own file store (Phase 6.1 behavior,
//                                explicit ops configuration wins);
//   unset + DB tables present  → the server-side DB store (production shape);
//   unset + no tables          → no backend: the tool answers `needs`, it
//                                never fabricates records.
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('factory backend selection: file wins when configured, DB when available, none otherwise', async () => {
  const { pickFactoryBackend } = await import('../src/apps/factory-db-store.js');
  assert.equal(pickFactoryBackend({ fileConfigured: true, dbAvailable: true }), 'file');
  assert.equal(pickFactoryBackend({ fileConfigured: true, dbAvailable: false }), 'file');
  assert.equal(pickFactoryBackend({ fileConfigured: false, dbAvailable: true }), 'db');
  assert.equal(pickFactoryBackend({ fileConfigured: false, dbAvailable: false }), 'none');
});

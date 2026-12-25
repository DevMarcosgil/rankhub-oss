// Seals legacy plaintext Google connector configs with CONNECTOR_ENCRYPTION_KEY (AES-GCM, src/vault.js).
// Production refuses plaintext connector data, so the web process runs this right after migrations when the
// key is set: idempotent (sealed rows are only verified), and the one-time step needs no shell on the host.
// scripts/encrypt-connections.mjs runs the same code by hand (dry run unless --apply).
import { q } from './db.js';
import { seal, unseal } from './vault.js';

export async function sealLegacyConnections({ apply = false } = {}) {
  const rows = await q('SELECT workspace_id, config FROM connectors WHERE kind = "google"');
  let changed = 0;
  for (const row of rows) {
    const value = typeof row.config === 'string' ? JSON.parse(row.config) : row.config;
    if (value?.v === 1 && value.ciphertext) { unseal(value, `${row.workspace_id}:google`); continue; }
    if (apply) await q('UPDATE connectors SET config = ? WHERE workspace_id = ? AND kind = "google"', [JSON.stringify(seal(value || {}, `${row.workspace_id}:google`)), row.workspace_id]);
    changed++;
  }
  return { apply, connectionsRequiringMigration: changed, encryptedConnectionsVerified: rows.length - changed };
}

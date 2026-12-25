import { closePool } from '../src/db.js';
import { sealLegacyConnections } from '../src/seal-connections.js';

// Dry run by default; --apply writes. The web process also runs this at startup when CONNECTOR_ENCRYPTION_KEY is set.
try {
  console.log(JSON.stringify(await sealLegacyConnections({ apply: process.argv.includes('--apply') })));
} finally { await closePool(); }

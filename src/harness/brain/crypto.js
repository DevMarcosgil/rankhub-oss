// Brain connector credentials at rest (Harness Wave 6). A source's credential (a Drive
// refresh token the owner consented to) is never stored in plain text: it is sealed with
// the codebase's tenant-bound AES-256-GCM envelope (src/security/vault-envelope.js),
// keyed from the same server-side vault seed the Flows credential store derives from
// (src/flows/credentials.js convention: VAULT_MASTER_KEY / FLOWS_VAULT_KEY). The
// plaintext exists only in memory on the owner's own read path.
import crypto from 'node:crypto';
import { encryptTenantSecret, decryptTenantSecret } from '../../security/vault-envelope.js';

const KID = 'brain1';
const CONNECTOR = 'brain-drive';

function keyBuf() {
  const seed = process.env.VAULT_MASTER_KEY || process.env.FLOWS_VAULT_KEY || process.env.SESSION_SECRET || 'rankhub-brain-dev-seed';
  return crypto.createHash('sha256').update(String(seed)).digest(); // exactly 32 bytes
}

export function sealCredential(workspaceId, credential) {
  if (credential == null) return null;
  return encryptTenantSecret({
    plaintext: JSON.stringify(credential), kid: KID, keyBuf: keyBuf(),
    workspaceId: Number(workspaceId), connector: CONNECTOR,
  });
}

export function openCredential(workspaceId, cipher) {
  if (!cipher) return null;
  try {
    const { plaintext } = decryptTenantSecret({
      envelope: String(cipher), keyring: { [KID]: keyBuf() },
      workspaceId: Number(workspaceId), connector: CONNECTOR,
    });
    return JSON.parse(plaintext);
  } catch { return null; }
}

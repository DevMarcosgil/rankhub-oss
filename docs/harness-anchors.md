# Independent Harness checkpoint verification

The daily job can publish an Ed25519 receipt for each workspace to an operator-provisioned archive. Each receipt commits to the signed local checkpoint, the exact exported rows through that sequence, and the previous archived receipt. The archive contains hashes and identifiers, never the exported customer records. The web application can verify history using a public key alone for this external layer. The original local HMAC remains in place.

## Provisioning

Use a separate archive directory and key pair for each deployment. Keep the two web slots and worker on matching releases and UTC time.

1. Provision an off-host archive with retention enforced independently from the application host. Give the worker list, read and create-new privileges. Deny replacement, deletion and renaming. Give the web slots read-only access. The mounted filesystem must support exclusive file creation and fsync. Check that an attempted replacement and deletion of a disposable file both fail under the worker identity.
2. Before starting the worker, place a regular file named `.rankhub-archive` on the mounted archive containing just `rankhub-anchor-v1` and a newline. Keep the underlying local mount point empty. This guards accidental unmounts. The software cannot determine whether storage is actually off-host or immutable.
3. Generate an Ed25519 key pair under operator control. Supply a PKCS#8 PEM private key only to the checkpoint worker and protect the file with restrictive permissions. Place the corresponding SPKI PEM public key outside the archive and distribute a trusted copy independently to the owner or auditor. Keep both keys outside the repo. Keep the existing HARNESS_SIGNING_KEY available for the database checkpoint.
4. Set `HARNESS_WORKLOG=1`, `HARNESS_ANCHOR=1`, `HARNESS_ANCHOR_DIR` and `HARNESS_ANCHOR_PUBLIC_KEY_FILE` on all slots. Use absolute paths. Set `HARNESS_ANCHOR_PRIVATE_KEY_FILE` on the worker alone. Keep the key files and archive directory as regular, direct paths. An installation without HARNESS_ANCHOR=1 does not attempt external publication.
5. Check the next daily job result, the directory and the owner's verification panel. A successful job reports both checkpoints and anchored counts. Workspaces with no activity rows do not get an anchor. The first publication establishes the initial trust boundary. Inspect existing history before enabling it.

## Owner verification

Save the workspace-wide export from a direct owner session. If the response wraps the export in `bundle`, save the value of that property alone. Treat the export as confidential. Obtain the matching receipt independently from the protected archive. Its filename is the decimal workspace ID, a hyphen, the UTC date and `.json`.

Use a trusted checkout on an offline machine with Node.js 22 or newer. The verifier uses only Node built-ins and the two local proof modules. No database credentials or private signing keys are required. Supply the expected workspace and date independently of the exported file.

~~~sh
node scripts/verify-harness-export.mjs owner-export.json /archive/42-2026-12-17.json /trusted/public.pem 42 2026-12-17
~~~

A successful exit prints the anchored row count, later unanchored row count and any legacy recovery modes. The later rows are checked for internal chain consistency only. The next daily receipt is needed to attest to them. A nonzero exit requires investigation. The verifier discards the app's own verdict and recomputes the chain and prefix. Preserve original evidence before attempting repairs.

## Monitoring and recovery

The owner status distinguishes verified, missing, stale and failed. A verified receipt covers only its stated prefix. Missing means the expected first receipt has not been seen. Stale means the latest valid archive day precedes today's UTC day. Failed covers missing storage, wrong key, malformed records, broken links, history rollback or a differing local checkpoint. Check the archive independently even if the UI looks healthy.

Publication checks the archive against the current history before extending it and refuses to overwrite any existing day. A repeated successful publication is safe. A failed workspace leaves the daily job eligible for bounded queue retries while other workspaces can finish. Check failed jobs after retry exhaustion and follow the normal job recovery procedure. A partial file, changed checkpoint or key mismatch requires operator review. Do not delete or replace the disputed receipt.

This release uses one pinned public key per archive. Before key rotation retain the prior archive, trusted public key and a matching verified export, then establish a separately reviewed new archive epoch. The service clock supplies dates. There is no independent trusted timestamp. Independent custody of the archive, expected dates and public key is required to detect loss of an entire archive or rollback to an older valid prefix. Compromise of the signing worker can affect future entries.

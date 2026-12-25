# Harness runtime preflight

Run this check before opening a deployment to agent traffic and again after each release, configuration change or slot restart. The command runs only on request. It never enables a flag, applies a migration, starts the app or worker, contacts a model, claims a job or writes to the database. All new switches default off. A disabled runtime returns a nonzero exit without connecting to MariaDB.

## Collect three reports

Use Node.js 22 or newer in each deployed build with its actual service environment, identity, mounts and installed dependencies. Each command runs on the role named in it. Do not run all three in one web shell and relabel the results. The role argument is an operator assertion.

Use a private directory outside the repository and web root for the redirected JSON. The examples assume this directory already exists and only the operator can access it.

~~~sh
# First web slot
node scripts/harness-preflight.mjs inspect web-a > /private/preflight/web-a.json

# Second web slot
node scripts/harness-preflight.mjs inspect web-b > /private/preflight/web-b.json

# Standalone job worker
node scripts/harness-preflight.mjs inspect worker > /private/preflight/worker.json
~~~

Exit 0 means all checks for this role passed. Exit 1 means inspect the JSON issues and keep the deployment out of service until the discrepancy is resolved. Use the existing app configuration loader, including its local and packed settings precedence. Production boot checks apply when NODE_ENV is production. The report uses the full 40-character APP_COMMIT from the release. A missing or shortened stamp fails.

Collect the three JSON files by a trusted channel. Run this final command on a trusted machine within 15 minutes. It needs only Node and the script. The comparison does not load application settings or connect to a database.

~~~sh
node scripts/harness-preflight.mjs compare /private/preflight/web-a.json /private/preflight/web-b.json /private/preflight/worker.json
~~~

Require exit 0, `ready: true`, the reviewed commit, the intended flags and `production: true` for production. A successful lab comparison can say `production: false`. A stale snapshot, a clock more than 30 seconds ahead of the verifier, duplicate roles, invalid files, missing data or any reported failure blocks comparison. The comparator only prints known issue labels and validated release metadata.

## What it checks

- The [contractor runtime](harness-runtime.md) requires HARNESS_RUNTIME, HARNESS_BRIEF, HARNESS_WORKLOG, HARNESS_POLICY, HARNESS_KEYS, HARNESS_SOPS, HARNESS_DELEGATE, HARNESS_ORG and HARNESS_TAB set to 1, plus a nonempty HARNESS_SIGNING_KEY. Flags accept 1, 0 or unset. All three roles must agree on the required and optional switches, production mode, full commit and a digest of selected critical source files.
- Optional switches include HARNESS_GOALS, HARNESS_BRAIN, HARNESS_CUSTOM_TOOLS, HARNESS_CUSTOM_CODE (which also requires HARNESS_CUSTOM_TOOLS), HARNESS_SEATS, HARNESS_PACKAGING and HARNESS_ANCHOR. Goals and custom tools require the configured vault material to be at least 32 bytes. The check follows the planner's VAULT_MASTER_KEY then FLOWS_VAULT_KEY precedence. No shared secret value or secret fingerprint appears in a report.
- Database access is limited to SELECT queries for server clock and identity, information_schema columns and unique indexes, and the migration ledgers. The role needs visibility of these metadata and read access to schema_migrations and schema_migration_runs. A 30-second or larger host/database clock offset fails. An opaque database identifier is derived from the server hostname, port and selected database. The schema digest covers the inspected tables, including their column types and unique keys, and relevant migration records.
- Missing tables, critical columns, critical unique constraints and incomplete or mismatched migration checksums block the release. Core migration checks cover 832, 842, 843, 845 and 850. Brain adds 844, custom tools add 847 (plus 848 when HARNESS_CUSTOM_CODE is enabled), seat profiles add 849 and goals add 851. Resolve mismatches through the normal reviewed migration process. Never edit a completed migration or its ledger to obtain a passing report.
- Both web slots must agree on the effective RUN_BACKGROUND_JOBS switch. With [external checkpoints](harness-anchors.md), both must use RUN_BACKGROUND_JOBS=0 and omit the archive private key path. The standalone worker needs the matching Ed25519 signing key outside the archive. All roles need the archive marker and the same public key. Disable external web cron calls to /jobs/tick in this topology because that route can also claim jobs. A deployment with only an embedded web scheduler cannot prove the three-role setup with this check.

## Limits and follow-up

Reports are unsigned snapshots. Their origin and role labels rely on the operator. The release stamp and selected files do not attest to all loaded code or prove a process was restarted. A replica, proxy or changed database hostname may require investigating a database mismatch. The identity digest cannot distinguish cloned servers with identical settings. The check covers a selected schema contract and compares observed metadata across roles. It cannot rule out every schema error shared by all three.

Confirm shared signing and encryption keys through the secret manager's deployment versions. Key presence alone cannot show equality. No credential decryption, external service call, archive write test or proof of immutable storage occurs. The command does not inspect customer records, actual job activity or worker heartbeats. Verify worker and scheduler liveness, send a disposable non-delivering test through the normal route, observe the approval boundary and check the resulting receipts independently. Keep agent access paused during remediation and repeat all three checks on the same candidate.

## Focused test

Run `node scripts/quiet.mjs -- node --test test/harness.preflight.test.js`. The database case uses TEST_DATABASE_URL only when provided and requires an already migrated isolated rankhub_test database. It does not migrate or reset tables.

# Contributing to RankHub

Thank you for helping make RankHub better. RankHub is built by a working contracting operation first and shared openly so small service businesses, operators, and developers can inspect, self-host, and improve it together.

---

## 1. Ground Rules Every Change Must Follow

1. **Both shells stay in parity.** RankHub runs two UI shells over one data layer: **Classic** (`/overview`, desk view) and **ROS** (`/library`, phone-first app view), plus the **REST API** (`/api/v1`) and **MCP** (`/mcp`). User-facing features should work cleanly in both shells and include Spanish translations in `src/i18n-es.js` where templates use `tr(...)`.
2. **Every query is scoped by `workspace_id` (and `project_id` where project-owned).** Never write an unscoped query against tenant data. `npm run gates` checks this statically.
3. **Money is integer cents.** Never store or calculate currency in floating-point dollars. Posted entries in `Books` (the double-entry ledger) are immutable: corrections happen through reversal entries, never `UPDATE` or `DELETE` on posted lines.
4. **Additive, idempotent migrations only.** Take the next free migration number shown at the top of `docs/MAP.md` (`migrations/<NNN>_<topic>.sql`). Never drop tables, drop columns, rename columns, or renumber existing migrations — migrations run automatically on boot against live databases.
5. **Fictional fixtures only — zero real PII or secrets.** Use invented names and `example.com` domains/emails in tests, docs, and seed files. Never include real customer records, phone numbers, addresses, API keys, or `.env` files.
6. **Clean, honest copy.** No profanity, religion, politics, or crude humor anywhere in code, fixtures, UI copy, or comments. Never invent statistics or fake social proof; every displayed metric must come from a real query or cite its source.

---

## 2. Local Development Setup

Requirements: **Node.js 22 LTS** (`.nvmrc` = `22`), **npm**, and **MariaDB 10.11+** (recommended; matches production and the full migration history — note that MySQL 8 reserves `last_value`, used in migration 332, so run tests against MariaDB 10.11).

```bash
# 1. Install dependencies
npm ci --ignore-scripts

# 2. Start MariaDB 10.11 (for example via docker-compose.selfhost.yml or local MariaDB on port 3307)
docker compose -f docker-compose.selfhost.yml up -d db

# 3. Copy placeholder config and run locally
cp .env.example .env
DATABASE_URL=mysql://rankhub:rankhub@127.0.0.1:3307/rankhub \
  SESSION_SECRET=local-dev-secret-at-least-32-chars \
  JOBS_KEY=local-dev-jobs-key \
  OWNER_EMAIL=owner@example.com \
  OWNER_PASSWORD=devpassword12345 \
  npm run dev
```

---

## 3. Testing & Pre-PR Checks

- **Write a failing test first.** A test that cannot fail is not a test.
- **Run one test file at a time against an isolated MariaDB test database** (running the entire 1,700+ file suite concurrently against one database causes lock contention):
  ```bash
  TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_dev \
    node scripts/quiet.mjs -- node --test test/<your-feature>.test.js
  ```
- **Regenerate the code map** if you added or changed a route, table, migration, or test file:
  ```bash
  npm run map
  ```
- **Run the static type ratchet and rule gates** before opening your pull request:
  ```bash
  npm run typecheck
  npm run gates -- --human
  ```
  Both must exit `0` with zero new violations.

---

## 4. Contributor License Agreement (CLA Required — No CLA, No Merge)

RankHub's public repository is licensed under **GNU AGPL-3.0** ([`LICENSE`](LICENSE)) so improvements to hosted forks flow back into the open, while trademarks stay with the project ([`TRADEMARK.md`](TRADEMARK.md)) and paid commercial AGPL-3.0 exceptions are available from the copyright holder.

**Outside contributors must sign our light Contributor License Agreement ([`CLA.md`](CLA.md)) before any Pull Request is merged. No CLA, no merge.**

1. **Why a CLA is required:** You retain full copyright to your work, while granting the project owner (**Marcos Gil**) the perpetual right to ship your contribution in the AGPL-3.0 public repository, operate it in the official hosted service, relicense if needed, and issue paid commercial license exceptions to companies that cannot accept AGPL-3.0.
2. **How to sign:**
   - Sign off every commit with `git commit -s` (`Signed-off-by: Your Full Name <you@example.com>`), **and**
   - Check the CLA box and complete the typed signature line in the Pull Request template confirming your agreement to **[`CLA.md`](CLA.md)**.

---

## 5. Submitting a Pull Request

1. Fork the repository and cut a topic branch from `main` (`feat/<topic>` or `fix/<topic>`).
2. Explain the real workflow or bug your change addresses.
3. Include your failing-then-passing test output, migration number (if any), and mobile (390px) + desktop UI verification notes for visual changes (`Classic` + `ROS` parity is mandatory).
4. Complete the **[`CLA.md`](CLA.md)** signature line and verification checklist in the PR template.

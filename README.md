# RankHub

**The open-source business operating system and Bring-Your-Own-AI harness for contractors and local service companies.**

Jobs, proposals, sketch & phone-scan measurements, scheduling, CRM, customer portals, double-entry `Books`, workflow automations (`Flows` — including a sandboxed Code node and a native Google Sheets node), SEO/AEO growth tools, AI employees, a go-to-market harness and App Factory, and a full REST + MCP API — **453 tools across 22 toolkits** (430 named MCP wrappers), with scoped developer keys, gate bundles, and native change packets so any AI agent can build and improve apps inside the workspace under the same approval gates. In two shells (phone-first **ROS** and desk **Classic**), bilingual English / Español.

- **Free to self-host (`$0`)** — full product under **GNU AGPL-3.0**, no license fee, no per-seat charge, no AI credit meter, no phone-home telemetry.
- **Official managed hosting (HarnessBiz) at [verticalagent.app](https://verticalagent.app)** — `$37/month` flat per workspace (unlimited team seats, no AI credit meter, max 3 hosted businesses per trade per area).
- **Commercial license exception** — paid exception available for organizations that cannot accept AGPL-3.0 copyleft terms (`support@verticalagent.app`).

## Quick Self-Host Install (Docker Compose)

See **[`INSTALL.md`](INSTALL.md)** for full requirements (Node.js 22 LTS, MariaDB 10.11+, 2+ GB RAM), TLS, backups, and upgrades.

```bash
git clone https://github.com/DevMarcosgil/rankhub-oss.git
cd rankhub-oss
cp .env.example .env && chmod 600 .env
# Edit .env: set SESSION_SECRET, JOBS_KEY, DB_PASSWORD, DB_ROOT_PASSWORD, APP_URL, OWNER_EMAIL, OWNER_PASSWORD
docker compose -f docker-compose.selfhost.yml up -d --build
curl -fsS http://127.0.0.1:3000/healthz
```

## Licensing & Governance

- **Code:** GNU AGPL-3.0 ([`LICENSE`](LICENSE)) — preserve [`NOTICE`](NOTICE).
- **Contributions:** Outside PRs require [`CLA.md`](CLA.md) (**no CLA, no merge**). Read [`CONTRIBUTING.md`](CONTRIBUTING.md).
- **Trademarks:** See [`TRADEMARK.md`](TRADEMARK.md). Third-party notices: [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- **Security & Conduct:** [`SECURITY.md`](SECURITY.md) · [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

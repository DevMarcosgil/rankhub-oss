# Self-Hosting RankHub (`INSTALL.md`)

RankHub is free to self-host under the **GNU AGPL-3.0** license. Every product feature — both the **ROS** and **Classic** shells, Jobs, Proposals, Sketch & Scan, CRM, Books, Flows, and the **Bring-Your-Own-AI** MCP/Harness surface — ships in the self-hosted build with **no per-seat fees, no license key, no AI credit meter, and no telemetry/phone-home**.

> Don't want to manage servers, MariaDB backups, TLS certificates, or upgrades? Use the official managed service (**HarnessBiz**) at **[verticalagent.app](https://verticalagent.app)** (**$37/month** flat per workspace, unlimited team seats, no AI credit meter, max 3 hosted businesses per trade per area).

---

## 1. Honest System Requirements

| Resource | Minimum (1 small business) | Recommended (production crew + worker) |
|---|---|---|
| OS | Ubuntu 22.04 / 24.04 LTS or Debian 12 (x86_64 or arm64) | Ubuntu 24.04 LTS |
| CPU | 2 vCPU | 2–4 vCPU |
| RAM | **2 GB RAM** (1 GB swap recommended) | **4 GB RAM** |
| Disk | 20 GB SSD (+ space for job photos in `FILE_STORAGE_DIR`) | 40+ GB NVMe SSD |
| Runtime | Docker Engine 24+ & Docker Compose v2 *(or Node.js 22 LTS + MariaDB 10.11+)* | Docker Compose v2 |

> **Database note:** Use **MariaDB 10.11+** in production and testing. Migration 332 uses a column named `last_value`, which is permitted in MariaDB 10.6–12.x and reserved in MySQL 8. `docker-compose.selfhost.yml` pins `mariadb:10.11` out of the box.

---

## 2. Quick Install with Docker Compose (Recommended)

These steps take a clean Ubuntu VPS from zero to a working RankHub login in about 3 minutes.

### Step 1 — Clone the repository

```bash
git clone https://github.com/DevMarcosgil/rankhub-oss.git
cd rankhub-oss
```

### Step 2 — Create your `.env` file

```bash
cp .env.example .env
chmod 600 .env
```

Generate strong secrets and set your first owner login in `.env`:

```bash
# Generate random 32-byte secrets and print lines to set in .env:
printf "SESSION_SECRET=%s\nJOBS_KEY=%s\nDB_PASSWORD=%s\nDB_ROOT_PASSWORD=%s\n" \
  "$(openssl rand -hex 32)" \
  "$(openssl rand -hex 24)" \
  "$(openssl rand -hex 16)" \
  "$(openssl rand -hex 16)"
```

Edit `.env` and set at minimum:

```dotenv
APP_NAME=RankHub
APP_URL=https://ops.yourdomain.com
OWNER_EMAIL=owner@yourdomain.com
OWNER_PASSWORD=choose-a-strong-12-plus-char-password
SESSION_SECRET=<paste-generated-session-secret>
JOBS_KEY=<paste-generated-jobs-key>
DB_PASSWORD=<paste-generated-db-password>
DB_ROOT_PASSWORD=<paste-generated-db-root-password>
```

### Step 3 — Start RankHub + MariaDB + Background Worker

```bash
docker compose -f docker-compose.selfhost.yml up -d --build
```

On first boot, RankHub automatically runs all database migrations in `migrations/` and provisions your owner workspace from `OWNER_EMAIL` and `OWNER_PASSWORD` (if set; otherwise visit `/signup` while `SIGNUP_ENABLED=1` to create your owner account in the browser).

### Step 4 — Verify health and sign in

```bash
curl -fsS http://127.0.0.1:3000/healthz
```

Expected response includes `"ok":true` and `"db":true`.

- **Local test:** Open `http://127.0.0.1:3000/login` and sign in with `OWNER_EMAIL` and `OWNER_PASSWORD`.
- **Production HTTPS:** Put Caddy or Nginx in front of `127.0.0.1:3000` with `TRUST_PROXY=1` and `APP_URL=https://ops.yourdomain.com`. Example Caddyfile:
  ```caddyfile
  ops.yourdomain.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
  }
  ```

---

## 3. Direct Node.js 22 + MariaDB Install (No Docker)

If you prefer running directly on a Linux host without Docker:

```bash
# 1. Install Node.js 22 LTS and MariaDB 10.11 (+ optional media/OCR helpers)
sudo apt-get update
sudo apt-get install -y mariadb-server ffmpeg poppler-utils tesseract-ocr

# 2. Create database and least-privilege user
sudo mariadb -e "
  CREATE DATABASE rankhub CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  CREATE USER 'rankhub'@'127.0.0.1' IDENTIFIED BY 'CHANGE_THIS_DB_PASSWORD';
  GRANT ALL PRIVILEGES ON rankhub.* TO 'rankhub'@'127.0.0.1';
  FLUSH PRIVILEGES;
"

# 3. Install npm packages and configure .env
npm ci --omit=dev --ignore-scripts
cp .env.example .env && chmod 600 .env
# Set DATABASE_URL=mysql://rankhub:CHANGE_THIS_DB_PASSWORD@127.0.0.1:3306/rankhub
# Set SESSION_SECRET, JOBS_KEY, APP_URL, OWNER_EMAIL, OWNER_PASSWORD

# 4. Start the web server (runs migrations automatically on boot) and worker
npm start
# In a second systemd service or process:
npm run worker
```

---

## 4. Connecting Your Own AI (MCP / API Keys)

1. Sign in as the workspace owner and complete the quick `/setup` business wizard.
2. Go to **Settings → API keys** (`/settings/api-keys` in Classic, or `/ros/settings/api-mcp` in ROS).
3. Mint a scoped API key (start with `read`, then enable `run` or `write` as needed; outbound sends and money actions remain gated by owner approval).
4. Point Claude Code, Claude Desktop, Cursor, Hermes, OpenClaw, or any MCP client at your workspace `/mcp` endpoint or `npx rankhub-mcp` (`RANKHUB_URL` + `RANKHUB_API_KEY`).

---

## 5. Backups & Upgrades

```bash
# Daily database backup (run before every upgrade)
docker compose -f docker-compose.selfhost.yml exec -T db \
  mariadb-dump -u rankhub -p"$DB_PASSWORD" --single-transaction rankhub \
  | gzip > "rankhub-backup-$(date +%F).sql.gz"

# Upgrade to latest release
git pull --ff-only
docker compose -f docker-compose.selfhost.yml up -d --build
```

Also back up your persistent `rankhub_uploads` volume (`FILE_STORAGE_DIR`) so job photos and signed PDFs are preserved alongside your SQL dump.

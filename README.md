<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/static/img/logo.svg">
    <img src="app/static/img/logo-transparent.svg" alt="PVE ZFS Tool" width="500">
  </picture>
</p>

<p align="center">A Docker-based web application for managing ZFS pools, datasets, snapshots, and auto-snapshots across one or more Proxmox VE hosts via SSH.</p>

<p align="center">
  <b>English</b> &middot; <a href="README_DE.md">Deutsch</a>
</p>

<p align="center">
  <a href="https://ko-fi.com/onlinecrash24" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-%23FFDD00?style=for-the-badge&logo=kofi&logoColor=black" alt="Buy me a coffee"></a>
</p>

## What it is

Manage ZFS across several Proxmox VE hosts from one place: pull a single file
out of a VM or LXC snapshot, set up `bashclub-zsync` replication with a wizard,
and see per guest whether it actually has a backup **and** a replica — not just
whether a job exists.

It talks to your hosts over SSH and runs the same commands you would (`zfs`,
`zpool`, `qm`, `pct`, `pvesh`). Nothing is installed on the hosts.

## Who it is for

Anyone running **ZFS on one or more Proxmox VE nodes** who wants a shared view
of snapshots, replication and backups without opening five SSH sessions.

**Not for you if:**

- you don't use ZFS on your Proxmox hosts — almost nothing here applies
- you want a **PVE cluster manager**. This is not one; it complements the
  Proxmox UI rather than replacing it
- you want to **replace Proxmox Backup Server**. It *reads* your backups to tell
  you what is protected; it never creates or deletes one
- you want an agent on each host. There is none, by design

## What it does that other tools don't

- **File-level restore from a snapshot.** Browse a VM's zvol snapshot down to
  the individual file — partitions are detected via `kpartx`, NTFS included
  (`ntfs-3g`) — and restore just that file. No full rollback, no cloning the
  guest first.
- **Replicas matched by snapshot GUID.** A ZFS snapshot's GUID survives
  `send`/`recv`, so a replica is matched to its source by *proof* rather than by
  guessing from names or paths. That also makes the reverse case visible: a host
  configured as a replication target that holds the newest snapshots means
  replication reversed or stopped — and you only find that out during a restore.
- **Backup and replication judged together.** A guest with three replicas and no
  backup survives a dead disk but not ransomware. A guest with a backup and no
  replica is covered. The overview says which, per guest, instead of counting
  copies.
- **A replication wizard for `bashclub-zsync`** that installs the package on
  both sides, bootstraps passwordless SSH from target to source, and writes the
  per-source config.

**[→ Full feature list](FEATURES.md)**

## What this tool can reach

Worth reading before you install it — it holds a lot of access on purpose.

- **Root SSH on every host you register.** A key pair is generated on first
  start; the private half stays in the `ssh-keys` volume
  (`/root/.ssh/id_ed25519`), and you paste the public half into each host's
  `authorized_keys` yourself. Everything — listing pools, creating and
  destroying snapshots, migrating guests, restoring configurations — runs as
  root over that connection. Treat access to this web UI as equivalent to an
  admin SSH session on all of your nodes.
- **The container runs as root**, but needs neither `privileged` nor any host
  mount.
- **The web login is the door in front of it.** Session-based, credentials from
  environment variables, with a rate limit against brute force. Set them (see
  [Configuration](#environment-variables)) and put it behind HTTPS.
- **By default nothing leaves your network.** The AI reports are the single
  exception and they are opt-in: without an API key nothing is sent at all, with
  Ollama everything stays local, and "Export raw data" shows you the exact JSON
  that would be transmitted.
- **`/metrics` returns 404** unless you set `PROMETHEUS_TOKEN`.
- **Every state change is recorded** in the audit log — who, when, what, from
  which IP.
- **Ad-hoc passwords** (used to reach a host that has lost its key during a
  disaster recovery) live only for that one operation. They are never written to
  disk and never logged.
- **What it never does:** no telemetry, no phone-home, no auto-update.

Hardening in place: CSRF tokens on every state-changing request, whitelist
validation before shell execution, SSH host-key verification (TOFU), one-click
key rotation that deploys the new key everywhere before removing the old one,
and path-traversal protection on the file browser. The full list is in
[FEATURES.md](FEATURES.md#security).

[SECURITY.md](SECURITY.md) says where to report a vulnerability, what counts as
one, and which weaknesses are known and accepted today.
[CHANGELOG.md](CHANGELOG.md) has every release.

## Quick Start

### Option 1: Docker Compose with GHCR Image (recommended)

Create a `docker-compose.yml`:

```yaml
services:
  zfs-tool:
    image: ghcr.io/onlinecrash24/pve-zfs-tool:latest
    container_name: zfs-tool
    restart: unless-stopped
    ports:
      - "5000:5000"   # all interfaces, plain HTTP -- behind a reverse proxy bind it to the proxy only, e.g. "127.0.0.1:5000:5000"
    volumes:
      - ssh-keys:/root/.ssh
      - zfs-data:/app/data
    environment:
      - SECRET_KEY=your-secret-key-here       # CHANGE THIS!
      - ADMIN_USER=admin                      # CHANGE THIS!
      - ADMIN_PASSWORD=your-strong-password    # CHANGE THIS!
      - FORCE_HTTPS=true                      # Set to false if not behind HTTPS proxy
      - TZ=UTC                                # Timezone (e.g. Europe/Berlin)
      - DEFAULT_LANG=en                       # Default UI language: de or en

volumes:
  ssh-keys:
  zfs-data:
```

```bash
docker compose up -d
```

### Option 2: Manual Build from Source

```bash
git clone https://github.com/onlinecrash24/pve-zfs-tool.git
cd pve-zfs-tool
docker compose up -d --build
```

### Health check

The image ships a health check, so `docker ps` reports `healthy` or `unhealthy`
instead of only `Up`. Compose inherits it from the image — there is nothing to
add to your `docker-compose.yml`.

It requests `/login` every 30 s. That path renders a real page, so a pass means
the application is serving rather than merely that the port is open. The first
check is deferred 20 s to cover start-up, and three consecutive failures mark
the container unhealthy.

Worth knowing: Docker does not restart an unhealthy container by itself.
`restart: unless-stopped` covers a crash; acting on unhealthy-but-running needs
an orchestrator or a watchdog. What the status does give you for free is a
dependency gate:

```yaml
depends_on:
  zfs-tool:
    condition: service_healthy
```

---

Open the web UI at `http://DOCKER-HOST-IP:5000`

> **Important:** Change `SECRET_KEY`, `ADMIN_USER`, and `ADMIN_PASSWORD` before deploying to production. A placeholder `SECRET_KEY` is replaced by a random one at startup (and logged). An empty `ADMIN_PASSWORD` refuses to start; a placeholder or a short one (fewer than 12 characters) starts, but is logged and shown as a banner in the UI after every login until it is changed -- this UI is root on every node, and the choice is yours.

## Setup

1. **Start the container** -- The SSH key pair is generated automatically on first start.
2. **Login** -- Open the web UI and log in with the credentials configured in `docker-compose.yml`.
3. **Copy the public key** -- The public key is displayed on the home page. Copy it.
4. **Add to Proxmox hosts** -- Paste the key into `~/.ssh/authorized_keys` on each Proxmox host:
   ```bash
   echo "ssh-ed25519 AAAA... zfs-tool@docker" >> /root/.ssh/authorized_keys
   ```
5. **Add hosts in the UI** -- Go to "Hosts", add name, IP, port, and user. The host is probed on add and must be a Proxmox VE node (a standalone Proxmox Backup Server is refused -- its backups are read through the PVE nodes instead); step 4 has to be done first, otherwise the check cannot run and you are asked whether to add the host unverified.
6. **Test connection** -- Click "Test" to verify SSH connectivity.
7. **Manage ZFS** -- Select a host from the dropdown and explore pools, snapshots, etc.

## Prerequisites on Proxmox Host (optional)

For **VM file-level restore**, the following packages must be installed on the Proxmox host(s):

```bash
apt install kpartx          # Required — partition detection for zvol snapshots
apt install ntfs-3g         # Optional — only needed for Windows VM NTFS partitions
```

> `kpartx` may already be installed as part of `multipath-tools`. Check with `which kpartx`.

## HTTPS with Reverse Proxy (recommended)

For production deployments, place the container behind an HTTPS reverse proxy. The application includes `ProxyFix` middleware and automatically trusts `X-Forwarded-*` headers from your proxy.

Set `FORCE_HTTPS=true` in your `docker-compose.yml` to enable secure session cookies and HSTS, and
`TRUST_PROXY=true` so the application takes the client address from `X-Forwarded-For`
rather than seeing every user as the proxy. Without it the login rate limit treats all
users as one and the audit log records the proxy's address. Do **not** set it on a port
that is reachable directly: the header can be written by any client, and trusting it
there would let a caller choose its own address and bypass the rate limit.

### Nginx Proxy Manager (NPM)

1. Add a new Proxy Host in NPM
2. Set the forward hostname to the Docker host IP (or container name if in the same Docker network)
3. Set the forward port to `5000`
4. Enable SSL via Let's Encrypt on the SSL tab
5. Under **Advanced** tab, no extra config needed -- NPM sets all required headers automatically

> **Tip:** If NPM and zfs-tool run on the same Docker host, add them to the same Docker network for reliable connectivity.

### Caddy (automatic TLS)

```
zfs.example.com {
    reverse_proxy localhost:5000
}
```

### nginx

```nginx
server {
    listen 443 ssl;
    server_name zfs.example.com;
    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://localhost:5000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## Notifications Setup

### Telegram
1. Create a bot via [@BotFather](https://t.me/BotFather) on Telegram
2. Get your Chat ID via [@userinfobot](https://t.me/userinfobot) or [@getidsbot](https://t.me/getidsbot)
3. For group notifications, add the bot to the group and use the group Chat ID (starts with `-100`)
4. Enter Bot Token and Chat ID in the Notifications settings
5. Click "Send Test" to verify

### Gotify
1. Set up a [Gotify](https://gotify.net/) server
2. Create an application in Gotify and copy the app token
3. Enter the server URL and token in the Notifications settings
4. Click "Send Test" to verify

### Matrix
1. Get your homeserver URL (e.g. `https://matrix.org`)
2. Get an access token from Element: Settings → Help & About → Access Token
3. Get the room ID (e.g. `!abc123:matrix.org`) from room settings in Element
4. Enter homeserver URL, access token, and room ID in the Notifications settings
5. Click "Send Test" to verify

### Webhook

1. Enter the URL of any endpoint that accepts JSON -- n8n, a Slack incoming webhook, a monitoring bridge. The URL usually carries the receiver's token, so treat it as a credential
2. Pick a starting template (Generic or Slack) and edit it freely; **Preview** shows the exact body for a sample event
3. Optionally add extra headers (e.g. `Authorization: Bearer ...`)
4. Click "Send Test" to verify

The generic template produces this document. Placeholders that make up a whole value keep their type; `state_code` follows Nagios (0 ok, 1 warning, 2 critical). Paired events share a `key` and arrive as `new` then `resolved`, so a receiver can close what it opened:

```json
{
  "source": "pve-zfs-tool", "version": "v0.9.924",
  "event": "host_offline", "state": "new",
  "severity": "critical", "state_code": 2, "priority": 8,
  "title": "Host Offline", "message": "pve1 (10.0.0.5) is not reachable via SSH.",
  "host": "pve1", "key": "host_offline:10.0.0.5",
  "timestamp": "2026-09-03T21:14:00+02:00"
}
```

## Miyagi© (optional)

Miyagi© is a protected name of [sysops GmbH](https://sysops.de); the concept and the script are theirs. Thank you. It describes a backup host that is off most of the day: it wakes, pulls the ZFS replicas, has the source back itself up to a Proxmox Backup Server, runs its maintenance and shuts down again. This tool does not ship the script. Under **Miyagi©** it fetches it on the backup host from the upstream repository and does the handwork around it.

- **What the tool sets up:** the script (cloned on the backup host, so that host needs outbound HTTPS to the repository), bashclub-zsync and checkzfs, the SSH trust from the backup host to the source, the per-source config, the wrapper with its cron lines, Wake-on-LAN, and the result directory on the source.
- **What stays handwork:** the backup user, its token and the datastore on the PBS, the PBS storage entry on the source, and the backup host's key in the PBS's `authorized_keys`. The tool shows the key and can ask the backup host whether it reaches the PBS; it opens no connection to the backup server itself.
- **What it reads, and from where:** the last run from the source, in `/var/lib/check_mk_agent/spool/`, where the script leaves its result files. The tool reads them in Checkmk's place — no Checkmk server or agent is needed, only the directory, which the setup creates.
- **What it reports:** a run that failed, a run that did not happen in time, a backup host that was woken and never reported, and the recovery. Switch the *Backup run* event on or off under Notifications.

The backup host has to be registered here for the setup, which gives this tool root SSH on it (see [SECURITY.md](SECURITY.md)). Monitoring and waking work without that: a MAC address is enough.

## Prometheus Integration (optional)

Set the `PROMETHEUS_TOKEN` environment variable to enable the `/metrics` endpoint (it stays `404` otherwise). Example Prometheus scrape config:

```yaml
scrape_configs:
  - job_name: pvezfs
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: your-long-random-token
    static_configs:
      - targets: ['zfs-tool.example.com']
```

Exposed metrics include: `pvezfs_host_reachable`, `pvezfs_pool_capacity_percent`, `pvezfs_pool_size_bytes`, `pvezfs_pool_alloc_bytes`, `pvezfs_pool_free_bytes`, `pvezfs_pool_fragmentation_percent`, `pvezfs_pool_health{state="…"}`, `pvezfs_pool_error_total_sum`, `pvezfs_pool_forecast_days_until_full`, and a scrape timestamp.

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SECRET_KEY` | `dev-key-change-me` | Flask session secret key -- **must be changed!** |
| `ADMIN_USER` | `admin` | Login username -- **should be changed** |
| `ADMIN_PASSWORD` | *(none)* | Login password, **required** (empty refuses to start). A placeholder or fewer than 12 characters is accepted with a warning in the log and a banner in the UI |
| `FORCE_HTTPS` | `true` | Secure session cookies and HSTS -- set to `false` if not behind HTTPS proxy |
| `TRUST_PROXY` | unset | Take the client address from `X-Forwarded-For`. **Only** behind a reverse proxy -- on a directly reachable port any client could pick its own address and bypass the login rate limit |
| `TZ` | `UTC` | Timezone for reports and scheduler (e.g. `Europe/Berlin`, `America/New_York`) |
| `HOST_OFFLINE_CONFIRM_SEC` | `45` | A host that was up and fails one SSH probe is probed again after this many seconds before "Host Offline" fires -- an sshd restart during a package update is not an outage. `0` reports on the first failed probe |
| `DEFAULT_LANG` | `en` | Default UI language for new visitors (`de` or `en`); users can still switch |
| `METRICS_RETENTION_DAYS` | `90` | How long pool + disk (SMART) samples are kept before auto-cleanup; `<=0` keeps forever |
| `AUDIT_RETENTION_DAYS` | `365` | How long audit-log entries are kept; `<=0` keeps forever |
| `PROMETHEUS_TOKEN` | _(unset)_ | Opt-in bearer token for `/metrics` endpoint. If unset, the Prometheus exporter is disabled |
| `MIYAGI_REPO_URL` | `https://gitea.perlbach24.de/scripte/miyagi-backup-v3.git` | Repository the Miyagi© script is cloned from on the backup host. Only a plain `https://` URL is accepted; anything else falls back to the default |

### Persistent Volumes

| Volume | Path | Description |
|--------|------|-------------|
| `ssh-keys` | `/root/.ssh` | SSH key pair (persisted across restarts) |
| `zfs-data` | `/app/data` | Host config, notification settings, AI reports, SSH known hosts |

## Tech Stack

- **Backend** -- Python 3.14, Flask, Paramiko (SSH), Gunicorn, fpdf2
- **Frontend** -- Vanilla JavaScript SPA, CSS dark theme
- **Deployment** -- Docker, Docker Compose, GitHub Container Registry

## Project Structure

```
pve-zfs-tool/
├── Dockerfile
├── docker-compose.yml
├── entrypoint.sh
├── requirements.txt
└── app/
    ├── main.py              # Flask API routes & authentication
    ├── ssh_manager.py       # SSH connection, host management, key rotation
    ├── zfs_commands.py      # ZFS command wrappers via SSH (cached reads)
    ├── validators.py        # Input validation (whitelist-based)
    ├── cache.py             # TTL in-memory cache for SSH results
    ├── database.py          # Shared SQLite (metrics / audit / monitor state)
    ├── metrics.py           # Background sampler + pool timeseries queries
    ├── monitor.py           # Proactive state-change notifications
    ├── analytics.py         # Dashboard aggregation, forecast, Prometheus
    ├── audit.py             # Audit-log writer and query API
    ├── ai_reports.py        # AI-powered ZFS analysis & reports
    ├── ai_pdf.py            # PDF report generation
    ├── snapshot_analysis.py # Shared snapshot health analysis (UI + AI)
    ├── autosnap.py          # zfs-auto-snapshot retention editor (cron files)
    ├── hostbackup.py        # Proxmox host config backups (create/schedule/prune)
    ├── timezone.py          # Timezone helper (TZ environment variable)
    ├── notifications.py     # Telegram, Gotify, Matrix & Email notifications
    ├── replication.py       # bashclub-zsync integration (install, config, cron, checkzfs)
    ├── replication_monitor.py # Replication lag detection + status (sampler hook)
    ├── miyagi.py            # Miyagi(c) by sysops: setup, config, schedule, run on the backup host
    ├── backup_cycle.py      # The last run read from the source, monitoring, wake schedule
    ├── backups.py           # Backup state per guest (storages, node task log)
    ├── dr.py                # Disaster recovery (replica discovery, reverse sync, config restore + package reinstall)
    ├── tasks.py             # In-memory async task registry (long-running ops)
    ├── templates/
    │   ├── index.html       # Single-page application
    │   └── login.html       # Login page
    └── static/
        ├── css/style.css    # Dark theme UI
        ├── js/app.js        # Frontend logic
        └── js/i18n.js       # EN/DE translations
```

## Development

```bash
pip install -r requirements-dev.txt
pytest                              # the test suite, no hosts needed
pip-audit -r requirements.txt       # known vulnerabilities in the pinned dependencies
```

CI runs both. The audit is advisory on the `dev` branch and a gate on release
tags, so a release never ships a known, fixable vulnerability. It checks the
Python dependency set at source level; the Debian base layer and anything
vendored inside another package are the image scan's job (Trivy or similar
against `ghcr.io/onlinecrash24/pve-zfs-tool`).

## Support the project

The tool is free and stays free. If it saves you an afternoon, a coffee is a
nice way to say so: [ko-fi.com/onlinecrash24](https://ko-fi.com/onlinecrash24). Bug reports and
field reports are worth just as much -- most of what is in here came from one.

## License

MIT

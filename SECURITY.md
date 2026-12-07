# Security Policy

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:
**[Report a vulnerability](https://github.com/onlinecrash24/pve-zfs-tool/security/advisories/new)**
(Security tab → Report a vulnerability). It is private to you and the
maintainer, and it keeps the report, the discussion, and the eventual advisory
in one place.

If you would rather not use GitHub, email **webmaster@onlinecrash24.de** with
`pve-zfs-tool` in the subject. Either way, please do not open a public issue
for anything exploitable.

Useful to include, as far as you have it: the version (shown on the login page
and the home page), what an attacker would need to already have, and the
smallest reproduction you can manage.

This is a single-maintainer project, so the honest expectation is a reply
within a few days rather than a same-day acknowledgement, and a fix in the next
release rather than an out-of-band one. You will be credited in the release
notes unless you would rather not be.

## Supported versions

Only the latest release. There are no backports and no security-only branches —
if a fix ships, it ships in the next tag. Container images are published to
`ghcr.io/onlinecrash24/pve-zfs-tool`; `:latest` follows the most recent release.

## What this tool holds, on purpose

Read this before deciding whether something is a vulnerability, because most of
it looks alarming and is the design.

- **Root SSH on every host you register.** A key pair is generated on first
  start, the private half stays in the `ssh-keys` volume, and you install the
  public half yourself. Everything the tool does — listing pools, destroying
  snapshots, migrating guests, restoring configurations — runs as root over
  that connection. **Access to this web UI is equivalent to an admin SSH
  session on all of your nodes**, and it is meant to be.
- **The container runs as root**, though it needs neither `privileged` nor any
  host mount.
- **The web login is the only door in front of that.** Session-based,
  credentials from environment variables, rate-limited against brute force.
  It belongs behind HTTPS and not on an untrusted network.
- **By default nothing leaves your network.** AI reports are the single
  exception and are opt-in: without an API key nothing is sent, with Ollama
  everything stays local, and "Export raw data" shows the exact JSON that would
  be transmitted.
- **`/metrics` returns 404** unless `PROMETHEUS_TOKEN` is set.
- **Every state change is recorded** in the audit log — who, when, what, from
  which IP.
- **Ad-hoc passwords** (used to reach a host that has lost its key during a
  disaster recovery) live only for that one operation and are never written to
  disk or to the log.
- **No telemetry, no phone-home, no auto-update.**

## In scope

- Authentication or session handling that lets an unauthenticated request reach
  an authenticated route
- CSRF, XSS, or anything that makes a logged-in browser act without intent
- Command injection through a value that reaches a shell — every user-supplied
  value that ends up in an SSH command is supposed to pass an allowlist
  validator in `app/validators.py` first, so a value that gets past one is a
  finding
- Path traversal in the file-restore and host-backup paths
- Leaking credentials, API keys, or ad-hoc passwords into logs, the audit
  trail, saved configuration, or an AI report payload
- A destructive operation that runs without the server-side guard it claims

## Not in scope

- **That the tool runs privileged commands on your hosts.** That is the whole
  feature. A logged-in user destroying a dataset is the product working.
- **A weak `ADMIN_PASSWORD`.** Only an empty one refuses to start. A placeholder or a short one (fewer than 12 characters) is logged at start-up and shown as a banner in the UI after every login; whether to keep it is the operator's decision.
  They are a documented fallback and the application warns loudly about them at
  startup. Note that the repository's own `docker-compose.yml` — the one the
  build-from-source path uses — still carries those literal values, while the
  compose block in the README uses placeholders marked `CHANGE THIS!`. Setting
  them is your job either way.
- Anything that requires you to already hold the tool's private SSH key, the
  contents of the data volume, or a valid session.
- Running the UI on a public network without HTTPS.
- Denial of service by asking the tool to do expensive work you are already
  authorised to ask for.

## Security audits

- **October 2026** -- independent review by Ronald Wiesinger - IT-Services
  ([rowie.at](https://rowie.at)), covering authentication, the SSH key
  handling, the audit trail, the destructive-operation guards and the
  file-restore path. Findings were fixed in v0.9.935 and v0.9.936.
- **November 2026** -- the same reviewer re-checked v0.9.942 against that
  list: the fixes held. The findings deferred in October -- reverse sync
  bound to known replica roots, the migration plan kept server-side, a
  per-account login brake, restore path traversal, config-rewrite and
  `zfs set` quoting, notification escaping, the inventory request as POST,
  server-side sessions, HSTS and a CSP without inline script -- were fixed
  in v0.9.943.

## Known and accepted, as of v0.9.947

Stated here rather than discovered later:

- **The replication key is root on the source, from one address.**
  Replication is pull-based, so the key pair is generated on the *target* and
  its public half is installed on the *source*: a compromised source has no
  credential for the target, which is the direction that matters most. The
  installed line carries `restrict` (no PTY, no port or agent forwarding) and
  `from="<target address>"`, and a setup made before that leaves no bare line
  behind. What remains: whoever holds the target can run commands as root on
  the source, from the target's address. There is deliberately **no forced
  command** — the disaster-recovery reverse sync legitimately runs `zfs recv`
  on the source, so a command allowlist would either break DR or permit the
  one thing worth restricting. Narrowing that further means a non-root user
  with ZFS delegation, which zsync does not support.
- **A compromised source controls the stream the target receives.** In a
  pull model the target connects into the source, so what `zfs recv` on the
  target is fed comes from the machine you are worried about. What keeps
  that data from being *mounted* there is bashclub-zsync itself, not this
  tool: it creates replica datasets with `canmount=noauto` and sets it again
  before every incremental. An earlier version of this file said replicas
  were not protected at all -- that was true of this tool's code and wrong
  about the deployed system. The stream still reaches a kernel-level parser
  on the target; that part is inherent to ZFS replication.
- **Setting up Miyagi© puts root SSH on the backup host into this tool.**
  The point of that workflow is a backup server the production side cannot
  reach. Registering it here for the setup means whoever holds this tool
  holds the backup host too. Monitoring and waking do not need it -- they
  read from the source and send a magic packet -- so the host can be removed
  again once it is set up. The Proxmox Backup Server itself is never
  contacted by this tool: whether the backup host reaches it is asked of the
  backup host.
- **The Miyagi© script is upstream's, at upstream's head.** It is cloned
  from the repository named in `MIYAGI_REPO_URL` (default: bashclub's
  repository on GitHub) and runs as root on the backup host; it is not pinned to a
  commit. The installed commit is shown, an update lists the incoming commits
  before it is applied and is undone if the new script does not parse -- but
  what the script does is upstream's decision, not this tool's.
- **The Miyagi© config is an executable file.** The script `source`s it as
  root. Every value this tool writes is checked against a closed character
  set and written as a single-quoted literal, and the file must pass
  `bash -n` before it replaces the old one. A line somebody wrote by hand
  stays as it is and runs as it is.
- **The HTTP API is internal.** It follows the UI and is neither documented nor
  stable; treat it as an implementation detail rather than an interface.
- **The account brake can be used to lock you out.** Twenty failed logins
  for the account name within 15 minutes block that account for everyone,
  from every address. That is the price of stopping guessing spread over
  many addresses; it is why the port belongs behind a proxy or VPN. There is
  no second factor -- the tool has one admin account from the environment.
- **Sessions and migration plans live in memory.** gunicorn runs one worker;
  a restart signs everyone out and a migration in preparation needs its
  preflight run again. Nothing else is lost.
- **`style-src` still allows inline styles.** The UI sets style attributes
  throughout; scripts are `'self'` only, which is the part that matters for
  injection.
- **Dependencies are pinned by version, not by hash**, and GitHub Actions by
  release tag, not by commit. pip-audit runs on every build and blocks a
  release tag with a known advisory.
- **The tool's SSH key has no passphrase.** It is used unattended; protect
  the `ssh-keys` volume like the root password it is.
- **Restore mount points are under `/tmp` on the host** (`/tmp/zfs-tool-restore`,
  `/tmp/zfs-tool-zvol-restore`). Every path the tool unmounts or removes
  there is checked against a strict pattern first.

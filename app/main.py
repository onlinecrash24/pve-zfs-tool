import os
import sys
import time
import json
import secrets
import threading
import functools
import hashlib
import hmac
import logging
import traceback
from datetime import timedelta
from app.tasks import TaskLimitError

# App logging to stdout so background threads (backup/report schedulers,
# monitor) are actually observable in `docker compose logs`. Without this the
# root logger defaults to WARNING and every log.info() call is silently
# dropped. Level via LOG_LEVEL env (default INFO).
if not logging.getLogger().handlers:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        stream=sys.stdout,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
from flask import Flask, render_template, request, jsonify, session, redirect, url_for, make_response

from app.ssh_manager import (
    load_hosts, add_host, remove_host, test_connection, get_public_key,
    rotate_ssh_keys,
)
from app.zfs_commands import (
    get_pools, get_pool_status, get_pool_iostat, scrub_pool, get_pool_history,
    check_pool_upgrade, upgrade_pool, start_scrub_monitor,
    get_pool_props, set_pool_prop,
    get_datasets, get_dataset_properties, set_dataset_property,
    create_dataset, destroy_dataset,
    get_snapshots, create_snapshot, destroy_snapshot,
    rollback_snapshot, clone_snapshot, diff_snapshot,
    get_auto_snapshot_status, get_auto_snapshot_property, set_auto_snapshot,
    get_pve_vms, get_pve_cts, get_vm_snapshots,
    snapshot_mount, snapshot_unmount, snapshot_browse,
    snapshot_read_file, snapshot_restore_file, snapshot_restore_dir,
    zvol_snapshot_mount, zvol_partition_mount, zvol_unmount,
    zvol_list_active, zvol_cleanup_all,
    estimate_send_size, estimate_incremental_size,
    get_arc_stats, get_zfs_events, get_smart_status,
    get_snapshot_ages,
)
from app.notifications import (
    load_config as load_notify_config,
    save_config as save_notify_config,
    send_notification, test_telegram, test_gotify, test_matrix, test_email,
    test_webhook, validate_template as validate_webhook_template,
    render_preview as render_webhook_preview, WEBHOOK_PRESETS,
)
from app.ai_reports import (
    load_config_masked as load_ai_config,
    save_config_unmasked as save_ai_config,
    test_connection as test_ai_connection,
    generate_report as generate_ai_report,
    collect_host_data,
    load_reports as load_ai_reports,
    chat as ai_chat,
    start_scheduler as start_ai_scheduler,
    list_ollama_models,
    get_active_schedules,
)
from app.database import init_db
from app.metrics import (
    start_sampler as start_metrics_sampler,
    query_pool_series, list_pools as list_metric_pools,
    summary as metrics_summary, sample_host as metrics_sample_host,
    query_disk_series, latest_disks as metrics_latest_disks,
)
from app.audit import log_action as audit_log, query as audit_query, count as audit_count, distinct_actions as audit_actions
from app import cache as ssh_cache

# Initialise shared SQLite DB (metrics + audit) once at import time
init_db()

log = logging.getLogger(__name__)

app = Flask(__name__, template_folder="templates", static_folder="static")
app.secret_key = os.environ.get("SECRET_KEY", "dev-key-change-me")
app.permanent_session_lifetime = timedelta(hours=8)

def _env_flag(name):
    return os.environ.get(name, "").lower() in ("1", "true", "yes")


# Behind a reverse proxy (NPM, nginx, Caddy, Traefik) the client's address
# arrives in X-Forwarded-For and ProxyFix rewrites remote_addr from it.
#
# Only when told to. Those headers can be set by ANY client, and this used to
# be unconditional -- so on a container reached directly, which is what the
# shipped compose file does, a caller could pick its own address: seven failed
# logins with a rotating X-Forwarded-For never tripped the rate limit, and the
# audit log recorded whatever the caller wrote. Off by default; the proxy
# operator is the one who knows the header is trustworthy.
TRUST_PROXY = _env_flag("TRUST_PROXY")
if TRUST_PROXY:
    from werkzeug.middleware.proxy_fix import ProxyFix
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_prefix=1)

# Secure cookie settings (effective when behind HTTPS reverse proxy)
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
if _env_flag("FORCE_HTTPS"):
    app.config["SESSION_COOKIE_SECURE"] = True

ADMIN_USER = os.environ.get("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "password")

# Placeholder values that ship somewhere in this repository -- the code
# fallbacks, the compose file, and the README's copy-paste block.
#
# Matching on the code default alone was not enough: the compose file said
# SECRET_KEY=change-me-in-production and the README said your-secret-key-here,
# so neither warned, and anyone who ran them unedited got a FIXED, publicly
# known session key in silence. A placeholder must never be quieter than the
# default it stands in for.
PLACEHOLDER_SECRET_KEYS = frozenset({
    "", "dev-key-change-me", "change-me-in-production", "your-secret-key-here",
    "changeme", "change-me", "secret", "supersecret",
})
PLACEHOLDER_PASSWORDS = frozenset({
    "", "password", "your-strong-password", "your-password-here",
    "changeme", "change-me", "admin", "secret",
})


def is_placeholder_secret_key(value):
    """True if nobody actually chose this SECRET_KEY."""
    return (value or "").strip() in PLACEHOLDER_SECRET_KEYS


def is_placeholder_password(value):
    """True if nobody actually chose this ADMIN_PASSWORD.

    Judged on the password alone: a strong password under the name `admin` is
    fine, while a shipped placeholder under any name is not.
    """
    return (value or "").strip() in PLACEHOLDER_PASSWORDS


# Startup security checks
if is_placeholder_secret_key(app.secret_key):
    log.critical("SECRET_KEY is a placeholder or unset! Set a strong SECRET_KEY environment variable.")
    # Auto-generate a random key so sessions are at least unpredictable
    app.secret_key = secrets.token_hex(32)
    log.warning("Auto-generated random SECRET_KEY for this session (will change on restart, logging everyone out).")
MIN_PASSWORD_LENGTH = 12


def admin_password_problem(value):
    """What is wrong with this ADMIN_PASSWORD, or None: empty, a placeholder
    from the compose file or the README (public knowledge), or shorter than
    MIN_PASSWORD_LENGTH."""
    v = (value or "")
    if not v.strip():
        return "is empty"
    if is_placeholder_password(v):
        return "is a placeholder or default value that anyone who has read this repository knows"
    if len(v) < MIN_PASSWORD_LENGTH:
        return f"is shorter than {MIN_PASSWORD_LENGTH} characters"
    return None


def password_policy(value):
    """``("refuse" | "warn" | None, reason)``.

    Only an EMPTY password refuses the start: that is not a weak password,
    it is none, and the login would accept an empty field. Everything else
    -- a placeholder, a short one -- is the operator's call: logged at
    startup and shown as a banner in the UI after login, so it is seen
    where it matters and cannot be mistaken for a healthy setup. This UI
    is root on every node; the choice stays with whoever runs it.
    """
    problem = admin_password_problem(value)
    if problem is None:
        return None, None
    return ("refuse" if problem == "is empty" else "warn"), problem


_pw_action, _pw_problem = password_policy(ADMIN_PASSWORD)
PASSWORD_WARNING = ""
if _pw_action == "refuse":
    log.critical("Refusing to start: ADMIN_PASSWORD %s. Set ADMIN_USER and ADMIN_PASSWORD "
                 "in the environment and start again.", _pw_problem)
    raise SystemExit(78)   # EX_CONFIG
elif _pw_action == "warn":
    PASSWORD_WARNING = f"ADMIN_PASSWORD {_pw_problem}"
    log.warning("%s. This UI is root on every node; choose at least %d characters "
                "that are not in this repository. The UI shows this notice after login.",
                PASSWORD_WARNING, MIN_PASSWORD_LENGTH)
if TRUST_PROXY:
    log.info("Trusting X-Forwarded-* headers (TRUST_PROXY=true) -- make sure only your reverse proxy can reach this port.")
else:
    log.info("Ignoring X-Forwarded-* headers. If this runs behind a reverse proxy, set TRUST_PROXY=true -- "
             "otherwise every user shares one login rate-limit bucket and the audit log records the proxy's address.")

# Rate limiting for login attempts. Two counters: one per client address
# (5 tries, 5 minutes) and one per account name (20 tries, 15 minutes). The
# second catches guessing spread over many addresses, which the first never
# sees. Its price: whoever reaches the port can lock the admin out for 15
# minutes -- stated in SECURITY.md.
_login_attempts = {}       # IP -> {"count": int, "last": float}
_login_user_attempts = {}  # account name -> {"count": int, "last": float}
_login_lock = threading.Lock()   # guards the check-then-increment on both maps
MAX_LOGIN_ATTEMPTS = 5
LOGIN_LOCKOUT_SECONDS = 300  # 5 minutes
MAX_USER_LOGIN_ATTEMPTS = 20
USER_LOGIN_WINDOW_SECONDS = 900  # 15 minutes


def _login_user_key(username):
    return str(username or "").strip().lower()[:64]


def _gate(store, key, now, limit, window):
    info = store.get(key)
    if info and info["count"] >= limit and (now - info["last"]) < window:
        return False, int(window - (now - info["last"]))
    return True, 0


def _record(store, key, now, window):
    # Drop entries whose window has passed. The map used to grow without
    # bound -- every address that ever failed stayed forever -- which, with a
    # spoofable address, is an allocation per request.
    for stale in [k for k, v in store.items() if (now - v["last"]) >= window]:
        del store[stale]
    info = store.get(key, {"count": 0, "last": 0})
    if (now - info["last"]) >= window:
        info = {"count": 0, "last": now}
    info["count"] += 1
    info["last"] = now
    store[key] = info
    return info["count"]


def _login_gate(ip, now, username=None):
    """(allowed, remaining_seconds) for this IP and, if given, this account
    name -- decided under the lock so a concurrent burst can't read a stale
    counter and slip past the lockout."""
    with _login_lock:
        ok, remaining = _gate(_login_attempts, ip, now,
                              MAX_LOGIN_ATTEMPTS, LOGIN_LOCKOUT_SECONDS)
        if not ok:
            return ok, remaining
        if username is not None:
            return _gate(_login_user_attempts, _login_user_key(username), now,
                         MAX_USER_LOGIN_ATTEMPTS, USER_LOGIN_WINDOW_SECONDS)
        return True, 0


def _login_record_failure(ip, now, username=None):
    """Atomically increment the failed-attempt counters. Returns
    ``(per_address_count, per_account_count)``, both taken under the same lock
    as the increment -- each concurrent failure sees its own number, so
    exactly one of them sees the account reach the limit."""
    with _login_lock:
        user_count = 0
        if username is not None:
            user_count = _record(_login_user_attempts, _login_user_key(username), now,
                                 USER_LOGIN_WINDOW_SECONDS)
        return _record(_login_attempts, ip, now, LOGIN_LOCKOUT_SECONDS), user_count


def _login_reset(ip, username=None):
    with _login_lock:
        _login_attempts.pop(ip, None)
        if username is not None:
            _login_user_attempts.pop(_login_user_key(username), None)


# ---------------------------------------------------------------------------
# Server-side sessions
#
# The session cookie is signed, not stored: before, logout cleared the
# browser's copy and a captured cookie kept working until it expired. Every
# login now registers a random id here, the cookie carries it, and a request
# whose id is unknown is not authenticated. Logout drops the id. In memory on
# purpose -- gunicorn runs one worker (see entrypoint.sh) -- so a restart
# signs everyone out, which for an admin tool is a feature.
# ---------------------------------------------------------------------------
_sessions = {}             # sid -> {"user": str, "created": float, "seen": float}
_sessions_lock = threading.Lock()
MAX_SESSIONS = 200


def session_open(user):
    sid = secrets.token_urlsafe(24)
    now = time.time()
    with _sessions_lock:
        _session_prune(now)
        if len(_sessions) >= MAX_SESSIONS:
            oldest = min(_sessions, key=lambda k: _sessions[k]["seen"])
            _sessions.pop(oldest, None)
        _sessions[sid] = {"user": user, "created": now, "seen": now}
    return sid


def _session_prune(now):
    idle = app.permanent_session_lifetime.total_seconds()
    for k in [k for k, v in _sessions.items() if (now - v["seen"]) >= idle]:
        del _sessions[k]


def session_alive(sid):
    if not sid:
        return False
    now = time.time()
    with _sessions_lock:
        rec = _sessions.get(sid)
        if not rec:
            return False
        if (now - rec["seen"]) >= app.permanent_session_lifetime.total_seconds():
            _sessions.pop(sid, None)
            return False
        rec["seen"] = now
        return True


def session_close(sid):
    with _sessions_lock:
        _sessions.pop(sid or "", None)


# ---------------------------------------------------------------------------
# Authentication
# ---------------------------------------------------------------------------

def login_required(f):
    @functools.wraps(f)
    def wrapper(*args, **kwargs):
        if not session.get("authenticated"):
            # API requests get 401, page requests get redirect
            if request.path.startswith("/api/"):
                return jsonify({"error": "Not authenticated"}), 401
            return redirect(url_for("login_page"))
        return f(*args, **kwargs)
    return wrapper


CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:")


@app.after_request
def set_security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-XSS-Protection"] = "1; mode=block"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    # No inline script anywhere (templates pass values as data-* attributes,
    # handlers go through the data-action dispatcher), so script-src needs
    # no 'unsafe-inline'. Styles still do: the UI sets style attributes
    # throughout.
    response.headers["Content-Security-Policy"] = CSP
    if _env_flag("FORCE_HTTPS"):
        # No includeSubDomains: the tool often shares a domain with others.
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


@app.before_request
def check_auth():
    # Allow login page, login API, and static files without auth.
    # /metrics is its own auth path (Bearer token via PROMETHEUS_TOKEN);
    # the Prometheus exporter must NOT be redirected to the HTML login
    # page or the scrape silently breaks with "unsupported Content-Type".
    allowed = ("/login", "/api/login", "/static/", "/metrics")
    if any(request.path.startswith(p) for p in allowed):
        return
    if not session.get("authenticated") or not session_alive(session.get("sid")):
        session.clear()
        if request.path.startswith("/api/"):
            return jsonify({"error": "Not authenticated"}), 401
        return redirect(url_for("login_page"))

    # CSRF protection for state-changing requests
    if request.method in ("POST", "PUT", "DELETE", "PATCH"):
        token = request.headers.get("X-CSRF-Token", "")
        if not token or not hmac.compare_digest(token, session.get("csrf_token", "")):
            return jsonify({"error": "CSRF token invalid"}), 403


@app.route("/login")
def login_page():
    return render_template("login.html")


@app.route("/api/login", methods=["POST"])
def api_login():
    client_ip = request.remote_addr or "unknown"

    # Rate limiting — the lockout decision and the failure increment below are
    # each taken under _login_lock, so concurrent attempts from one IP can't
    # interleave their read-modify-write and undercount past the 5-try limit.
    now = time.time()
    data = request.get_json(silent=True) or {}
    username = str(data.get("username", "") or "")
    password = str(data.get("password", "") or "")
    allowed, remaining = _login_gate(client_ip, now, username)
    if not allowed:
        resp = jsonify({"success": False, "error": f"Too many attempts. Try again in {remaining}s"})
        resp.headers["Retry-After"] = str(max(1, remaining))
        return resp, 429

    # Timing-safe comparison to prevent timing attacks
    user_ok = hmac.compare_digest(username.encode(), ADMIN_USER.encode())
    pass_ok = hmac.compare_digest(password.encode(), ADMIN_PASSWORD.encode())

    if user_ok and pass_ok:
        # Reset attempts on successful login
        _login_reset(client_ip, username)
        # Rotate session ID to prevent session fixation attacks
        session_close(session.get("sid"))
        session.clear()
        session["authenticated"] = True
        session["sid"] = session_open(username)
        session["username"] = username
        session["csrf_token"] = secrets.token_hex(32)
        session.permanent = True
        audit_log("login.success", target=username, success=True,
                  user=username, ip=client_ip)
        return jsonify({"success": True, "csrf_token": session["csrf_token"]})

    # Track failed attempt (atomic increment under the lock)
    attempts, user_attempts = _login_record_failure(client_ip, now, username)
    audit_log("login.failure", target=username or "?", success=False,
              user="?", ip=client_ip,
              details={"attempts": attempts, "account_attempts": user_attempts})
    if user_attempts == MAX_USER_LOGIN_ATTEMPTS:
        audit_log("login.lockout", target=username or "?", success=False,
                  user="?", ip=client_ip,
                  details={"scope": "user", "seconds": USER_LOGIN_WINDOW_SECONDS})
    return jsonify({"success": False, "error": "Invalid credentials"}), 401


@app.route("/api/csrf-token")
def api_csrf_token():
    """Return the CSRF token for the current session (creates one if missing)."""
    if not session.get("csrf_token"):
        session["csrf_token"] = secrets.token_hex(32)
    return jsonify({"csrf_token": session["csrf_token"]})


@app.route("/api/logout", methods=["POST"])
def api_logout():
    user = session.get("username", "")
    session_close(session.get("sid"))
    session.clear()
    audit_log("logout", target=user, user=user or "anonymous")
    return jsonify({"success": True})


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _find_host(address):
    for h in load_hosts():
        if h["address"] == address:
            return h
    return None


def _require_host():
    address = request.args.get("host") or request.json.get("host")
    if not address:
        return None, jsonify({"error": "Missing host parameter"}), 400
    host = _find_host(address)
    if not host:
        return None, jsonify({"error": "Host not found"}), 404
    return host, None, None


# ---------------------------------------------------------------------------
# Pages
# ---------------------------------------------------------------------------

_ASSET_VER = {"v": "", "ts": 0.0}


def asset_version():
    """Cache-busting token derived from the static files themselves.

    The templates used to carry a hardcoded ``?v=0.9.168`` that nobody bumped,
    so after a deploy browsers kept serving the OLD app.js/i18n.js against the
    NEW backend -- new UI elements silently missing and new i18n keys showing up
    as raw key names. Deriving the token from the files' mtime means every
    deploy invalidates the cache on its own. Re-read at most once a minute.
    """
    now = time.time()
    if _ASSET_VER["v"] and (now - _ASSET_VER["ts"]) < 60:
        return _ASSET_VER["v"]
    base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
    latest = 0.0
    for rel in ("css/style.css", "js/i18n.js", "js/app.js"):
        try:
            latest = max(latest, os.path.getmtime(os.path.join(base, rel)))
        except OSError:
            pass
    _ASSET_VER["v"] = format(int(latest), "x") if latest else "dev"
    _ASSET_VER["ts"] = now
    return _ASSET_VER["v"]


def app_version():
    """The release this build came from, or ``dev``.

    Baked into the image by CI as a build arg (the git tag), so it cannot drift
    from the release it claims to be. A source build or a dev-branch image says
    ``dev`` -- which is the truth, not a placeholder to be filled in later.
    """
    return (os.environ.get("APP_VERSION") or "dev").strip() or "dev"


@app.context_processor
def _inject_asset_version():
    return {"asset_v": asset_version(), "app_version": app_version()}


@app.route("/")
def index():
    lang = (os.environ.get("DEFAULT_LANG", "en") or "en").strip().lower()
    if lang not in ("en", "de"):
        lang = "en"
    return render_template("index.html", default_lang=lang)


# ---------------------------------------------------------------------------
# API: SSH Key
# ---------------------------------------------------------------------------

@app.route("/api/ssh-key/rotate", methods=["POST"])
@login_required
def api_rotate_ssh_key():
    """Generate a new SSH key and deploy it to all configured hosts.

    Failures are surfaced per-host. Old key is kept on any host where the
    new key does not verify, so the operator can fix the situation without
    being locked out.
    """
    result = rotate_ssh_keys()
    audit_log(
        "ssh.key.rotate",
        target="all_hosts",
        success=result.get("success", False),
        details={
            "host_count": len(result.get("results", [])),
            "verified_all": result.get("success", False),
            "cleanup_all": result.get("old_pubkey_removed_on_all", False),
            "error": result.get("error"),
        },
    )
    return jsonify(result)


@app.route("/api/public-key")
def api_public_key():
    key = get_public_key()
    return jsonify({"key": key})


# ---------------------------------------------------------------------------
# API: Host management
# ---------------------------------------------------------------------------

@app.route("/api/system/notice")
def api_system_notice():
    """Start-up notices the UI shows as a banner: today the password one."""
    return jsonify({"password_warning": PASSWORD_WARNING,
                    "min_password_length": MIN_PASSWORD_LENGTH})


@app.route("/api/hosts", methods=["GET"])
def api_hosts():
    hosts = load_hosts()
    return jsonify(hosts)


@app.route("/api/hosts", methods=["POST"])
def api_add_host():
    """Register a host -- but only a Proxmox VE one.

    The product is probed before the host is stored. PVE is required, with or
    without PBS installed alongside; the three ways this can go wrong are kept
    apart on purpose, because they call for different reactions:

    ``pbs_only``     a standalone Proxmox Backup Server. Real Proxmox software,
                     but nothing here reads from a backup server, so registering
                     it would buy only root SSH into the one machine that should
                     survive the compromise of the systems it backs up. Refused,
                     and no ``force`` overrides it.
    ``not_proxmox``  the host answered and has no Proxmox product at all -- also
                     a real answer, also not overridable.
    ``unverified``   the host could not be asked at all (SSH key not installed
                     yet, machine powered off -- the tool explicitly supports
                     hosts that are offline most of the time). That is not proof
                     of anything, so the client may repeat the request with
                     ``force: true`` and the host is stored with role
                     ``unknown``, to be identified on the next successful probe.
    """
    from app import host_identity as hid
    from app.ssh_manager import discard_unregistered

    data = request.json or {}
    name = data.get("name", "")
    addr = data.get("address", "")
    port = data.get("port", 22)
    user = data.get("user", "root")
    force = bool(data.get("force"))

    # Probed uncached: a host the user just fixed (installed the key, installed
    # PBS) must not be judged on a 10-minute-old answer.
    identity = hid.detect({"name": name, "address": addr, "port": port, "user": user},
                          cache_ttl=0)
    allowed, code = hid.admission(identity, force=force)
    if not allowed:
        # Probing opened an SSH connection and stored the host key -- undo that
        # for a host we are not registering.
        discard_unregistered(addr)
        audit_log("host.add", target=addr, success=False, host=addr,
                  details={"name": name, "user": user, "rejected": code,
                           "error": identity.get("error")})
        messages = {
            "pbs_only": ("This is a standalone Proxmox Backup Server. "
                         "Add the Proxmox VE nodes instead -- their backup state "
                         "is read through them, so the backup server itself does "
                         "not need to be reachable from here."),
            "not_proxmox": "Host is neither a Proxmox VE nor a Proxmox Backup Server",
        }
        return jsonify({
            "success": False,
            "code": code,
            "message": messages.get(
                code, f"Could not determine the product: {identity.get('error')}"),
            "identity": identity,
        }), 400

    ok, msg = add_host(name, addr, port, user,
                       identity=hid.persisted_fields(identity))
    audit_log("host.add", target=addr, success=ok, host=addr,
              details={"name": name, "user": user, "role": identity.get("role"),
                       "forced": force and not identity.get("reachable")})
    return jsonify({"success": ok, "message": msg, "identity": identity})


@app.route("/api/hosts/identify", methods=["POST"])
@login_required
def api_identify_host():
    """(Re-)detect PVE/PBS on a registered host and persist the result."""
    from app import host_identity as hid
    from app.ssh_manager import update_host_identity

    data = request.get_json(silent=True) or {}
    addr = (data.get("address") or "").strip()
    host = _find_host(addr)
    if not host:
        return jsonify({"success": False, "error": "Host not found"}), 404
    identity = hid.detect(host, cache_ttl=0 if data.get("refresh") else 600)
    if identity.get("reachable"):
        update_host_identity(addr, hid.persisted_fields(identity))
    return jsonify({"success": True, "identity": identity})


@app.route("/api/hosts", methods=["DELETE"])
def api_remove_host():
    data = request.json
    addr = data.get("address", "")
    ok, msg = remove_host(addr)
    cleared = 0
    if ok:
        # Drop the host's monitor state (offline flag, pool health, stale-snap
        # counts, replication-lag rows) so no ghost entries linger on the
        # dashboard or re-alert after the host is gone.
        try:
            from app.monitor import clear_host_state
            cleared = clear_host_state(addr)
        except Exception as e:
            log.warning("host.remove: monitor-state cleanup failed for %s: %s", addr, e)
        try:
            from app.backup_cycle import forget_source
            forget_source(addr)
        except Exception as e:
            log.warning("host.remove: backup-cycle cleanup failed for %s: %s", addr, e)
    audit_log("host.remove", target=addr, host=addr, success=ok,
              details={"monitor_state_cleared": cleared})
    ssh_cache.invalidate_host(addr)
    return jsonify({"success": ok, "message": msg})


@app.route("/api/hosts/standby", methods=["POST"])
@login_required
def api_host_standby():
    """Toggle a host's standby flag (expected offline — no offline alerts)."""
    from app.ssh_manager import set_host_standby
    data = request.json or {}
    addr = data.get("address", "")
    standby = bool(data.get("standby"))
    ok, msg = set_host_standby(addr, standby)
    audit_log("host.standby", target=addr, host=addr, success=ok,
              details={"standby": standby})
    return jsonify({"success": ok, "message": msg})


@app.route("/api/hosts/mute", methods=["POST"])
@login_required
def api_host_mute():
    """Mute or unmute every notification about a host, optionally with an
    expiry in hours. Monitoring, backups and replication checks continue."""
    from app.ssh_manager import set_host_mute
    data = request.json or {}
    addr = data.get("address", "")
    enable = bool(data.get("enable", True))
    hours = data.get("hours")
    try:
        hours = float(hours) if hours not in (None, "", 0, "0") else None
    except (TypeError, ValueError):
        return jsonify({"success": False, "message": "hours must be a number"}), 400
    if hours is not None and not (0 < hours <= 24 * 365):
        return jsonify({"success": False, "message": "hours out of range"}), 400
    ok, msg = set_host_mute(addr, enable, hours)
    audit_log("host.mute", target=addr, host=addr, success=ok,
              details={"enable": enable, "hours": hours})
    return jsonify({"success": ok, "message": msg})


@app.route("/api/hosts/test", methods=["POST"])
def api_test_host():
    data = request.json
    host = _find_host(data.get("address", ""))
    if not host:
        return jsonify({"success": False, "message": "Host not found"}), 404
    ok = test_connection(host)
    return jsonify({"success": ok, "message": "Connection OK" if ok else "Connection failed"})


@app.route("/api/hosts/wol", methods=["POST"])
@login_required
def api_host_wol():
    """Send Wake-on-LAN magic packets to an offline host (local + relays)."""
    from app.wol import wake
    data = request.get_json(silent=True) or {}
    address = (data.get("address") or "").strip()
    if not _find_host(address):
        return jsonify({"success": False, "error": "Host not found"}), 404
    result = wake(address)
    audit_log("host.wol", target=address, host=address,
              success=result.get("success", False),
              details={"mac": result.get("mac"), "sent_local": result.get("sent_local"),
                       "relays_ok": sum(1 for rl in result.get("relays", []) if rl.get("ok")),
                       "error": result.get("error", "")})
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Pools
# ---------------------------------------------------------------------------

@app.route("/api/pools")
def api_pools():
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_pools(host))


@app.route("/api/pools/status")
def api_pool_status():
    """Raw `zpool status` plus the structure read out of it.

    The raw text stays -- people read it -- but it is also parsed into vdev
    tiers so the view can answer a question the text alone never surfaces: is
    this pool built so that one device failure destroys all of it? An
    unmirrored special vdev holds the metadata for every disk in the pool and
    reports ONLINE right up until it takes them with it.
    """
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "")
    result = get_pool_status(host, pool)
    if result.get("success"):
        try:
            from app.pool_topology import parse_topology, summarize
            result["topology"] = summarize(parse_topology(result.get("stdout", "")), pool)
        except Exception as e:
            # The raw output is the point of this endpoint; a parser problem
            # must not cost the user the text they came for.
            log.warning("pool topology parse failed for %s/%s: %s",
                        host.get("address"), pool, e)
    return jsonify(result)


@app.route("/api/pools/iostat")
def api_pool_iostat():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "")
    return jsonify(get_pool_iostat(host, pool))


@app.route("/api/pools/props")
def api_pool_props():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "")
    return jsonify(get_pool_props(host, pool))


@app.route("/api/pools/set-prop", methods=["POST"])
@login_required
def api_pool_set_prop():
    data = request.json or {}
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    pool_name = data.get("pool", "")
    prop = data.get("property", "")
    value = data.get("value", "")
    result = set_pool_prop(host, pool_name, prop, value)
    audit_log("pool.set_prop", target=pool_name, host=host["address"],
              success=result.get("success", False),
              details={"property": prop, "value": value})
    return jsonify(result)


@app.route("/api/pools/scrub", methods=["POST"])
def api_pool_scrub():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    pool_name = data.get("pool", "")
    result = scrub_pool(host, pool_name)
    audit_log("pool.scrub", target=pool_name, host=host["address"],
              success=result.get("success", False))
    if result.get("success"):
        send_notification("scrub_started", "Scrub Started",
                          f"Pool: {pool_name}\nHost: {host['name']} ({host['address']})", host=host["address"])
        # Start background monitor to detect scrub completion
        start_scrub_monitor(host, pool_name)
    return jsonify(result)


@app.route("/api/pools/trim", methods=["POST"])
@login_required
def api_pool_trim():
    """Start a TRIM pass -- the once-through companion to the autotrim toggle."""
    from app.zfs_commands import trim_pool, start_trim_monitor
    data = request.json or {}
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    pool_name = data.get("pool", "")
    result = trim_pool(host, pool_name)
    audit_log("pool.trim", target=pool_name, host=host["address"],
              success=result.get("success", False))
    if result.get("success"):
        send_notification("trim_started", "Trim Started",
                          f"Pool: {pool_name}\nHost: {host['name']} ({host['address']})", host=host["address"])
        start_trim_monitor(host, pool_name)
    return jsonify(result)


@app.route("/api/pools/history")
def api_pool_history():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "")
    return jsonify(get_pool_history(host, pool))


@app.route("/api/pools/check-upgrade")
def api_pool_check_upgrade():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "")
    return jsonify(check_pool_upgrade(host, pool))


@app.route("/api/pools/upgrade", methods=["POST"])
def api_pool_upgrade():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    pool = data.get("pool", "")
    result = upgrade_pool(host, pool)
    audit_log("pool.upgrade", target=pool, host=host["address"],
              success=result.get("success", False))
    if result.get("success"):
        send_notification("pool_error", "Pool Upgraded",
                          f"Pool: {pool}\nHost: {host['name']} ({host['address']})", host=host["address"])
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Datasets
# ---------------------------------------------------------------------------

@app.route("/api/datasets")
def api_datasets():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool")
    return jsonify(get_datasets(host, pool))


@app.route("/api/datasets/properties")
def api_dataset_props():
    host, err, code = _require_host()
    if err:
        return err, code
    ds = request.args.get("dataset", "")
    return jsonify(get_dataset_properties(host, ds))


@app.route("/api/datasets/property", methods=["POST"])
def api_set_dataset_prop():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = set_dataset_property(host, data["dataset"], data["property"], data["value"])
    audit_log("dataset.set_property", target=data["dataset"], host=host["address"],
              success=result.get("success", False),
              details={"property": data["property"], "value": data["value"]})
    return jsonify(result)


@app.route("/api/datasets/create", methods=["POST"])
def api_create_dataset():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    opts = data.get("options")
    result = create_dataset(host, data["name"], opts)
    audit_log("dataset.create", target=data["name"], host=host["address"],
              success=result.get("success", False), details={"options": opts} if opts else None)
    return jsonify(result)


@app.route("/api/datasets/destroy", methods=["POST"])
def api_destroy_dataset():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    recursive = data.get("recursive", False)
    result = destroy_dataset(host, data["name"], recursive)
    audit_log("dataset.destroy", target=data["name"], host=host["address"],
              success=result.get("success", False),
              details={"recursive": recursive})
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Snapshots
# ---------------------------------------------------------------------------

@app.route("/api/snapshots")
def api_snapshots():
    host, err, code = _require_host()
    if err:
        return err, code
    ds = request.args.get("dataset")
    return jsonify(get_snapshots(host, ds))


@app.route("/api/snapshots/space")
def api_snapshot_space():
    """How much space snapshots really occupy (usedbysnapshots), per dataset and
    per pool. Adding up the per-snapshot "used" column would undercount: that
    value is what destroying that one snapshot would free, so blocks shared
    between snapshots appear in none of them."""
    from app.zfs_commands import get_snapshot_space
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_snapshot_space(host, request.args.get("dataset")))


@app.route("/api/snapshots/create", methods=["POST"])
def api_create_snapshot():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    snap_name = data.get("name", f"manual-{int(time.time())}")
    recursive = data.get("recursive", False)
    result = create_snapshot(host, data["dataset"], snap_name, recursive)
    audit_log("snapshot.create", target=f"{data['dataset']}@{snap_name}",
              host=host["address"], success=result.get("success", False),
              details={"recursive": recursive})
    if result.get("success"):
        send_notification("snapshot_created", "Snapshot Created",
                          f"Dataset: {data['dataset']}@{snap_name}\nHost: {host['name']} ({host['address']})", host=host["address"])
    return jsonify(result)


@app.route("/api/snapshots/destroy", methods=["POST"])
def api_destroy_snapshot():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    recursive = data.get("recursive", False)
    result = destroy_snapshot(host, data["snapshot"], recursive)
    audit_log("snapshot.destroy", target=data["snapshot"], host=host["address"],
              success=result.get("success", False),
              details={"recursive": recursive})
    if result.get("success"):
        send_notification("snapshot_deleted", "Snapshot Deleted",
                          f"Snapshot: {data['snapshot']}\nHost: {host['name']} ({host['address']})", host=host["address"])
    return jsonify(result)


@app.route("/api/snapshots/rollback", methods=["POST"])
def api_rollback_snapshot():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = rollback_snapshot(
        host, data["snapshot"],
        force=data.get("force", False),
        destroy_recent=data.get("destroy_recent", False),
        stop_guest=data.get("stop_guest", False),
        vmid=data.get("vmid"),
        vm_type=data.get("vm_type"),
    )
    audit_log("snapshot.rollback", target=data["snapshot"], host=host["address"],
              success=result.get("success", False),
              details={k: data.get(k) for k in
                       ("force", "destroy_recent", "stop_guest", "vmid", "vm_type")
                       if data.get(k) is not None})
    if result.get("success"):
        send_notification("rollback", "Rollback Performed",
                          f"Snapshot: {data['snapshot']}\nHost: {host['name']} ({host['address']})",
                          priority=8, host=host["address"])
    return jsonify(result)


@app.route("/api/snapshots/clone", methods=["POST"])
def api_clone_snapshot():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = clone_snapshot(host, data["snapshot"], data["clone_name"])
    audit_log("snapshot.clone", target=data["snapshot"], host=host["address"],
              success=result.get("success", False),
              details={"clone_name": data["clone_name"]})
    return jsonify(result)


@app.route("/api/snapshots/clone-targets")
def api_clone_targets():
    host, err, code = _require_host()
    if err:
        return err, code
    from app.zfs_commands import get_clone_targets
    return jsonify(get_clone_targets(host))


@app.route("/api/snapshots/diff")
def api_diff_snapshot():
    host, err, code = _require_host()
    if err:
        return err, code
    snap1 = request.args.get("snapshot1", "")
    snap2 = request.args.get("snapshot2")
    return jsonify(diff_snapshot(host, snap1, snap2))


@app.route("/api/snapshots/send-size")
def api_send_size():
    host, err, code = _require_host()
    if err:
        return err, code
    snap = request.args.get("snapshot", "")
    return jsonify(estimate_send_size(host, snap))


# ---------------------------------------------------------------------------
# API: Auto-snapshot
# ---------------------------------------------------------------------------

@app.route("/api/auto-snapshot/status")
def api_auto_snap_status():
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_auto_snapshot_status(host))


@app.route("/api/auto-snapshot/property")
def api_auto_snap_prop():
    host, err, code = _require_host()
    if err:
        return err, code
    ds = request.args.get("dataset", "")
    prop = get_auto_snapshot_property(host, ds)
    return jsonify({"dataset": ds, "value": prop["value"], "source": prop["source"]})


@app.route("/api/auto-snapshot/map")
def api_auto_snap_map():
    from app.zfs_commands import get_autosnap_map
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_autosnap_map(host))


@app.route("/api/auto-snapshot/set", methods=["POST"])
def api_set_auto_snap():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    label = data.get("label")
    dataset = data["dataset"]
    # New: value in {"true","false","inherit"}. Legacy: enabled bool.
    value = data.get("value")
    if value == "inherit":
        from app.zfs_commands import inherit_auto_snapshot
        result = inherit_auto_snapshot(host, dataset, label=label)
        enabled = "inherit"
    else:
        if value in ("true", "false"):
            enabled = value == "true"
        else:
            enabled = data.get("enabled", True)
        result = set_auto_snapshot(host, dataset, enabled=enabled, label=label)
    audit_log("auto_snapshot.set", target=dataset, host=host["address"],
              success=result.get("success", False),
              details={"value": value or enabled, "label": label})
    return jsonify(result)


@app.route("/api/auto-snapshot/retention", methods=["GET"])
@login_required
def api_auto_snap_retention_get():
    """Read the per-level zfs-auto-snapshot retention policy (keep + enabled)."""
    from app.autosnap import get_retention
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_retention(host))


@app.route("/api/auto-snapshot/retention", methods=["POST"])
@login_required
def api_auto_snap_retention_set():
    """Apply per-level keep / enabled changes to the cron files (with backup)."""
    from app.autosnap import set_retention
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    changes = data.get("changes")
    if not isinstance(changes, list) or not changes:
        return jsonify({"error": "changes must be a non-empty array"}), 400
    result = set_retention(host, changes)
    audit_log("auto_snapshot.retention", target="retention_policy", host=host["address"],
              success=result.get("success", False),
              details={"changes": [{"label": c.get("label"), "keep": c.get("keep"),
                                    "enabled": c.get("enabled")} for c in changes]})
    return jsonify(result)


@app.route("/api/auto-snapshot/install", methods=["POST"])
@login_required
def api_auto_snap_install():
    """Install the zfs-auto-snapshot package on the host (idempotent)."""
    from app.autosnap import install
    host, err, code = _require_host()
    if err:
        return err, code
    result = install(host)
    audit_log("auto_snapshot.install", target="zfs-auto-snapshot", host=host["address"],
              success=result.get("success", False))
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Host config backups
# ---------------------------------------------------------------------------

@app.route("/api/host-backup/create", methods=["POST"])
@login_required
def api_host_backup_create():
    from app.hostbackup import create_backup
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    include_priv = bool(data.get("include_priv"))
    result = create_backup(host, include_priv=include_priv)
    audit_log("host_backup.create", target=host["address"], host=host["address"],
              success=result.get("success", False),
              details={"filename": result.get("filename"),
                       "bytes": result.get("bytes"), "include_priv": include_priv})
    return jsonify(result)


@app.route("/api/host-backup/list")
@login_required
def api_host_backup_list():
    from app.hostbackup import list_backups
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(list_backups(host))


@app.route("/api/host-backup/list-all")
@login_required
def api_host_backup_list_all():
    """Consolidated list of stored backups across every registered host."""
    from app.hostbackup import list_all_backups
    from app.ssh_manager import load_hosts
    return jsonify(list_all_backups(load_hosts()))


@app.route("/api/host-backup/delete", methods=["POST"])
@login_required
def api_host_backup_delete():
    from app.hostbackup import delete_backup
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    filename = (data.get("filename") or "").strip()
    result = delete_backup(host, filename)
    audit_log("host_backup.delete", target=filename, host=host["address"],
              success=result.get("success", False))
    return jsonify(result)


@app.route("/api/host-backup/download")
@login_required
def api_host_backup_download():
    from flask import send_file
    from app.hostbackup import backup_path
    host, err, code = _require_host()
    if err:
        return err, code
    filename = (request.args.get("file") or "").strip()
    path = backup_path(host, filename)
    if not path:
        return jsonify({"error": "backup not found"}), 404
    audit_log("host_backup.download", target=filename, host=host["address"], success=True)
    return send_file(path, as_attachment=True, download_name=filename,
                     mimetype="application/gzip")


@app.route("/api/host-backup/schedule", methods=["GET"])
@login_required
def api_host_backup_schedule_get():
    from app.hostbackup import get_schedule
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_schedule(host["address"]))


@app.route("/api/host-backup/schedule", methods=["POST"])
@login_required
def api_host_backup_schedule_set():
    from app.hostbackup import set_schedule, start_scheduler
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    saved = set_schedule(host["address"], data)
    start_scheduler()  # idempotent — ensure the loop is running
    audit_log("host_backup.schedule", target=host["address"], host=host["address"],
              success=True, details=saved)
    return jsonify({"success": True, "schedule": saved})


# ---------------------------------------------------------------------------
# API: Proxmox VMs/CTs
# ---------------------------------------------------------------------------

@app.route("/api/pve/guests")
def api_pve_guests():
    host, err, code = _require_host()
    if err:
        return err, code
    vms = get_pve_vms(host)
    cts = get_pve_cts(host)
    return jsonify({"vms": vms, "cts": cts})


@app.route("/api/pve/guest-replication")
@login_required
def api_pve_guest_replication():
    """Per-VMID replication state (green/yellow/red) for the VMs & CTs page.

    green  = every disk of the guest is tagged for replication and not lagging
    yellow = only some disks tagged, or the source's replication is behind
    red    = no disk tagged (not replicated)
    """
    from app.replication import (list_tagged_datasets, guest_replication_states,
                                 replication_targets, without_replicas)
    from app.replication_monitor import source_health_map
    host, err, code = _require_host()
    if err:
        return err, code
    # Replicas this host holds for other sources are named after THEIR guests;
    # left in, a foreign VM 111 under tankhdd/repl counts as a disk of the
    # local 111 and the local guest reads "partial". Only this host's own
    # datasets are guests of this host.
    datasets = without_replicas(list_tagged_datasets(host).get("datasets", []),
                                replication_targets(host))
    src_status = source_health_map().get(host.get("address"))
    states = guest_replication_states(datasets, src_status)
    return jsonify({"states": states, "source_status": src_status})


@app.route("/api/pve/guest-backups")
@login_required
def api_pve_guest_backups():
    """Per-VMID backup state (green/yellow/red/unknown) for the VMs & CTs page.

    Read through this PVE node, which already holds the PBS credentials, so no
    connection to the backup server is made from here.

    green   a recent backup exists, verified where the storage verifies, and a
            backup job covers the guest
    yellow  too old, verification still pending, or no job covers it
    red     no backup at all, older than the critical threshold, or the newest
            one failed verification
    unknown the storages could not be listed -- NOT the same as "no backup"
    """
    from app.backups import host_backup_states
    from app.zfs_commands import get_pve_vms, get_pve_cts
    host, err, code = _require_host()
    if err:
        return err, code
    vmids = [str(g.get("vmid")) for g in
             (list(get_pve_vms(host) or []) + list(get_pve_cts(host) or []))
             if g.get("vmid")]
    return jsonify(host_backup_states(host, vmids=vmids))


# ---------------------------------------------------------------------------
# API: Miyagi(c) by sysops -- setup and operation on the backup host
# ---------------------------------------------------------------------------

def _miyagi_hosts():
    """(backup host, source host or None, error response) from the request.
    ``host`` is the backup host; ``source`` an optional registered source."""
    data = request.get_json(silent=True) or {}
    b_addr = (request.args.get("host") or data.get("host") or "").strip()
    s_addr = (request.args.get("source") or data.get("source") or "").strip()
    backup = _find_host(b_addr) if b_addr else None
    if not backup:
        return None, None, (jsonify({"success": False, "error": "Backup host not found"}), 404)
    source = None
    if s_addr:
        source = _find_host(s_addr)
        if not source:
            return None, None, (jsonify({"success": False, "error": "Source host not found"}), 404)
        if source["address"] == backup["address"]:
            return None, None, (jsonify({"success": False,
                                         "error": "Backup host and source are the same machine"}), 400)
    return backup, source, None


@app.route("/api/miyagi/pairs")
@login_required
def api_miyagi_pairs():
    """Every Miyagi pair of the estate, with the cycle state of its source."""
    from app import backup_cycle, miyagi
    pairs = miyagi.list_pairs(load_hosts())
    states = backup_cycle.load_config()["state"]
    for p in pairs:
        st = states.get(p.get("source") or "") or {}
        p["cycle_status"] = st.get("status") or ""
        p["last_check"] = st.get("last_check") or 0
        p["source_registered"] = bool(_find_host(p.get("source") or ""))
    return jsonify({"pairs": pairs})


@app.route("/api/miyagi/status")
@login_required
def api_miyagi_status():
    """Setup state of a backup host and, with ``source``, of that pair."""
    from app import miyagi
    from app.replication import probe_ssh_trust
    backup, source, err = _miyagi_hosts()
    if err:
        return err
    out = miyagi.status(backup)
    out["backup"] = {"address": backup["address"], "name": backup.get("name") or "",
                     "standby": bool(backup.get("standby")), "wol_mac": backup.get("wol_mac") or ""}
    if source and out["reachable"]:
        out["config"] = miyagi.read_config(backup, source["address"])
        out["trust"] = probe_ssh_trust(backup, source)
        out["source"] = miyagi.source_facts(source)
    elif source:
        out["source"] = miyagi.source_facts(source)
    return jsonify(out)


@app.route("/api/miyagi/install", methods=["POST"])
@login_required
def api_miyagi_install():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    res = miyagi.install(backup)
    audit_log("miyagi.install", target=backup["address"], host=backup["address"],
              success=res["success"], details={"commit": res.get("commit"),
                                              "repo": miyagi.repo_url(), "error": res.get("error")})
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/update", methods=["GET"])
@login_required
def api_miyagi_update_check():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    return jsonify(miyagi.check_update(backup))


@app.route("/api/miyagi/update", methods=["POST"])
@login_required
def api_miyagi_update():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    res = miyagi.apply_update(backup)
    audit_log("miyagi.update", target=backup["address"], host=backup["address"],
              success=res["success"], details={"commit": res.get("commit"),
                                              "rolled_back": res.get("rolled_back", False)})
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/hook", methods=["POST"])
@login_required
def api_miyagi_hook():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    try:
        res = miyagi.set_hook(backup, str(data.get("stage") or ""), str(data.get("name") or ""),
                              bool(data.get("enable")))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    audit_log("miyagi.hook", target=backup["address"], host=backup["address"],
              success=res["success"], details={"stage": data.get("stage"), "name": data.get("name"),
                                              "enable": bool(data.get("enable"))})
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/pubkey", methods=["POST"])
@login_required
def api_miyagi_pubkey():
    """The backup host's public key (created if missing), to be entered on the
    PBS by hand -- this tool does not connect to the backup server."""
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    return jsonify(miyagi.ensure_pubkey(backup))


@app.route("/api/miyagi/pbs-probe", methods=["POST"])
@login_required
def api_miyagi_pbs_probe():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(miyagi.probe_pbs(backup, str(data.get("pbs_host") or ""),
                                        data.get("port") or 22, str(data.get("user") or "root")))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400


@app.route("/api/miyagi/config", methods=["POST"])
@login_required
def api_miyagi_config():
    from app import miyagi
    backup, source, err = _miyagi_hosts()
    if err:
        return err
    if not source:
        return jsonify({"success": False, "error": "source required"}), 400
    data = request.get_json(silent=True) or {}
    try:
        res = miyagi.write_config(backup, source["address"], data.get("values") or {})
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    audit_log("miyagi.config", target=f"{backup['address']}<-{source['address']}",
              host=backup["address"], success=res["success"],
              details={"config_path": res.get("config_path"), "error": res.get("error")})
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/wol-arm", methods=["POST"])
@login_required
def api_miyagi_wol_arm():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    res = miyagi.arm_wol(backup)
    audit_log("miyagi.wol_arm", target=backup["address"], host=backup["address"],
              success=res["success"], details={"mac": res.get("mac")})
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/schedule", methods=["POST"])
@login_required
def api_miyagi_schedule():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    order = data.get("order")
    if not isinstance(order, list) or not all(isinstance(p, str) for p in order):
        return jsonify({"success": False, "error": "order must be a list of config paths"}), 400
    try:
        res = miyagi.set_schedule(backup, order, bool(data.get("shutdown")),
                                  on_boot=bool(data.get("on_boot", True)),
                                  safety_time=str(data.get("safety_time") or ""))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    audit_log("miyagi.schedule", target=backup["address"], host=backup["address"],
              success=res["success"],
              details={"order": res.get("order"), "cron": res.get("cron"),
                       "shutdown": res.get("shutdown"), "error": res.get("error")})
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/schedule", methods=["DELETE"])
@login_required
def api_miyagi_schedule_remove():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    res = miyagi.remove_schedule(backup)
    audit_log("miyagi.schedule.remove", target=backup["address"], host=backup["address"],
              success=res["success"])
    return jsonify(res), (200 if res["success"] else 400)


@app.route("/api/miyagi/run", methods=["POST"])
@login_required
def api_miyagi_run():
    """Start a run now: one source, or all sources through the wrapper. Poll
    /api/replication/task?id=... for the result."""
    from app import miyagi
    backup, source, err = _miyagi_hosts()
    if err:
        return err
    try:
        task_id, joined = miyagi.run_async(backup, source["address"] if source else None)
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    if not joined:
        audit_log("miyagi.run", target=backup["address"], host=backup["address"],
                  details={"task_id": task_id, "source": source["address"] if source else "all"})
    resp = {"success": True, "task_id": task_id}
    if joined:
        resp["already_running"] = True
    return jsonify(resp)


@app.route("/api/miyagi/log")
@login_required
def api_miyagi_log():
    from app import miyagi
    backup, _source, err = _miyagi_hosts()
    if err:
        return err
    try:
        lines = int(request.args.get("lines", 200))
    except (TypeError, ValueError):
        lines = 200
    which = "cron" if request.args.get("which") == "cron" else "run"
    return jsonify(miyagi.tail_log(backup, lines, which))


# ---------------------------------------------------------------------------
# API: backup cycle (the run of a pull setup, read from the source)
# ---------------------------------------------------------------------------

@app.route("/api/backup-cycle", methods=["GET"])
def api_backup_cycle():
    """The last run as the source knows it, its verdict and the wake schedule."""
    from app import backup_cycle
    host, err, code = _require_host()
    if err:
        return err, code
    fresh = request.args.get("refresh") == "1"
    return jsonify(backup_cycle.overview(host, cache_ttl=0 if fresh else 300))


@app.route("/api/backup-cycle/config", methods=["POST"])
def api_backup_cycle_config():
    """Monitoring and the wake schedule for one source."""
    from app import backup_cycle
    host, err, code = _require_host()
    if err:
        return err, code
    try:
        clean = backup_cycle.set_source_config(host["address"], request.json or {})
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    audit_log("backup_cycle.config", target=host["address"], host=host["address"],
              details={"monitor": clean["monitor"], "max_age_hours": clean["max_age_hours"],
                       "wake": clean["wake"]["enabled"], "time": clean["wake"]["time"],
                       "backup_host": clean["backup_host"]})
    backup_cycle.start_scheduler()                # idempotent
    return jsonify({"success": True, "config": clean})


@app.route("/api/backup-cycle/wake", methods=["POST"])
def api_backup_cycle_wake():
    """Wake the backup host of a source now, with the configured MAC."""
    from app import backup_cycle
    host, err, code = _require_host()
    if err:
        return err, code
    scfg = backup_cycle.get_source_config(host["address"])
    res = backup_cycle.send_wake(host["address"], scfg, load_hosts())
    audit_log("backup_cycle.wake", target=host["address"], host=host["address"],
              success=bool(res.get("success")),
              details={"mac": res.get("mac"), "sent_local": res.get("sent_local"),
                       "error": res.get("error", "")})
    return jsonify(res), (200 if res.get("success") else 400)


@app.route("/api/backup-cycle/spool-dir", methods=["POST"])
def api_backup_cycle_spool_dir():
    """Create the directory the run leaves its result files in."""
    from app import backup_cycle
    host, err, code = _require_host()
    if err:
        return err, code
    res = backup_cycle.ensure_spool_dir(host)
    audit_log("backup_cycle.spool_dir", target=host["address"], host=host["address"],
              success=bool(res.get("success")), details={"state": res.get("state")})
    return jsonify(res), (200 if res.get("success") else 400)


@app.route("/api/pve/guest-exceptions", methods=["GET"])
@login_required
def api_guest_exceptions_get():
    """Guests declared as deliberately unprotected, with their reasons."""
    from app.guest_intent import collect_exceptions
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(collect_exceptions(host))


@app.route("/api/pve/guest-exceptions", methods=["POST"])
@login_required
def api_guest_exceptions_set():
    """Declare (or withdraw) a guest's exception.

    ``kinds`` is the complete desired state -- a kind left out has its tag
    removed, so unchecking a box actually withdraws that exception. The tag is
    written into the guest's PVE config, the reason is kept here.
    """
    from app.guest_intent import set_exception
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    vmid = str(data.get("vmid") or "").strip()
    kinds = data.get("kinds") or []
    res = set_exception(host, vmid, kinds,
                        reason=data.get("reason", ""),
                        by=session.get("user") or "")
    audit_log("guest.exception.set", target=f"{host['address']}/{vmid}",
              host=host["address"], success=res.get("success", False),
              details={"kinds": kinds, "reason": (data.get("reason") or "")[:200],
                       "error": res.get("error", "")})
    return jsonify(res), (200 if res.get("success") else 400)


@app.route("/api/pve/guest-action", methods=["POST"])
@login_required
def api_pve_guest_action():
    from app.zfs_commands import guest_action
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    vmid = str(data.get("vmid") or "")
    vm_type = str(data.get("type") or "")
    action = str(data.get("action") or "")
    result = guest_action(host, vmid, vm_type, action)
    audit_log("guest." + (action or "?"), target=f"{vm_type}/{vmid}",
              host=host["address"], success=result.get("success", False),
              details={"error": result.get("error", "")})
    return jsonify(result)


@app.route("/api/pve/guest-snapshots")
def api_pve_guest_snapshots():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "rpool")
    vmid = request.args.get("vmid", "")
    vm_type = request.args.get("type", "qemu")
    return jsonify(get_vm_snapshots(host, pool, vmid, vm_type))


# ---------------------------------------------------------------------------
# API: Recovery guest from a snapshot
# ---------------------------------------------------------------------------

@app.route("/api/recovery/preview")
def api_recovery_preview():
    """What a recovery guest of this VM/CT would consist of: disks, usable
    snapshot labels, recovery root and storage, a free VMID. Read-only."""
    from app.recovery_guest import preview
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(preview(host, request.args.get("vmid", ""),
                           request.args.get("type", "qemu")))


@app.route("/api/recovery/list")
def api_recovery_list():
    """Guests on the host that are recovery guests (carry the marker)."""
    from app.recovery_guest import list_recovery_guests
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify({"guests": list_recovery_guests(host)})


@app.route("/api/recovery/create", methods=["POST"])
def api_recovery_create():
    """Clone every disk of the guest at one snapshot label into <pool>/clone,
    register the storage, write a config without NIC and with onboot 0.
    Runs as a task; the guest is not started."""
    from app.recovery_guest import create_async
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    vmid = str(data.get("vmid") or "").strip()
    snapshot = str(data.get("snapshot") or "").strip()
    if not vmid or not snapshot:
        return jsonify({"success": False, "error": "vmid and snapshot required"}), 400
    try:
        task_id = create_async(host, vmid, str(data.get("type") or "qemu"), snapshot,
                               str(data.get("new_vmid") or ""))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    audit_log("recovery.create", target=vmid, host=host["address"], success=True,
              details={"task_id": task_id, "snapshot": snapshot,
                       "new_vmid": str(data.get("new_vmid") or "")})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/recovery/destroy", methods=["POST"])
def api_recovery_destroy():
    """Destroy a recovery guest and its clones. Refuses any guest without
    the marker or with a disk outside the recovery root."""
    from app.recovery_guest import destroy_async
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    vmid = str(data.get("vmid") or "").strip()
    if not vmid:
        return jsonify({"success": False, "error": "vmid required"}), 400
    try:
        task_id = destroy_async(host, vmid, str(data.get("type") or "qemu"))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    audit_log("recovery.destroy", target=vmid, host=host["address"], success=True,
              details={"task_id": task_id})
    return jsonify({"success": True, "task_id": task_id})


# ---------------------------------------------------------------------------
# API: File-Level Restore (LXC)
# ---------------------------------------------------------------------------

@app.route("/api/restore/mount", methods=["POST"])
def api_restore_mount():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = snapshot_mount(host, data.get("snapshot", ""))
    audit_log("restore.mount", target=str(data.get("snapshot", "")), host=host["address"],
              success=bool(result.get("success")),
              details={"clone_ds": result.get("clone_ds", ""), "error": result.get("stderr", "")})
    return jsonify(result)


@app.route("/api/restore/unmount", methods=["POST"])
def api_restore_unmount():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = snapshot_unmount(host, data.get("clone_ds", ""))
    audit_log("restore.unmount", target=str(data.get("clone_ds", "")), host=host["address"],
              success=bool(result.get("success")), details={"error": result.get("stderr", "")})
    return jsonify(result)


@app.route("/api/restore/clones")
def api_restore_clones():
    host, err, code = _require_host()
    if err:
        return err, code
    from app.zfs_commands import list_restore_clones
    return jsonify(list_restore_clones(host))


@app.route("/api/restore/cleanup", methods=["POST"])
def api_restore_cleanup():
    host, err, code = _require_host()
    if err:
        return err, code
    from app.zfs_commands import cleanup_restore_clones
    result = cleanup_restore_clones(host)
    audit_log("restore.cleanup", target=host["address"], host=host["address"],
              success=bool(result.get("success", True)),
              details={"destroyed": result.get("destroyed", result.get("cleaned", ""))})
    return jsonify(result)


@app.route("/api/restore/browse")
def api_restore_browse():
    host, err, code = _require_host()
    if err:
        return err, code
    mount_path = request.args.get("mount_path", "")
    subpath = request.args.get("path", "")
    return jsonify(snapshot_browse(host, mount_path, subpath))


@app.route("/api/restore/preview")
def api_restore_preview():
    host, err, code = _require_host()
    if err:
        return err, code
    mount_path = request.args.get("mount_path", "")
    file_path = request.args.get("file", "")
    return jsonify(snapshot_read_file(host, mount_path, file_path))


@app.route("/api/restore/file", methods=["POST"])
def api_restore_file():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = snapshot_restore_file(
        host,
        data.get("mount_path", ""),
        data.get("file_path", ""),
        data.get("dest_path", ""),
    )
    audit_log("restore.file", target=data.get("file_path", ""), host=host["address"],
              success=result.get("success", False),
              details={"dest": data.get("dest_path", "")})
    if result.get("success"):
        send_notification("rollback", "File Restored",
                          f"File: {data.get('file_path')}\nTo: {data.get('dest_path')}\nHost: {host['name']}",
                          priority=5, host=host["address"])
    return jsonify(result)


@app.route("/api/restore/directory", methods=["POST"])
def api_restore_dir():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = snapshot_restore_dir(
        host,
        data.get("mount_path", ""),
        data.get("dir_path", ""),
        data.get("dest_path", ""),
    )
    audit_log("restore.dir", target=data.get("dir_path", ""), host=host["address"],
              success=result.get("success", False),
              details={"dest": data.get("dest_path", "")})
    if result.get("success"):
        send_notification("rollback", "Directory Restored",
                          f"Dir: {data.get('dir_path')}\nTo: {data.get('dest_path')}\nHost: {host['name']}",
                          priority=5, host=host["address"])
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Zvol File-Level Restore (VM volumes)
# ---------------------------------------------------------------------------

@app.route("/api/restore/zvol/mount", methods=["POST"])
@login_required
def api_zvol_mount():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = zvol_snapshot_mount(host, data.get("snapshot", ""))
    audit_log("zvol.mount", target=data.get("snapshot", ""), host=host["address"],
              success=result.get("success", False))
    return jsonify(result)


@app.route("/api/restore/zvol/partition", methods=["POST"])
@login_required
def api_zvol_partition_mount():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = zvol_partition_mount(host, data.get("device", ""), data.get("fstype", ""))
    audit_log("zvol.partition_mount", target=str(data.get("device", "")), host=host["address"],
              success=bool(result.get("success")), details={"error": result.get("error", "")})
    return jsonify(result)


@app.route("/api/restore/zvol/unmount", methods=["POST"])
@login_required
def api_zvol_unmount():
    data = request.json
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = zvol_unmount(host, data.get("mount_path", ""), data.get("zvol_dev", ""))
    audit_log("zvol.unmount", target=data.get("mount_path", ""), host=host["address"],
              success=result.get("success", False))
    return jsonify(result)


@app.route("/api/restore/zvol/active")
@login_required
def api_zvol_active():
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(zvol_list_active(host))


@app.route("/api/restore/zvol/cleanup", methods=["POST"])
@login_required
def api_zvol_cleanup():
    host, err, code = _require_host()
    if err:
        return err, code
    result = zvol_cleanup_all(host)
    audit_log("zvol.cleanup_all", target=host["address"], host=host["address"],
              success=result.get("success", False),
              details={"total_cleaned": result.get("total_cleaned", 0)})
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Health / Monitoring
# ---------------------------------------------------------------------------

@app.route("/api/health/arc")
def api_arc_stats():
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_arc_stats(host))


@app.route("/api/tuning/arc", methods=["GET"])
@login_required
def api_arc_config_get():
    """Current ARC limit (runtime + persistent), live size and total RAM."""
    from app.tuning import get_arc_config
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_arc_config(host))


@app.route("/api/tuning/arc", methods=["POST"])
@login_required
def api_arc_config_set():
    """Set the ARC limit (modprobe.d + initramfs + runtime). arc_max=0 resets."""
    from app.tuning import set_arc_limit
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    result = set_arc_limit(host, data.get("arc_max"), data.get("arc_min"))
    audit_log("tuning.arc", target=host["address"], host=host["address"],
              success=result.get("success", False),
              details={"arc_max": result.get("arc_max"), "arc_min": result.get("arc_min")})
    return jsonify(result)


@app.route("/api/health/events")
def api_zfs_events():
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(get_zfs_events(host))


@app.route("/api/health/smart")
def api_smart():
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool", "") or None
    return jsonify(get_smart_status(host, pool))


@app.route("/api/health/snapshot-check")
@login_required
def api_snapshot_check():
    host, err, code = _require_host()
    if err:
        return err, code
    from app.snapshot_analysis import analyze_snapshots
    from app.zfs_commands import get_autosnap_disabled_datasets, get_dataset_creations
    snap_age_data = get_snapshot_ages(host)   # respects the per-host tag selection
    auto_snap = get_auto_snapshot_status(host)
    retention_cfg = auto_snap.get("retention_policy", {})
    analysis = analyze_snapshots(snap_age_data, retention_cfg,
                                 autosnap_disabled=get_autosnap_disabled_datasets(host),
                                 dataset_creation=get_dataset_creations(host))
    analysis["retention_policy"] = retention_cfg
    return jsonify(analysis)


@app.route("/api/snapshot-tags", methods=["GET"])
@login_required
def api_snapshot_tags_get():
    """Discovered snapshot tags on the host + the saved per-host selection."""
    from app.zfs_commands import discover_snapshot_tags
    from app.snaptags import load_tag_selection, visible_tags
    host, err, code = _require_host()
    if err:
        return err, code
    counts = discover_snapshot_tags(host)
    selection = load_tag_selection(host["address"])
    return jsonify({
        "tags": visible_tags(counts, selection),
        "custom_selection": selection is not None,
        "disabled": selection == [],
    })


@app.route("/api/snapshot-tags", methods=["POST"])
@login_required
def api_snapshot_tags_set():
    """Persist which tags the Snapshot Check should treat as auto-labels."""
    from app.snaptags import save_tag_selection, is_valid_tag
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    if data.get("reset"):
        save_tag_selection(host["address"], [], reset=True)
        audit_log("snapcheck.tags.save", target=host["address"], host=host["address"],
                  success=True, details={"tags": "defaults"})
        return jsonify({"success": True, "tags": None})
    tags = data.get("tags")
    if not isinstance(tags, list):
        return jsonify({"success": False, "error": "tags must be a list"}), 400
    bad = [t for t in tags if not is_valid_tag(str(t))]
    if bad:
        return jsonify({"success": False, "error": f"invalid tag(s): {', '.join(map(str, bad[:5]))}"}), 400
    saved = save_tag_selection(host["address"], [str(t) for t in tags])
    audit_log("snapcheck.tags.save", target=host["address"], host=host["address"],
              success=True, details={"tags": saved if saved else "off"})
    return jsonify({"success": True, "tags": saved})


# ---------------------------------------------------------------------------
# API: Notifications
# ---------------------------------------------------------------------------

from app.notifications import (mask_secret as _mask_secret,
                               resolve_masked as _resolve_masked,
                               is_masked as _is_masked)


def _masked_secret_error(what):
    """The effective secret is still a masked placeholder ("ab...yz").

    That means the *stored* value is itself a mask -- the UI can't show the
    difference (masking a mask returns the same string), and sending it to the
    provider just yields a confusing 401. Say what's actually wrong instead.
    """
    return jsonify({
        "success": False,
        "detail": (f"The stored {what} is only a masked placeholder, not a real "
                   f"secret. Enter the full {what} again and save, then test."),
    })


@app.route("/api/notifications/config", methods=["GET"])
def api_notify_config():
    cfg = load_notify_config()
    # Mask sensitive fields for the frontend
    if cfg.get("email", {}).get("smtp_password"):
        cfg["email"]["smtp_password"] = _mask_secret(cfg["email"]["smtp_password"])
    if cfg.get("telegram", {}).get("bot_token"):
        cfg["telegram"]["bot_token"] = _mask_secret(cfg["telegram"]["bot_token"])
    if cfg.get("gotify", {}).get("token"):
        cfg["gotify"]["token"] = _mask_secret(cfg["gotify"]["token"])
    if cfg.get("matrix", {}).get("access_token"):
        cfg["matrix"]["access_token"] = _mask_secret(cfg["matrix"]["access_token"])
    # The starting templates live server-side so the UI and the sender agree.
    cfg["webhook_presets"] = dict(WEBHOOK_PRESETS)
    return jsonify(cfg)


@app.route("/api/notifications/config", methods=["POST"])
def api_save_notify_config():
    data = request.json or {}
    # Preserve masked secrets (when UI sends back "xx...yy", keep existing value)
    existing = load_notify_config()
    for section, field in (
        ("email", "smtp_password"),
        ("telegram", "bot_token"),
        ("gotify", "token"),
        ("matrix", "access_token"),
    ):
        new_val = (data.get(section) or {}).get(field, "")
        resolved = _resolve_masked(new_val, existing.get(section, {}).get(field, ""))
        if resolved != new_val:
            data.setdefault(section, {})[field] = resolved
    # A broken webhook template is refused here, with the reason, rather than
    # stored and discovered when the first alert fires. Nothing is written.
    if "webhook" in data:
        try:
            validate_webhook_template((data.get("webhook") or {}).get("template", ""))
        except ValueError as e:
            return jsonify({"success": False, "error": f"webhook template: {e}"}), 400
    data.pop("webhook_presets", None)      # read-only, never stored
    save_notify_config(data)
    audit_log("config.notifications.save", target="notifications", success=True,
              details={"channels": [k for k in ("email", "telegram", "gotify", "matrix", "webhook")
                                    if (data.get(k) or {}).get("enabled")]})
    return jsonify({"success": True, "message": "Configuration saved"})


@app.route("/api/notifications/test/telegram", methods=["POST"])
def api_test_telegram():
    data = request.json or {}
    # Allow masked token: resolve to stored value
    token = _resolve_masked(data.get("bot_token", ""),
                            load_notify_config().get("telegram", {}).get("bot_token", ""))
    if _is_masked(token):
        return _masked_secret_error("bot token")
    result = test_telegram(token, data.get("chat_id", ""))
    return jsonify(result)


@app.route("/api/notifications/test/gotify", methods=["POST"])
def api_test_gotify():
    data = request.json or {}
    # Allow masked token: resolve to stored value
    token = _resolve_masked(data.get("token", ""),
                            load_notify_config().get("gotify", {}).get("token", ""))
    if _is_masked(token):
        return _masked_secret_error("app token")
    result = test_gotify(data.get("url", ""), token)
    return jsonify(result)


@app.route("/api/notifications/test/matrix", methods=["POST"])
def api_test_matrix():
    data = request.json or {}
    # Allow masked token: resolve to stored value
    token = _resolve_masked(data.get("access_token", ""),
                            load_notify_config().get("matrix", {}).get("access_token", ""))
    if _is_masked(token):
        return _masked_secret_error("access token")
    result = test_matrix(
        data.get("homeserver", ""),
        token,
        data.get("room_id", ""),
    )
    return jsonify(result)


@app.route("/api/notifications/test/email", methods=["POST"])
def api_test_email():
    data = request.json or {}
    # Allow masked password: resolve to stored value
    data["smtp_password"] = _resolve_masked(
        data.get("smtp_password", ""),
        load_notify_config().get("email", {}).get("smtp_password", ""))
    if _is_masked(data["smtp_password"]):
        return _masked_secret_error("SMTP password")
    result = test_email(data)
    return jsonify(result)


@app.route("/api/notifications/test/webhook", methods=["POST"])
def api_test_webhook():
    # Nothing to unmask: the webhook has no secret of its own -- the URL is
    # the credential, and it is sent as typed.
    return jsonify(test_webhook(request.json or {}))


@app.route("/api/notifications/webhook/preview", methods=["POST"])
def api_webhook_preview():
    """Render the template against the sample event. Sends nothing."""
    data = request.json or {}
    try:
        return jsonify({"success": True,
                        "body": render_webhook_preview(data.get("template", ""))})
    except ValueError as e:
        return jsonify({"success": False, "detail": str(e)}), 400


@app.route("/api/notifications/send", methods=["POST"])
def api_send_notification():
    data = request.json
    result = send_notification(
        data.get("event_type", ""),
        data.get("title", "Test"),
        data.get("message", "Test notification"),
        data.get("priority", 5))
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: AI Reports
# ---------------------------------------------------------------------------

@app.route("/api/ai/config", methods=["GET"])
def api_ai_config():
    return jsonify(load_ai_config())


@app.route("/api/ai/config", methods=["POST"])
def api_save_ai_config_route():
    data = request.json
    save_ai_config(data)
    audit_log("config.ai.save", target="ai_reports", success=True,
              details={"provider": (data or {}).get("provider"),
                       "model": (data or {}).get("model")})
    start_ai_scheduler()
    return jsonify({"success": True, "message": "Configuration saved"})


@app.route("/api/ai/report-logo")
def api_ai_report_logo_get():
    """Serve whichever logo is currently active (custom upload or the tool's
    own), for the settings-page preview -- always the same image the next PDF
    header would actually use."""
    from app.ai_pdf import get_logo_bytes
    data = get_logo_bytes()
    if data is None:
        return jsonify({"error": "No logo set"}), 404
    from flask import send_file
    from io import BytesIO
    return send_file(BytesIO(data), mimetype="image/png")


@app.route("/api/ai/report-logo/status")
def api_ai_report_logo_status():
    from app.ai_pdf import has_custom_logo
    return jsonify({"has_custom_logo": has_custom_logo()})


@app.route("/api/ai/report-logo", methods=["POST"])
@login_required
def api_ai_report_logo_upload():
    from app.ai_pdf import save_custom_logo, MAX_LOGO_UPLOAD_BYTES
    # Cheap pre-check on the declared size before reading the body at all --
    # save_custom_logo() re-checks the actual byte count regardless.
    if request.content_length and request.content_length > MAX_LOGO_UPLOAD_BYTES:
        return jsonify({"success": False, "message": "File too large"}), 413
    f = request.files.get("logo")
    if not f or not f.filename:
        return jsonify({"success": False, "message": "No file uploaded"}), 400
    data = f.read()
    ok, msg = save_custom_logo(data)
    audit_log("ai.report_logo.upload", success=ok,
              details={"message": msg, "size": len(data), "filename": f.filename})
    return jsonify({"success": ok, "message": msg}), (200 if ok else 400)


@app.route("/api/ai/report-logo", methods=["DELETE"])
@login_required
def api_ai_report_logo_delete():
    from app.ai_pdf import remove_custom_logo
    ok, msg = remove_custom_logo()
    audit_log("ai.report_logo.remove", success=ok, details={"message": msg})
    return jsonify({"success": ok, "message": msg})


@app.route("/api/ai/test", methods=["POST"])
def api_ai_test():
    result = test_ai_connection()
    return jsonify(result)


@app.route("/api/ai/ollama-models", methods=["POST"])
def api_ai_ollama_models():
    data = request.json or {}
    result = list_ollama_models(data.get("base_url"))
    return jsonify(result)


@app.route("/api/ai/report", methods=["POST"])
def api_ai_generate_report():
    """Kick off a report and return a task id immediately.

    The actual LLM call can take 30 s+ on slower providers, which would
    otherwise freeze the UI and queue every other API request behind it
    on a single-worker Flask deployment. The client polls
    /api/ai/task?id=... for completion.
    """
    from app.ai_reports import generate_report_async
    data = request.json or {}
    host_address = data.get("host")
    lang = data.get("lang")
    task_id = generate_report_async(host_address=host_address, lang_override=lang)
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/ai/replication-report", methods=["POST"])
@login_required
def api_ai_replication_report():
    """Kick off the backup-situation report (source + copies per guest).

    Always spans every host -- the relationship between them is the subject.
    Returns a task id; the client polls /api/ai/task like the status report."""
    from app.ai_reports import generate_replication_report_async
    data = request.json or {}
    source_host = (data.get("host") or "").strip() or None
    task_id = generate_replication_report_async(lang_override=data.get("lang"),
                                                source_host=source_host)
    audit_log("ai.replication_report", target=source_host or "all hosts",
              success=True, details={"task_id": task_id})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/ai/task")
def api_ai_task():
    """Return the current state of an AI-report task started via /api/ai/report."""
    from app.tasks import get_task
    tid = (request.args.get("id") or "").strip()
    if not tid:
        return jsonify({"error": "id required"}), 400
    rec = get_task(tid)
    if not rec:
        return jsonify({"error": "task not found"}), 404
    return jsonify({
        "id": rec["id"],
        "name": rec.get("name"),
        "status": rec.get("status"),
        "progress": rec.get("progress"),
        "started_at": rec.get("started_at"),
        "finished_at": rec.get("finished_at"),
        "result": rec.get("result"),
        "error": rec.get("error"),
    })


@app.route("/api/ai/reports", methods=["GET"])
def api_ai_reports():
    return jsonify(load_ai_reports())


@app.route("/api/ai/schedules", methods=["GET"])
@login_required
def api_ai_schedules():
    """Return active AI report schedules with next-run times (for Health page)."""
    return jsonify({"schedules": get_active_schedules()})


@app.route("/api/ai/raw-data")
@login_required
def api_ai_raw_data():
    """Export the raw data that would be sent to the AI as JSON."""
    host_address = request.args.get("host", "")
    data = collect_host_data(host_address if host_address else None)
    if not data:
        return jsonify({"error": "No data collected"}), 404
    json_str = json.dumps(data, indent=2, ensure_ascii=False, default=str)
    response = make_response(json_str)
    response.headers["Content-Type"] = "application/json; charset=utf-8"
    response.headers["Content-Disposition"] = f"attachment; filename=zfs-raw-data-{data.get('collected_at', 'export').replace(' ', '_').replace(':', '-')}.json"
    return response


@app.route("/api/ai/report/pdf/<report_id>")
def api_ai_report_pdf(report_id):
    """Generate a PDF from a stored AI report."""
    reports = load_ai_reports()
    report = None
    for r in reports:
        if r.get("id") == report_id:
            report = r
            break
    if not report:
        return jsonify({"error": "Report not found"}), 404

    try:
        from app.ai_pdf import generate_pdf
        pdf_bytes = generate_pdf(report)
    except Exception as e:
        log.error("PDF generation failed: %s\n%s", e, traceback.format_exc())
        return jsonify({"error": f"PDF generation failed: {str(e)}"}), 500

    from flask import send_file
    from io import BytesIO
    filename = f"ZFS_Report_{report['timestamp'].replace(' ', '_').replace(':', '-')}.pdf"
    buf = BytesIO(bytes(pdf_bytes))
    buf.seek(0)
    return send_file(
        buf,
        mimetype="application/pdf",
        as_attachment=True,
        download_name=filename,
    )


@app.route("/api/ai/chat", methods=["POST"])
def api_ai_chat():
    data = request.json
    question = data.get("question", "")
    host_address = data.get("host")
    lang = data.get("lang")
    if not question.strip():
        return jsonify({"error": "Question required"}), 400
    result = ai_chat(question, host_address, lang)
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Historical Metrics
# ---------------------------------------------------------------------------

@app.route("/api/metrics/pools")
@login_required
def api_metrics_pools():
    """List pools that have historical samples for a host."""
    host_addr = request.args.get("host", "")
    if not host_addr:
        return jsonify({"pools": []})
    return jsonify({"pools": list_metric_pools(host_addr)})


@app.route("/api/metrics/series")
@login_required
def api_metrics_series():
    """Return pool metric time-series. Query params: host, pool (optional), hours."""
    host_addr = request.args.get("host", "")
    pool = request.args.get("pool") or None
    try:
        hours = int(request.args.get("hours", "24"))
    except ValueError:
        hours = 24
    hours = max(1, min(hours, 24 * 365))  # clamp to 1h..1y
    if not host_addr:
        return jsonify({"error": "host required"}), 400
    rows = query_pool_series(host_addr, pool=pool, hours=hours)
    return jsonify({"host": host_addr, "pool": pool, "hours": hours, "data": rows})


@app.route("/api/metrics/summary")
@login_required
def api_metrics_summary():
    host_addr = request.args.get("host") or None
    return jsonify(metrics_summary(host_addr))


@app.route("/api/metrics/sample-now", methods=["POST"])
@login_required
def api_metrics_sample_now():
    """Trigger an immediate sample for a host (useful after adding a new host)."""
    data = request.json or {}
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    try:
        n = metrics_sample_host(host)
        return jsonify({"success": True, "pools_sampled": n})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/metrics/disks")
@login_required
def api_metrics_disks():
    """Latest SMART sample per disk on a host (from stored metrics, no SSH)."""
    host_addr = request.args.get("host", "")
    if not host_addr:
        return jsonify({"disks": []})
    return jsonify({"disks": metrics_latest_disks(host_addr)})


@app.route("/api/metrics/disks/forget", methods=["POST"])
@login_required
def api_metrics_forget_disk():
    """Drop the stored history of one physical disk -- the tile a pulled
    drive leaves behind under Metrics. Bounded by the tile's last sighting so
    a replacement that reuses the device name keeps its rows."""
    from app.metrics import forget_disk
    data = request.json or {}
    host_addr = (data.get("host") or "").strip()
    device = (data.get("device") or "").strip()
    try:
        before = int(data.get("before") or 0)
    except (TypeError, ValueError):
        before = 0
    if not host_addr or not device or before <= 0:
        return jsonify({"success": False, "error": "host, device and before are required"}), 400
    serial = (data.get("serial") or "").strip()
    deleted = forget_disk(host_addr, device, serial, before)
    audit_log("metrics.disk.forget", target=f"{device} ({serial or '-'})", host=host_addr,
              success=True, details={"rows": deleted, "before": before})
    return jsonify({"success": True, "deleted": deleted})


@app.route("/api/metrics/disk-series")
@login_required
def api_metrics_disk_series():
    """Per-disk SMART time-series. Query params: host, device (optional), hours."""
    host_addr = request.args.get("host", "")
    device = request.args.get("device") or None
    try:
        hours = int(request.args.get("hours", "24"))
    except ValueError:
        hours = 24
    hours = max(1, min(hours, 24 * 365))
    if not host_addr:
        return jsonify({"error": "host required"}), 400
    rows = query_disk_series(host_addr, device=device, hours=hours)
    return jsonify({"host": host_addr, "device": device, "hours": hours, "data": rows})


@app.route("/api/smart/status")
@login_required
def api_smart_status():
    """Live check whether smartmontools is installed on the host."""
    from app.smart import smartctl_installed
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify({"installed": smartctl_installed(host)})


@app.route("/api/smart/install", methods=["POST"])
@login_required
def api_smart_install():
    """Install smartmontools (smartctl) on the host (idempotent)."""
    from app.smart import install
    host, err, code = _require_host()
    if err:
        return err, code
    result = install(host)
    audit_log("smart.install", target="smartmontools", host=host["address"],
              success=result.get("success", False))
    return jsonify(result)


# ---------------------------------------------------------------------------
# API: Audit Log
# ---------------------------------------------------------------------------

@app.route("/api/audit")
@login_required
def api_audit():
    """Query the audit log. Filters: action, host, user, since, until, only_failures, limit, offset."""
    def _int(name, default):
        try:
            v = request.args.get(name)
            return int(v) if v not in (None, "") else default
        except ValueError:
            return default
    entries = audit_query(
        limit=_int("limit", 200),
        offset=_int("offset", 0),
        action=request.args.get("action") or None,
        host=request.args.get("host") or None,
        user=request.args.get("user") or None,
        since=_int("since", None),
        until=_int("until", None),
        only_failures=request.args.get("only_failures") in ("1", "true", "yes"),
    )
    total = audit_count(
        action=request.args.get("action") or None,
        host=request.args.get("host") or None,
        user=request.args.get("user") or None,
        since=_int("since", None),
        only_failures=request.args.get("only_failures") in ("1", "true", "yes"),
    )
    return jsonify({"entries": entries, "total": total,
                    "actions": audit_actions()})


# ---------------------------------------------------------------------------
# API: Cache (admin/ops visibility)
# ---------------------------------------------------------------------------

@app.route("/api/cache/stats")
@login_required
def api_cache_stats():
    return jsonify(ssh_cache.stats())


# ---------------------------------------------------------------------------
# API: Dashboard + Forecast
# ---------------------------------------------------------------------------

@app.route("/api/dashboard")
@login_required
def api_dashboard():
    from app.analytics import dashboard
    return jsonify(dashboard())


@app.route("/api/forecast")
@login_required
def api_forecast():
    from app.analytics import forecast_days_until_full
    host, err, code = _require_host()
    if err:
        return err, code
    pool = request.args.get("pool")
    if not pool:
        return jsonify({"error": "pool parameter required"}), 400
    days = forecast_days_until_full(host["address"], pool)
    return jsonify({"host": host["address"], "pool": pool,
                    "days_until_full": days})


# ---------------------------------------------------------------------------
# Replication (bashclub-zsync)
# ---------------------------------------------------------------------------

@app.route("/api/replication/status")
@login_required
def api_replication_status():
    from app.replication import get_status
    host, err, code = _require_host()
    if err:
        return err, code
    source = request.args.get("source") or None
    return jsonify(get_status(host, source=source))


@app.route("/api/replication/install", methods=["POST"])
@login_required
def api_replication_install():
    from app.replication import install
    host, err, code = _require_host()
    if err:
        return err, code
    result = install(host)
    audit_log("replication.install", target=host["address"], host=host["address"],
              success=result["success"],
              details={"stderr_tail": (result.get("stderr") or "")[-500:]})
    return jsonify(result)


@app.route("/api/replication/config", methods=["GET"])
@login_required
def api_replication_config_get():
    from app.replication import read_config
    host, err, code = _require_host()
    if err:
        return err, code
    source = request.args.get("source") or None
    cfg = read_config(host, source=source)
    return jsonify({
        "exists": cfg["exists"],
        "values": cfg["values"],
        "raw": cfg.get("raw", ""),
        "config_path": cfg.get("config_path"),
    })


@app.route("/api/replication/config", methods=["POST"])
@login_required
def api_replication_config_set():
    from app.replication import write_config
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    values = data.get("values") or {}
    if not isinstance(values, dict):
        return jsonify({"error": "values must be an object"}), 400
    # Coerce everything to string
    values = {str(k): ("" if v is None else str(v)) for k, v in values.items()}
    source = (data.get("source") or request.args.get("source") or values.get("source") or None)
    result = write_config(host, values, source=source)
    audit_log("replication.config.save", target=host["address"], host=host["address"],
              success=result["success"],
              details={"keys": sorted(values.keys()), "config_path": result.get("config_path")})
    return jsonify(result)


@app.route("/api/replication/run", methods=["POST"])
@login_required
def api_replication_run():
    """Trigger bashclub-zsync. Returns a task id; the client polls
    /api/replication/task?id=... for progress. The first sync of a large pool
    can run for hours, which would otherwise time out the HTTP request."""
    from app.replication import run_now_async
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    source = (data.get("source") or request.args.get("source") or None)
    task_id = run_now_async(host, source=source)
    audit_log("replication.run", target=host["address"], host=host["address"],
              success=True,
              details={"task_id": task_id, "source": source})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/replication/task")
@login_required
def api_replication_task():
    from app.replication import get_task
    tid = (request.args.get("id") or "").strip()
    if not tid:
        return jsonify({"error": "id required"}), 400
    rec = get_task(tid)
    if not rec:
        return jsonify({"error": "task not found"}), 404
    # Strip the full log for the regular polling response; only return last few
    # entries so the wire size stays small.
    log_tail = (rec.get("log") or [])[-20:]
    return jsonify({
        "id": rec["id"],
        "name": rec.get("name"),
        "status": rec.get("status"),
        "progress": rec.get("progress"),
        "started_at": rec.get("started_at"),
        "finished_at": rec.get("finished_at"),
        "result": rec.get("result"),
        "error": rec.get("error"),
        "log_tail": log_tail,
    })


@app.route("/api/replication/bootstrap-ssh", methods=["POST"])
@login_required
def api_replication_bootstrap_ssh():
    from app.replication import bootstrap_ssh
    data = request.get_json(silent=True) or {}
    t_addr = (data.get("target") or "").strip()
    s_addr = (data.get("source") or "").strip()
    if not t_addr or not s_addr:
        return jsonify({"error": "target and source are required"}), 400
    # Same-host replication is allowed -- it's a legitimate setup for
    # cross-pool backups within one box (e.g. rpool/data → tank/repl on
    # the same machine). bootstrap_ssh is still useful in that case to
    # ensure root@localhost has its own pubkey in authorized_keys.
    target = _find_host(t_addr)
    source = _find_host(s_addr)
    if not target:
        return jsonify({"error": "Target host not found"}), 404
    if not source:
        return jsonify({"error": "Source host not found"}), 404
    result = bootstrap_ssh(target, source)
    audit_log("replication.bootstrap_ssh",
              target=f"{t_addr}<-{s_addr}", host=t_addr,
              success=result.get("success", False),
              details={"probe_ok": result.get("probe_ok"),
                       "key_generated": result.get("key_generated"),
                       "error": result.get("error")})
    return jsonify(result)


@app.route("/api/replication/ssh-probe", methods=["POST"])
@login_required
def api_replication_ssh_probe():
    """Read-only pre-flight: does passwordless SSH target->source already work?"""
    from app.replication import probe_ssh_trust
    data = request.get_json(silent=True) or {}
    target = _find_host((data.get("target") or "").strip())
    source = _find_host((data.get("source") or "").strip())
    if not target or not source:
        return jsonify({"error": "target and source hosts are required"}), 404
    return jsonify(probe_ssh_trust(target, source))


@app.route("/api/replication/create-target", methods=["POST"])
@login_required
def api_replication_create_target():
    from app.replication import create_target_dataset
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    dataset = (data.get("dataset") or "").strip()
    if not dataset:
        return jsonify({"error": "dataset is required"}), 400
    result = create_target_dataset(host, dataset)
    audit_log("replication.create_target", target=dataset, host=host["address"],
              success=result.get("success", False),
              details={"existed": result.get("existed"),
                       "created": result.get("created")})
    return jsonify(result)


@app.route("/api/replication/tagged-datasets")
@login_required
def api_replication_tagged_datasets():
    from app.replication import list_tagged_datasets
    host, err, code = _require_host()
    if err:
        return err, code
    tag = request.args.get("tag") or "bashclub:zsync"
    return jsonify(list_tagged_datasets(host, tag))


@app.route("/api/replication/set-tags", methods=["POST"])
@login_required
def api_replication_set_tags():
    from app.replication import set_dataset_tags
    data = request.get_json(silent=True) or {}
    host_addr = (data.get("host") or "").strip()
    if not host_addr:
        return jsonify({"error": "host required"}), 400
    host = _find_host(host_addr)
    if not host:
        return jsonify({"error": "host not found"}), 404
    tag = (data.get("tag") or "bashclub:zsync").strip()
    value = (data.get("value") or "all").strip()
    enable = data.get("enable") or []
    disable = data.get("disable") or []
    if not isinstance(enable, list) or not isinstance(disable, list):
        return jsonify({"error": "enable and disable must be arrays"}), 400
    result = set_dataset_tags(host, tag, enable, disable, value)
    audit_log("replication.set_tags", target=host_addr, host=host_addr,
              success=result.get("success", False),
              details={"tag": tag, "enable": enable, "disable": disable})
    return jsonify(result)


@app.route("/api/replication/log")
@login_required
def api_replication_log():
    from app.replication import tail_log
    host, err, code = _require_host()
    if err:
        return err, code
    try:
        lines = int(request.args.get("lines", 200))
    except (TypeError, ValueError):
        lines = 200
    return jsonify(tail_log(host, lines))


@app.route("/api/replication/config", methods=["DELETE"])
@login_required
def api_replication_config_delete():
    from app.replication import delete_config
    host, err, code = _require_host()
    if err:
        return err, code
    source = request.args.get("source") or None
    if not source:
        # Without a source the path falls back to /etc/bashclub/zsync.conf --
        # a file and a cron line the tool does not own.
        return jsonify({"success": False, "error": "source required"}), 400
    purge = (request.args.get("purge") or "").lower() in ("1", "true", "yes")
    purge_children = (request.args.get("purge_children") or "").lower() in ("1", "true", "yes")

    # Resolve source host (root@<addr>) so the purge tasks can fetch the
    # source's pool list as a safety whitelist. If the source isn't
    # registered or is unreachable, the purge tasks will refuse to operate
    # rather than guess.
    source_host_dict = None
    if source and (purge or purge_children):
        addr_only = source.split("@", 1)[1] if "@" in source else source
        source_host_dict = _find_host(addr_only)

    result = delete_config(host, source=source, purge_snapshots=purge,
                           purge_children=purge_children,
                           source_host=source_host_dict)
    audit_log("replication.config.delete", target=host["address"], host=host["address"],
              success=result.get("success", False),
              details={"source": source, "purge_snapshots": purge,
                       "purge_children": purge_children,
                       "config_path": result.get("config_path"),
                       "target_dataset": result.get("target_dataset"),
                       "snapshots_purged": result.get("snapshots_purged"),
                       "error": result.get("error")})
    return jsonify(result)


@app.route("/api/replication/cron", methods=["GET"])
@login_required
def api_replication_cron_get():
    from app.replication import get_cron
    host, err, code = _require_host()
    if err:
        return err, code
    source = request.args.get("source") or None
    return jsonify(get_cron(host, source=source))


@app.route("/api/replication/cron", methods=["POST"])
@login_required
def api_replication_cron_set():
    from app.replication import set_cron
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    schedule = (data.get("schedule") or "").strip()
    source = (data.get("source") or request.args.get("source") or None)
    from app.replication import LOG_PATH as _zsync_log_path
    log_path = (data.get("log_path") or _zsync_log_path).strip()
    if not schedule:
        return jsonify({"error": "schedule required"}), 400
    result = set_cron(host, schedule, source=source, log_path=log_path)
    audit_log("replication.cron.set", target=host["address"], host=host["address"],
              success=result.get("success", False),
              details={"schedule": schedule, "config_path": result.get("config_path")})
    return jsonify(result)


@app.route("/api/replication/cron", methods=["DELETE"])
@login_required
def api_replication_cron_delete():
    from app.replication import remove_cron
    host, err, code = _require_host()
    if err:
        return err, code
    source = request.args.get("source") or None
    result = remove_cron(host, source=source)
    audit_log("replication.cron.remove", target=host["address"], host=host["address"],
              success=result.get("success", False))
    return jsonify(result)


@app.route("/api/replication/target-candidates")
@login_required
def api_replication_target_candidates():
    """List filesystems on the target host whose com.sun:auto-snapshot=false.

    Used by the replication wizard's target dataset dropdown so the user can
    only pick datasets safe for replicas (no auto-snapshot pollution that
    would conflict with zsync's stream baselines)."""
    from app.replication import list_auto_snap_disabled
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(list_auto_snap_disabled(host))


@app.route("/api/replication/health")
@login_required
def api_replication_health():
    """Aggregated health view across every replication pair on every host.

    On-demand (no cache) so the UI dashboard sees the latest state. The
    sampler thread runs the same checks every 15 min in the background and
    fires notifications on transitions; this endpoint is the same code path
    minus the throttling.
    """
    from app.replication_monitor import health_snapshot
    return jsonify(health_snapshot())


@app.route("/api/dr/replicas")
@login_required
def api_dr_replicas():
    """List every known replica pair across all registered hosts.
    Powers the first card in the Disaster Recovery view."""
    from app.dr import list_replica_pairs
    return jsonify(list_replica_pairs())


@app.route("/api/dr/datasets")
@login_required
def api_dr_datasets():
    """List replicated child datasets under a replica root on a target host."""
    from app.dr import list_replica_datasets
    host, err, code = _require_host()
    if err:
        return err, code
    root = (request.args.get("root") or "").strip()
    if not root:
        return jsonify({"error": "root required"}), 400
    return jsonify(list_replica_datasets(host, root))


@app.route("/api/dr/snapshots")
@login_required
def api_dr_snapshots():
    """List snapshots available for one replica dataset."""
    from app.dr import list_replica_snapshots
    host, err, code = _require_host()
    if err:
        return err, code
    ds = (request.args.get("dataset") or "").strip()
    if not ds:
        return jsonify({"error": "dataset required"}), 400
    return jsonify(list_replica_snapshots(host, ds))


@app.route("/api/dr/reverse-sync", methods=["POST"])
@login_required
def api_dr_reverse_sync():
    """Send a replica dataset back to a (rebuilt) source host.

    Returns a task id immediately; the client polls
    /api/replication/task?id=... for completion (the same registry is
    shared across all long-running operations).
    """
    from app.dr import reverse_sync_async
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    try:
        task_id = reverse_sync_async(
            target_host=host,
            replica_dataset=(data.get("replica_dataset") or "").strip(),
            replica_root=(data.get("replica_root") or "").strip(),
            source_address=(data.get("source_address") or "").strip(),
            source_port=int(data.get("source_port") or 22),
            source_user=(data.get("source_user") or "root").strip(),
            source_dataset=(data.get("source_dataset") or None),
            snapshot=(data.get("snapshot") or None),
            force=bool(data.get("force")),
            refresh_host_key=bool(data.get("refresh_host_key")),
            accepted_fingerprint=(str(data.get("accepted_fingerprint") or "").strip() or None),
        )
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    audit_log("dr.reverse_sync", target=data.get("replica_dataset"),
              host=host["address"], success=True,
              details={"task_id": task_id,
                       "source_address": data.get("source_address"),
                       "force": bool(data.get("force")),
                       "refresh_host_key": bool(data.get("refresh_host_key")),
                       "accepted_fingerprint": data.get("accepted_fingerprint")})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/dr/scan-host-key", methods=["POST"])
@login_required
def api_dr_scan_host_key():
    """Show the host key a (rebuilt) destination presents, as seen from the
    replica host -- for the user to compare before it is accepted. Writes
    nothing."""
    from app.dr import scan_host_key
    host, err, code = _require_host()
    if err:
        return err, code
    data = request.get_json(silent=True) or {}
    try:
        port = int(data.get("port") or 22)
    except (TypeError, ValueError):
        return jsonify({"success": False, "error": "invalid port"}), 400
    res = scan_host_key(host, str(data.get("address") or "").strip(), port)
    return jsonify(res), (200 if res.get("success") else 400)


@app.route("/api/dr/reverse-precheck")
@login_required
def api_dr_reverse_precheck():
    """Does the reverse-sync destination still exist on the source (with
    snapshots)? Lets the UI warn before an overwrite that would fail / destroy
    live data. Only works for a registered source host."""
    from app.dr import check_reverse_target
    host = _find_host(request.args.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found", "unavailable": True}), 200
    return jsonify(check_reverse_target(host, (request.args.get("dataset") or "").strip()))


@app.route("/api/dr/guest-config")
@login_required
def api_dr_guest_config():
    """Preview a guest's <vmid>.conf extracted from a host-config backup."""
    from app.dr import extract_guest_config
    from app.hostbackup import backup_path
    host = _find_host(request.args.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    path = backup_path(host, (request.args.get("file") or "").strip())
    if not path:
        return jsonify({"found": False, "error": "backup not found"}), 404
    return jsonify(extract_guest_config(
        path, (request.args.get("gtype") or "").strip(),
        (request.args.get("vmid") or "").strip()))


@app.route("/api/dr/restore-guest-config", methods=["POST"])
@login_required
def api_dr_restore_guest_config():
    """Write a guest's <vmid>.conf from a host-config backup onto the host.

    Reverse-sync restores only the disk; this re-registers the VM/CT with PVE
    by putting its config back under /etc/pve. Refuses to overwrite unless the
    caller passes force=true.
    """
    from app.dr import extract_guest_config, restore_guest_config
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    gtype = (data.get("gtype") or "").strip()
    vmid = str(data.get("vmid") or "").strip()
    force = bool(data.get("force"))
    path = backup_path(host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    cfg = extract_guest_config(path, gtype, vmid)
    if not cfg.get("found"):
        return jsonify({"success": False, "error": "guest config not found in backup"}), 404
    res = restore_guest_config(host, gtype, vmid, cfg["content"], force=force)
    audit_log("dr.restore_guest_config", target=f"{gtype}/{vmid}",
              host=host["address"], success=res.get("success", False),
              details={"file": data.get("file"), "force": force})
    return jsonify(res)


# --- Config restore: browse a host-config backup + put files back ----------

@app.route("/api/dr/backup-contents")
@login_required
def api_dr_backup_contents():
    """List the categorized config files in a host-config backup."""
    from app.dr import list_backup_contents
    from app.hostbackup import backup_path
    host = _find_host(request.args.get("backup_host", ""))
    if not host:
        return jsonify({"files": [], "error": "host not found"}), 404
    path = backup_path(host, (request.args.get("file") or "").strip())
    if not path:
        return jsonify({"files": [], "error": "backup not found"}), 404
    return jsonify(list_backup_contents(path))


@app.route("/api/dr/backup-file")
@login_required
def api_dr_backup_file():
    """Preview one file out of a host-config backup."""
    from app.dr import read_backup_member
    from app.hostbackup import backup_path
    host = _find_host(request.args.get("backup_host", ""))
    if not host:
        return jsonify({"found": False, "error": "host not found"}), 404
    path = backup_path(host, (request.args.get("file") or "").strip())
    if not path:
        return jsonify({"found": False, "error": "backup not found"}), 404
    return jsonify(read_backup_member(path, request.args.get("member", "")))


def _resolve_target(data):
    """Restore target host: a registered host, or an ad-hoc
    {address,user,password,port} used transiently and never stored."""
    ad = data.get("adhoc") or {}
    addr = (ad.get("address") or "").strip()
    if addr:
        try:
            port = int(ad.get("port") or 22)
        except (TypeError, ValueError):
            port = 22
        return {"address": addr, "user": (ad.get("user") or "root").strip(),
                "port": port, "password": ad.get("password") or ""}
    return _find_host(data.get("target", ""))


@app.route("/api/dr/restore-file", methods=["POST"])
@login_required
def api_dr_restore_file():
    """Write one file from a host-config backup onto the target host."""
    from app.dr import restore_backup_file
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    backup_host = _find_host(data.get("backup_host", ""))
    if not target or not backup_host:
        return jsonify({"success": False, "error": "host not found"}), 404
    path = backup_path(backup_host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    res = restore_backup_file(target, path, (data.get("member") or ""),
                              force=bool(data.get("force")))
    audit_log("dr.restore_file", target=res.get("dest") or data.get("member"),
              host=target["address"], success=res.get("success", False),
              details={"file": data.get("file"), "force": bool(data.get("force"))})
    return jsonify(res)


@app.route("/api/dr/restore-all-guests", methods=["POST"])
@login_required
def api_dr_restore_all_guests():
    """Bulk-restore every guest config in a backup onto the target host."""
    from app.dr import restore_all_guest_configs
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    backup_host = _find_host(data.get("backup_host", ""))
    if not target or not backup_host:
        return jsonify({"success": False, "error": "host not found"}), 404
    path = backup_path(backup_host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    res = restore_all_guest_configs(target, path, force=bool(data.get("force")))
    audit_log("dr.restore_all_guests", target=f"{res.get('restored', 0)} guests",
              host=target["address"], success=res.get("success", False),
              details={"file": data.get("file"), "restored": res.get("restored"),
                       "skipped": res.get("skipped")})
    return jsonify(res)


@app.route("/api/dr/restore-category", methods=["POST"])
@login_required
def api_dr_restore_category():
    """Bulk-restore every restorable file of one backup category (e.g. all
    APT sources + signing keyrings) onto the target host."""
    from app.dr import restore_backup_category
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    backup_host = _find_host(data.get("backup_host", ""))
    if not target or not backup_host:
        return jsonify({"success": False, "error": "host not found"}), 404
    path = backup_path(backup_host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    category = (data.get("category") or "").strip()
    res = restore_backup_category(target, path, category,
                                  force=bool(data.get("force")))
    audit_log("dr.restore_category", target=category,
              host=target.get("address"), success=res.get("success", False),
              details={"file": data.get("file"), "restored": res.get("restored"),
                       "skipped": res.get("skipped"), "failed": res.get("failed")})
    return jsonify(res)


# ---------------------------------------------------------------------------
# Backup overview: which host holds the original, where are the copies
# ---------------------------------------------------------------------------

def collect_matrix_task(progress_cb, host):
    """The backup overview's data, gathered off the request thread.

    Snapshots from every host, correlated by guid (zfs send/recv preserves it,
    so datasets sharing guids are the same lineage regardless of names or
    pools), then the selected host's backups merged in.

    This used to run inside the HTTP request and could not finish on a real
    estate: the inventory alone may take minutes, and the per-storage backup
    calls add more on top, while gunicorn cuts the request at 300s and returns
    an HTML error page -- which the client then tried to parse as JSON
    ("Unexpected token '<'"). Raising the timeout would only move the cliff,
    so the work moved to a background task instead: no deadline, and the user
    watches it progress.
    """
    from app.replication_inventory import (collect_inventory, filter_matrix,
                                           source_hosts)
    progress_cb("inventory")
    matrix = collect_inventory(load_hosts(), progress=lambda m: progress_cb("hosts " + m))
    available = source_hosts(matrix)
    # Scoped to one source host: showing both directions at once lists every
    # replicated guest twice, once per side.
    out = filter_matrix(matrix, source_host=host or None)
    out["source_hosts"] = available

    # Backups, for the selected source host only: they live where the guest
    # runs, and reading them means one network call per backup storage -- doing
    # that for every registered host would multiply the cost for nothing.
    if host:
        entry = _find_host(host)
        if entry:
            try:
                from app.backups import host_backup_states, merge_backups
                progress_cb("backups")
                vmids = [str(g.get("vmid")) for g in (out.get("guests") or [])
                         if g.get("source_host") == host and g.get("vmid")]
                res = host_backup_states(entry, vmids=vmids)
                merge_backups(out, res["states"], source_host=host)
                out["backup_unreadable"] = res["unreadable"]
                out["backup_tasklog"] = res.get("tasklog") or {}
                out["backup_readable"] = res["readable"]
                out["backup_error"] = res["error"]
                out["backup_warn_hours"] = res["warn_hours"]
                out["backup_crit_hours"] = res["crit_hours"]
            except Exception as e:
                # The replication picture is still worth showing without it.
                log.warning("inventory: backup collection failed for %s: %s", host, e)
                out["backup_error"] = str(e)[:300]
                out["backup_readable"] = False
            try:
                # The run of a pull setup, when this source has one. Absent
                # files simply mean there is none -- the card then stays away.
                from app import backup_cycle
                progress_cb("cycle")
                out["cycle"] = backup_cycle.overview(entry)
            except Exception as e:
                log.warning("inventory: backup cycle read failed for %s: %s", host, e)
            try:
                # Declared exceptions last, so a guest carries both its facts
                # and the decision made about them.
                from app.guest_intent import collect_exceptions
                progress_cb("exceptions")
                exc = collect_exceptions(entry)
                for g in out.get("guests") or []:
                    if g.get("source_host") != host:
                        continue
                    e_rec = exc["exceptions"].get(str(g.get("vmid") or ""))
                    if e_rec:
                        g["exception"] = e_rec
            except Exception as e:
                # Without them every guest simply keeps its plain verdict --
                # the safe direction, since a failed read must never excuse a
                # gap nobody declared.
                log.warning("inventory: exception read failed for %s: %s", host, e)

    # Decide each guest's overall protection HERE rather than in the browser.
    # The rule -- two independent defences, one declared exception excusing only
    # the gap it names -- used to be written twice, once in Python for the
    # report and once in JavaScript for the table, and two copies of a rule that
    # keeps growing drift apart. One authority, rendered by both.
    from app.backups import protection_state, stale_exception
    for g in out.get("guests") or []:
        g["protection"] = protection_state(g)
        stale = stale_exception(g)
        if stale:
            g["stale_exception"] = stale
    progress_cb("done")
    return out


@app.route("/api/inventory/matrix", methods=["POST"])
@login_required
def api_inventory_matrix():
    """Start the collection and hand back a task id.

    Polled through /api/replication/task, which is generic despite its name --
    app.replication re-exports get_task from app.tasks, so any task started via
    start_task can be read there. The AI report button on this very page
    already uses it.
    """
    from app.tasks import start_or_join
    data = request.get_json(silent=True) or {}
    host = str(data.get("host") or "").strip()
    # POST, so it carries the CSRF token like every other request that does
    # work; and one collection per host at a time -- a second click returns
    # the task that is already running instead of starting another. Lookup
    # and start happen under one lock, so two concurrent clicks cannot both
    # start one.
    task_id, joined = start_or_join("inventory-matrix", collect_matrix_task, host,
                                    prefix="inv", dedupe_key=f"inventory-matrix:{host}")
    if joined:
        return jsonify({"success": True, "task_id": task_id, "already_running": True})
    return jsonify({"success": True, "task_id": task_id})


@app.errorhandler(TaskLimitError)
def _task_limit(e):
    return jsonify({"success": False, "error": str(e)}), 429


# ---------------------------------------------------------------------------
# Guest migration between two non-clustered hosts (near-live, ZFS send/recv)
# ---------------------------------------------------------------------------

def _migration_plan(data):
    """(source, target, plan record, error response) for a step that acts on
    a preflight plan. The request names the plan by id; nothing else about
    what moves or gets destroyed is read from it."""
    from app.migrate import get_plan
    src, tgt = _migrate_hosts(data)
    if not src or not tgt:
        return None, None, None, (jsonify({"success": False, "error": "source or target host not found"}), 404)
    rec = get_plan(str(data.get("plan_id") or ""), src, tgt)
    if not rec:
        return src, tgt, None, (jsonify({
            "success": False, "plan_expired": True,
            "error": "migration plan unknown or expired -- run the preflight again"}), 409)
    return src, tgt, rec, None


def _migrate_hosts(data):
    """(source, target) as registered hosts. Migration never uses ad-hoc
    password targets -- both ends must be known, keyed hosts."""
    src = _find_host((data.get("source") or "").strip())
    tgt = _find_host((data.get("target") or "").strip())
    return src, tgt


@app.route("/api/migrate/guests")
@login_required
def api_migrate_guests():
    """VMs + CTs on a host, for the migration source picker."""
    host, err, code = _require_host()
    if err:
        return err, code
    from app.zfs_commands import get_pve_vms, get_pve_cts
    out = list(get_pve_vms(host) or []) + list(get_pve_cts(host) or [])
    out.sort(key=lambda g: int(g["vmid"]) if str(g.get("vmid", "")).isdigit() else 0)
    return jsonify({"guests": out})


@app.route("/api/migrate/target-storages")
@login_required
def api_migrate_target_storages():
    """ZFS storages on the target that can hold guest disks. The guest config
    keeps pointing at a storage ID, so it has to match where the disks land."""
    from app.migrate import read_zfs_storages
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify({"storages": read_zfs_storages(host)})


@app.route("/api/migrate/create-storage", methods=["POST"])
@login_required
def api_migrate_create_storage():
    """Register an existing ZFS dataset on the target as a PVE storage.

    Creating a dataset and defining a PVE storage are separate steps; without
    the storage entry Proxmox cannot address disks there, which is what the
    preflight's storage check reports."""
    from app.migrate import create_zfs_storage
    data = request.get_json(silent=True) or {}
    tgt = _find_host((data.get("target") or "").strip())
    if not tgt:
        return jsonify({"success": False, "error": "target host not found"}), 404
    res = create_zfs_storage(tgt, (data.get("storage_id") or "").strip(),
                             (data.get("dataset") or "").strip())
    audit_log("migrate.create_storage", target=data.get("storage_id"),
              host=tgt["address"], success=res.get("success", False),
              details={"dataset": data.get("dataset"), "node": res.get("node"),
                       "exit_code": res.get("exit_code")})
    return jsonify(res)


@app.route("/api/migrate/setup-ssh", methods=["POST"])
@login_required
def api_migrate_setup_ssh():
    """Bootstrap SSH from the target to the source -- the pull direction the
    transfer prefers (and the one bashclub-zsync uses). Generates the target's
    key if needed, trusts the source's host key and installs the pubkey there.
    Reuses the replication bootstrap so both features share one mechanism."""
    from app.replication import bootstrap_ssh
    data = request.get_json(silent=True) or {}
    src, tgt = _migrate_hosts(data)
    if not src or not tgt:
        return jsonify({"success": False, "error": "source or target host not found"}), 404
    if src["address"] == tgt["address"]:
        return jsonify({"success": False, "error": "source and target are the same host"}), 400
    res = bootstrap_ssh(tgt, src)
    audit_log("migrate.setup_ssh", target=src["address"], host=tgt["address"],
              success=res.get("success", False),
              details={"direction": "target->source",
                       "keygen": res.get("key_generated"),
                       "authorized_keys": res.get("authorized_keys_updated")})
    return jsonify(res)


@app.route("/api/migrate/target-datasets")
@login_required
def api_migrate_target_datasets():
    """Datasets on the target that can hold migrated guest disks."""
    from app.migrate import candidate_target_roots
    from app.zfs_commands import get_datasets
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify({"datasets": candidate_target_roots(get_datasets(host))})


@app.route("/api/migrate/preflight", methods=["POST"])
@login_required
def api_migrate_preflight():
    """Everything that must hold before a migration may start."""
    from app.migrate import preflight
    data = request.get_json(silent=True) or {}
    src, tgt = _migrate_hosts(data)
    if not src or not tgt:
        return jsonify({"success": False, "error": "source or target host not found"}), 404
    if src["address"] == tgt["address"]:
        return jsonify({"success": False, "error": "source and target are the same host"}), 400
    return jsonify(preflight(src, tgt,
                             (data.get("vmid") or "").strip(),
                             (data.get("gtype") or "qemu").strip(),
                             (data.get("target_root") or "").strip(),
                             new_vmid=(data.get("new_vmid") or None),
                             target_storage=(data.get("target_storage") or "").strip()))


@app.route("/api/migrate/precopy", methods=["POST"])
@login_required
def api_migrate_precopy():
    """Start a pre-copy (guest keeps running). Repeatable to shrink the delta."""
    from app.migrate import precopy_async
    data = request.get_json(silent=True) or {}
    src, tgt, rec, err = _migration_plan(data)
    if err:
        return err
    if not rec["can_run"]:
        return jsonify({"success": False, "error": "the preflight reported errors"}), 409
    task_id = precopy_async(src, tgt, rec["plan"], rec["pull"])
    audit_log("migrate.precopy", target=rec["vmid"],
              host=src["address"], success=True,
              details={"task_id": task_id, "to": tgt["address"],
                       "disks": len(rec["plan"])})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/migrate/cutover", methods=["POST"])
@login_required
def api_migrate_cutover():
    """Stop the guest, send the final delta, move the config, start on target."""
    from app.migrate import cutover_async, derive_storage_map, validate_bridge_map
    data = request.get_json(silent=True) or {}
    src, tgt, rec, err = _migration_plan(data)
    if err:
        return err
    if not rec["can_run"]:
        return jsonify({"success": False, "error": "the preflight reported errors"}), 409
    try:
        smap = derive_storage_map(rec)
        bmap = validate_bridge_map(data.get("bridge_map") or {}, rec)
        shutdown_timeout = max(10, min(int(data.get("shutdown_timeout") or 120), 3600))
    except (TypeError, ValueError) as e:
        return jsonify({"success": False, "error": str(e)}), 400
    task_id = cutover_async(
        src, tgt, rec["vmid"], rec["gtype"], rec["plan"], rec["pull"],
        new_vmid=rec["new_vmid"], storage_map=smap, bridge_map=bmap,
        start_on_target=bool(data.get("start_on_target", True)),
        shutdown_timeout=shutdown_timeout)
    audit_log("migrate.cutover", target=rec["vmid"],
              host=src["address"], success=True,
              details={"task_id": task_id, "to": tgt["address"],
                       "new_vmid": rec["new_vmid"], "storage_map": smap,
                       "bridge_map": bmap,
                       "start_on_target": bool(data.get("start_on_target", True))})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/migrate/rollback", methods=["POST"])
@login_required
def api_migrate_rollback():
    """Undo a cutover: remove the guest on the target, unlock + start the source."""
    from app.migrate import rollback
    data = request.get_json(silent=True) or {}
    src, tgt, rec, err = _migration_plan(data)
    if err:
        return err
    res = rollback(src, tgt, rec["vmid"], rec["gtype"],
                   target_vmid=rec["target_vmid"],
                   start_source=bool(data.get("start_source", True)))
    audit_log("migrate.rollback", target=rec["vmid"],
              host=src["address"], success=res.get("success", False),
              details={"from": tgt["address"], "steps": res.get("steps")})
    return jsonify(res)


@app.route("/api/migrate/snapshots", methods=["POST"])
@login_required
def api_migrate_snapshots():
    """Leftover migrate-* snapshots on both hosts, for review before deleting."""
    from app.migrate import migration_snapshot_overview
    data = request.get_json(silent=True) or {}
    src, tgt, rec, err = _migration_plan(data)
    if err:
        return err
    return jsonify(migration_snapshot_overview(src, tgt, rec["plan"]))


@app.route("/api/migrate/cleanup-snapshots", methods=["POST"])
@login_required
def api_migrate_cleanup_snapshots():
    """Destroy the leftover migration snapshots on both hosts."""
    from app.migrate import cleanup_migration_snapshots
    data = request.get_json(silent=True) or {}
    src, tgt, rec, err = _migration_plan(data)
    if err:
        return err
    res = cleanup_migration_snapshots(
        src, tgt, rec["plan"],
        keep_latest_on_target=bool(data.get("keep_latest_on_target", True)))
    audit_log("migrate.cleanup_snapshots", target=rec["vmid"],
              host=src["address"], success=res.get("success", False),
              details={"deleted": res.get("deleted"),
                       "kept_on_target": res.get("kept_on_target"),
                       "target_host": tgt["address"]})
    return jsonify(res)


@app.route("/api/migrate/cleanup-source", methods=["POST"])
@login_required
def api_migrate_cleanup_source():
    """Remove the migrated guest + its datasets from the source (explicit)."""
    from app.migrate import cleanup_source
    data = request.get_json(silent=True) or {}
    src, tgt, rec, err = _migration_plan(data)
    if err:
        return err
    datasets = [p["source_dataset"] for p in rec["plan"]]
    res = cleanup_source(src, rec["vmid"], rec["gtype"], datasets)
    audit_log("migrate.cleanup_source", target=rec["vmid"],
              host=src["address"], success=res.get("success", False),
              details={"datasets": datasets, "target_host": tgt["address"]})
    return jsonify(res)


@app.route("/api/dr/pool-import-status", methods=["GET"])
@login_required
def api_dr_pool_import_status():
    """Which pools are imported on the restore target, and which are still
    sitting on disk un-imported (a restored storage.cfg needs them imported)."""
    from app.dr import list_pool_import_status
    target = _resolve_target(request.args.to_dict())
    if not target:
        return jsonify({"error": "host not found"}), 404
    return jsonify(list_pool_import_status(target))


@app.route("/api/dr/import-pool", methods=["POST"])
@login_required
def api_dr_import_pool():
    """Import one pool on the restore target by name."""
    from app.dr import import_pool
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    if not target:
        return jsonify({"success": False, "error": "host not found"}), 404
    pool = (data.get("pool") or "").strip()
    res = import_pool(target, pool, force=bool(data.get("force")))
    audit_log("dr.import_pool", target=pool, host=target.get("address"),
              success=res.get("success", False),
              details={"pool": pool, "force": bool(data.get("force")),
                       "exit_code": res.get("exit_code")})
    return jsonify(res)


@app.route("/api/dr/zfs-properties", methods=["GET"])
@login_required
def api_dr_zfs_properties():
    """Preview the locally-set pool/dataset properties captured in a backup."""
    from app.dr import read_zfs_properties
    from app.hostbackup import backup_path
    backup_host = _find_host(request.args.get("backup_host", ""))
    if not backup_host:
        return jsonify({"error": "host not found"}), 404
    path = backup_path(backup_host, (request.args.get("file") or "").strip())
    if not path:
        return jsonify({"error": "backup not found"}), 404
    return jsonify(read_zfs_properties(path))


@app.route("/api/dr/apply-zfs-properties", methods=["POST"])
@login_required
def api_dr_apply_zfs_properties():
    """Re-apply the backup's locally-set ZFS pool/dataset properties onto the
    target (autotrim/autoexpand, compression, com.sun:auto-snapshot labels,
    quotas, inheritance points)."""
    from app.dr import apply_zfs_properties
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    backup_host = _find_host(data.get("backup_host", ""))
    if not target or not backup_host:
        return jsonify({"success": False, "error": "host not found"}), 404
    path = backup_path(backup_host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    res = apply_zfs_properties(target, path)
    audit_log("dr.apply_zfs_properties", target=target.get("address"),
              host=target.get("address"), success=res.get("success", False),
              details={"file": data.get("file"), "pools_set": res.get("pools_set"),
                       "datasets_set": res.get("datasets_set"),
                       "failed": res.get("failed"), "skipped": res.get("skipped")})
    return jsonify(res)


@app.route("/api/dr/reboot-target", methods=["POST"])
@login_required
def api_dr_reboot_target():
    """Reboot the restore target so the restored config takes effect."""
    from app.dr import reboot_target
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    if not target:
        return jsonify({"success": False, "error": "host not found"}), 404
    res = reboot_target(target)
    # The pooled connection dies with the reboot; drop cached results so the
    # host is re-probed fresh when it comes back.
    ssh_cache.invalidate_host(target.get("address", ""))
    audit_log("dr.reboot_target", target=target.get("address"),
              host=target.get("address"), success=res.get("success", False))
    return jsonify(res)


@app.route("/api/dr/adhoc-test", methods=["POST"])
@login_required
def api_dr_adhoc_test():
    """Test an ad-hoc target connection (IP + password, not stored)."""
    from app.ssh_manager import run_command
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    if not target or not target.get("password"):
        return jsonify({"success": False, "error": "ad-hoc address + password required"})
    r = run_command(target, "hostname; pveversion 2>/dev/null | head -1", timeout=15)
    return jsonify({"success": r.get("success", False),
                    "output": (r.get("stdout") or "").strip()[:300],
                    "error": (r.get("stderr") or "").strip()[:200]})


@app.route("/api/dr/install-key", methods=["POST"])
@login_required
def api_dr_install_key():
    """Append the tool's public SSH key to the target's authorized_keys so the
    registered host (same address) becomes reachable by key again. Accepts an
    ad-hoc target (password used transiently, never stored)."""
    from app.ssh_manager import install_pubkey
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    if not target:
        return jsonify({"success": False, "error": "host not found"}), 404
    res = install_pubkey(target)
    audit_log("dr.install_key", target=target.get("address"),
              host=target.get("address"), success=res.get("success", False))
    return jsonify(res)


@app.route("/api/dr/reinstall-packages", methods=["POST"])
@login_required
def api_dr_reinstall_packages():
    """Reinstall the backed-up package set as a background task. Self-contained:
    restores the APT repos + signing keys from the backup first, then installs
    the captured package set via apt-get install (see reinstall_packages_async)."""
    from app.dr import read_dpkg_selections, reinstall_packages_async
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    backup_host = _find_host(data.get("backup_host", ""))
    if not target or not backup_host:
        return jsonify({"success": False, "error": "host not found"}), 404
    path = backup_path(backup_host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    if not read_dpkg_selections(path).strip():
        return jsonify({"success": False, "error": "no package list in backup"}), 404
    task_id = reinstall_packages_async(target, path)
    audit_log("dr.reinstall_packages", target=target.get("address"),
              host=target.get("address"), success=True,
              details={"file": data.get("file"), "task_id": task_id})
    return jsonify({"success": True, "task_id": task_id})


@app.route("/api/dr/restore-all-configs", methods=["POST"])
@login_required
def api_dr_restore_all_configs():
    """Restore every config file from the backup in one action (all categories
    except guests, which have their own button, and info-only captures)."""
    from app.dr import restore_all_configs
    from app.hostbackup import backup_path
    data = request.get_json(silent=True) or {}
    target = _resolve_target(data)
    backup_host = _find_host(data.get("backup_host", ""))
    if not target or not backup_host:
        return jsonify({"success": False, "error": "host not found"}), 404
    path = backup_path(backup_host, (data.get("file") or "").strip())
    if not path:
        return jsonify({"success": False, "error": "backup not found"}), 404
    res = restore_all_configs(target, path, force=bool(data.get("force")))
    audit_log("dr.restore_all_configs", target=target.get("address"),
              host=target.get("address"), success=res.get("success", False),
              details={"file": data.get("file"), "restored": res.get("restored"),
                       "skipped": res.get("skipped"), "failed": res.get("failed")})
    return jsonify(res)


@app.route("/api/replication/configs")
@login_required
def api_replication_configs():
    from app.replication import list_configs, installed_version, local_mode_removed
    host, err, code = _require_host()
    if err:
        return err, code
    out = list_configs(host)
    # The overview needs the version only to say whether a local-mode config
    # still runs on this host; cached, so the per-host probe stays cheap.
    if any(c.get("local_mode") for c in out.get("configs", [])):
        out["zsync_version"] = installed_version(host)
        out["local_mode_removed"] = local_mode_removed(out["zsync_version"])
    return jsonify(out)


@app.route("/api/replication/import/preview")
def api_replication_import_preview():
    """Read-only: what importing a foreign config file would do."""
    from app.replication import import_config_preview
    host, err, code = _require_host()
    if err:
        return err, code
    return jsonify(import_config_preview(host, request.args.get("path", "")))


@app.route("/api/replication/import", methods=["POST"])
@login_required
def api_replication_import():
    from app.replication import import_config
    data = request.json or {}
    host = _find_host(data.get("host", ""))
    if not host:
        return jsonify({"error": "Host not found"}), 404
    result = import_config(host, data.get("path", ""),
                           adopt_cron=bool(data.get("adopt_cron", True)))
    audit_log("replication.config.import", target=data.get("path", ""), host=host["address"],
              success=bool(result.get("success")),
              details={"new_path": result.get("config_path"), "cron": result.get("cron"),
                       "parked": result.get("parked"), "error": result.get("error")})
    return jsonify(result)


@app.route("/api/replication/checkzfs")
@login_required
def api_replication_checkzfs():
    from app.replication import run_checkzfs
    host, err, code = _require_host()
    if err:
        return err, code
    source = (request.args.get("source") or "").strip()
    if not source:
        return jsonify({"error": "source required"}), 400
    result = run_checkzfs(host, source)
    audit_log("replication.checkzfs", target=source, host=host["address"],
              success=result.get("success", False),
              details={"summary": result.get("summary", {})})
    return jsonify(result)


# ---------------------------------------------------------------------------
# Prometheus exporter — opt-in via PROMETHEUS_TOKEN env var
# ---------------------------------------------------------------------------

@app.route("/metrics")
def prometheus_endpoint():
    """Expose Prometheus text-format metrics.

    Disabled unless ``PROMETHEUS_TOKEN`` is set in the environment.
    The client must present ``Authorization: Bearer <token>``. Compared in
    constant time.
    """
    token_cfg = os.environ.get("PROMETHEUS_TOKEN", "")
    if not token_cfg:
        return make_response("prometheus exporter disabled (set PROMETHEUS_TOKEN)\n",
                             404, {"Content-Type": "text/plain; charset=utf-8"})
    auth = request.headers.get("Authorization", "")
    # Header only. A ?token= query string used to be accepted too, and a token
    # in the URL lands in proxy access logs, browser history and Referer
    # headers; Prometheus has had `authorization: {type: Bearer}` in
    # scrape_config for years, so nothing needs the query form.
    supplied = auth[7:].strip() if auth.startswith("Bearer ") else ""
    if not supplied or not hmac.compare_digest(supplied, token_cfg):
        return make_response("unauthorized\n", 401,
                             {"Content-Type": "text/plain; charset=utf-8"})

    from app.analytics import prometheus_metrics
    body = prometheus_metrics()
    return make_response(body, 200,
                         {"Content-Type": "text/plain; version=0.0.4; charset=utf-8"})


@app.route("/api/cache/invalidate", methods=["POST"])
@login_required
def api_cache_invalidate():
    data = request.json or {}
    host = data.get("host")
    if host:
        ssh_cache.invalidate_host(host)
        audit_log("cache.invalidate", target=host, host=host)
    else:
        ssh_cache.invalidate_all()
        audit_log("cache.invalidate_all", target="*")
    return jsonify({"success": True})


# ---------------------------------------------------------------------------

# Start background services.
#
# This runs at import time. Because gunicorn runs WITHOUT --preload (see
# entrypoint.sh), the module is imported inside the single worker process,
# so these threads start exactly once in the process that also serves
# requests -- not in the master (which would not survive the fork). Both
# start_* helpers are idempotent and lock-guarded, so the defensive
# re-arm in POST /api/ai/config is a same-process no-op rather than a
# second scheduler.
#
# Failures are logged rather than silently swallowed -- a dead scheduler
# or sampler should be visible in `docker compose logs`, not invisible.
try:
    start_ai_scheduler()
except Exception:
    log.exception("Failed to start AI report scheduler")
try:
    start_metrics_sampler()
except Exception:
    log.exception("Failed to start metrics sampler")
try:
    from app.hostbackup import start_scheduler as start_host_backup_scheduler
    start_host_backup_scheduler()
except Exception:
    log.exception("Failed to start host backup scheduler")
try:
    from app.backup_cycle import start_scheduler as start_backup_cycle_scheduler
    start_backup_cycle_scheduler()
except Exception:
    log.exception("Failed to start backup cycle scheduler")

if __name__ == "__main__":
    app.run(debug=False, host="0.0.0.0")

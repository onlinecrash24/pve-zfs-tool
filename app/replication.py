"""bashclub-zsync replication integration.

Manages the bashclub-zsync ZFS replication tool (pull-based, cron-driven) on
remote hosts via SSH. Upstream: https://code.bashclub.org/bashclub/zsync

Scope (Phase 1):
  * Detect install status + version
  * Install via APT (bashclub repo)
  * Read / write /etc/bashclub/zsync.conf (shell-style key=value)
  * Run manually and tail log

Dataset-tagging, cron-scheduling, cross-host SSH-bootstrap and monitoring are
intentionally out-of-scope for Phase 1.
"""

from __future__ import annotations

import base64
import os
import re
import shlex
from typing import Any, Dict, List, Optional

from app.ssh_manager import run_command
from app.tasks import start_task as _start_task, get_task  # noqa: F401  (re-exported)


def start_task(name: str, fn, *args, **kwargs) -> str:
    """Thin shim around app.tasks.start_task that pins the thread-name
    prefix to ``repl`` for replication-specific tasks."""
    return _start_task(name, fn, *args, prefix="repl", **kwargs)

CONFIG_PATH = "/etc/bashclub/zsync.conf"
CONFIG_DIR = "/etc/bashclub"
# Upstream bashclub-zsync convention (DOCUMENTATION_DE.md): logs live in a
# directory, /var/log/bashclub-zsync/zsync.log. Earlier versions of this tool
# wrote a flat /var/log/bashclub-zsync.log; reads fall back to it so existing
# installs keep showing their history until the first run under the new path.
LOG_DIR = "/var/log/bashclub-zsync"
LOG_PATH = LOG_DIR + "/zsync.log"
LEGACY_LOG_PATH = "/var/log/bashclub-zsync.log"
BINARY_NAME = "bashclub-zsync"


def _tail_log_cmd(lines: int) -> str:
    """Shell snippet: tail the zsync log, falling back to the legacy path."""
    return (
        f"if [ -s {shlex.quote(LOG_PATH)} ]; then tail -n {lines} {shlex.quote(LOG_PATH)}; "
        f"elif [ -f {shlex.quote(LEGACY_LOG_PATH)} ]; then tail -n {lines} {shlex.quote(LEGACY_LOG_PATH)}; fi"
    )
CHECKZFS_BINARY = "checkzfs"


def _extract_ip(source: str) -> str:
    """Extract bare host/IP from a source spec like ``root@1.2.3.4`` or ``1.2.3.4``."""
    s = (source or "").strip()
    if "@" in s:
        s = s.split("@", 1)[1]
    return s


# zsync's local mode -- an empty ``source``, replication without SSH -- was
# removed upstream right after 1.0.19 ("source is empty" is a hard error on
# main since 2026-10-15). Configs that rely on it keep working on 1.0.19 and
# older and break with the next package update; the overview says which.
LOCAL_MODE_LAST_VERSION = (1, 0, 19)

# ``bashclub-zsync -v`` is NOT a version flag: ``-v`` is unknown to its getopts,
# which prints the usage (version included) to stderr and exits 1 -- so the
# old probe never saw a version at all. The package knows it, for every
# release since 1.0.0; a manual install of 1.0.18 or older still carries a
# literal __version__ line, and 1.0.19+ reads it from the package too.
VERSION_PROBE = (
    f"command -v {BINARY_NAME} 2>/dev/null && {{ "
    f"dpkg-query -W -f='${{Version}}\\n' {BINARY_NAME} 2>/dev/null || "
    f"grep -m1 -o '__version__=v[0-9][0-9.]*' \"$(command -v {BINARY_NAME})\" | cut -d= -f2; }}"
)


def parse_zsync_version(text: str) -> Optional[str]:
    """``1.0.19``, ``v1.0.18``, ``1.0.19-1`` -> ``1.0.19``; None if nothing fits."""
    m = re.search(r"\bv?(\d+\.\d+(?:\.\d+)?)", text or "")
    return m.group(1) if m else None


def version_tuple(version: Optional[str]) -> Optional[tuple]:
    v = parse_zsync_version(version or "")
    return tuple(int(p) for p in v.split(".")) if v else None


def local_mode_removed(version: Optional[str]) -> Optional[bool]:
    """True if this zsync no longer runs an empty-source config; None if the
    version is unknown (then the overview warns, it does not condemn)."""
    vt = version_tuple(version)
    return None if vt is None else vt > LOCAL_MODE_LAST_VERSION


def installed_version(host: Dict[str, Any], cache_ttl: int = 300) -> Optional[str]:
    """The installed bashclub-zsync version, or None when not installed."""
    r = run_command(host, VERSION_PROBE, timeout=10, cache_ttl=cache_ttl)
    if not r.get("success"):
        return None
    lines = [ln.strip() for ln in (r.get("stdout") or "").splitlines() if ln.strip()]
    return parse_zsync_version(lines[1]) if len(lines) >= 2 else None


def _safe_filename(name: str) -> str:
    """Sanitize a string for use as a config-file basename."""
    return re.sub(r"[^A-Za-z0-9._-]", "_", name or "")


def config_path_for(source: Optional[str] = None) -> str:
    """Return the per-source config path, or the legacy default if no source.

    The bashclub convention used in the wild is ``/etc/bashclub/<source-ip>.conf``
    so multiple replication pairs can coexist on a single target host.
    """
    if not source:
        return CONFIG_PATH
    ip = _extract_ip(source)
    if not ip:
        return CONFIG_PATH
    return f"{CONFIG_DIR}/{_safe_filename(ip)}.conf"

# Shell key=value with optional quoting. Allows spaces inside quotes.
_KV_RE = re.compile(r'^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$')


# ---------------------------------------------------------------------------
# Config parse / serialize
# ---------------------------------------------------------------------------

def _parse_config(text: str) -> Dict[str, Any]:
    """Parse shell-style key=value lines. Preserves order and comments."""
    values: Dict[str, str] = {}
    lines: List[Dict[str, Any]] = []
    for raw in text.splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            lines.append({"type": "raw", "text": raw})
            continue
        m = _KV_RE.match(raw)
        if not m:
            lines.append({"type": "raw", "text": raw})
            continue
        key, val = m.group(1), m.group(2)
        # Strip one layer of matching quotes
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        values[key] = val
        lines.append({"type": "kv", "key": key, "value": val})
    return {"values": values, "lines": lines}


def _serialize_config(values: Dict[str, str], existing_lines: Optional[List[Dict[str, Any]]] = None) -> str:
    """Serialize back to text. If existing_lines is given, keep comments/order
    and replace values in place; unknown new keys are appended at the end."""
    out: List[str] = []
    written = set()
    if existing_lines:
        for ln in existing_lines:
            if ln["type"] == "raw":
                out.append(ln["text"])
            else:
                key = ln["key"]
                if key in values:
                    out.append(f'{key}="{_escape(values[key])}"')
                    written.add(key)
                else:
                    # key removed
                    pass
    # Append new keys
    for k, v in values.items():
        if k in written:
            continue
        out.append(f'{k}="{_escape(v)}"')
    # Trailing newline
    return "\n".join(out) + "\n"


def _escape(s: str) -> str:
    """Escape a value for double-quoted shell string."""
    return s.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$").replace("`", "\\`")


# ---------------------------------------------------------------------------
# Status / install
# ---------------------------------------------------------------------------

def is_pve_host(host: Dict[str, Any]) -> Dict[str, Any]:
    """Detect whether a host is a Proxmox VE server.

    Checks for ``pveversion`` binary or ``/etc/pve`` directory. Returns
    ``{is_pve: bool, version: str|None}``.
    """
    cmd = (
        "if command -v pveversion >/dev/null 2>&1; then "
        "  pveversion 2>/dev/null | head -n 1; "
        "elif [ -d /etc/pve ]; then "
        "  echo __PVE_DIR__; "
        "fi"
    )
    r = run_command(host, cmd, timeout=10)
    out = (r.get("stdout") or "").strip()
    if not out:
        return {"is_pve": False, "version": None}
    if out == "__PVE_DIR__":
        return {"is_pve": True, "version": None}
    return {"is_pve": True, "version": out}


def get_status(host: Dict[str, Any], source: Optional[str] = None) -> Dict[str, Any]:
    """Return install + config + last-run status for a host.

    If ``source`` is given, the per-source config file
    ``/etc/bashclub/<source-ip>.conf`` is inspected; otherwise the legacy
    default ``/etc/bashclub/zsync.conf``.
    """
    cfg_path = config_path_for(source)
    out: Dict[str, Any] = {
        "installed": False,
        "version": None,
        "is_pve": False,
        "pve_version": None,
        "repo_present": False,
        "config_exists": False,
        "config": None,
        "config_path": cfg_path,
        "log_present": False,
        "last_log_lines": [],
    }

    # PVE detection
    pve = is_pve_host(host)
    out["is_pve"] = pve["is_pve"]
    out["pve_version"] = pve["version"]

    # bashclub APT repo configured? (modern .sources or legacy .list)
    r = run_command(host,
                    "{ [ -s /etc/apt/sources.list.d/bashclub.sources ] || "
                    "[ -s /etc/apt/sources.list.d/bashclub.list ]; } && echo __REPO__ || true",
                    timeout=10)
    out["repo_present"] = "__REPO__" in (r.get("stdout") or "")

    # Installed?
    r = run_command(host, VERSION_PROBE, timeout=10)
    if r["success"] and r["stdout"].strip():
        lines = [ln for ln in r["stdout"].splitlines() if ln.strip()]
        out["installed"] = True
        # First line is the path; the second, if any, the package version.
        if len(lines) >= 2:
            out["version"] = parse_zsync_version(lines[1])
        out["local_mode_removed"] = local_mode_removed(out["version"])

    # Config
    r = run_command(host, f"cat {shlex.quote(cfg_path)} 2>/dev/null", timeout=10)
    if r["success"] and r["stdout"]:
        out["config_exists"] = True
        parsed = _parse_config(r["stdout"])
        out["config"] = parsed["values"]

    # Log tail (last 5 lines for overview)
    r = run_command(host, _tail_log_cmd(5), timeout=10)
    if r["success"] and r["stdout"]:
        out["log_present"] = True
        out["last_log_lines"] = r["stdout"].splitlines()

    return out


def _build_install_script() -> str:
    """Remote bash that adds the bashclub APT repo and installs bashclub-zsync.

    The Debian suite is derived from the host's ``/etc/os-release``
    (``VERSION_CODENAME`` -> PVE 8 = bookworm, PVE 9 = trixie) and only used
    if bashclub actually publishes a Release file for it, otherwise it falls
    back to ``bookworm``. The ``.sources`` file is rewritten when the suite
    changes (e.g. after a PVE major upgrade), so it self-heals. Pure string so
    it can be asserted in tests.
    """
    return r"""
set -e
KEY=/usr/share/keyrings/bashclub-archive-keyring.gpg
SRC=/etc/apt/sources.list.d/bashclub.sources
LEGACY_LIST=/etc/apt/sources.list.d/bashclub.list
LEGACY_KEY=/etc/apt/keyrings/bashclub.gpg

# Derive the Debian suite from the host (PVE 8 = bookworm, PVE 9 = trixie).
# Only use it if bashclub publishes that suite, else fall back to bookworm.
. /etc/os-release 2>/dev/null || true
SUITE="${VERSION_CODENAME:-bookworm}"
if ! curl -fsSL -o /dev/null "https://apt.bashclub.org/release/dists/${SUITE}/Release" 2>/dev/null; then
  SUITE=bookworm
fi

# Drop the old layout if present (we previously installed bashclub.list
# pointing at /bashclub bookworm main with a key under /etc/apt/keyrings)
[ -f "$LEGACY_LIST" ] && rm -f "$LEGACY_LIST" || true
[ -f "$LEGACY_KEY"  ] && rm -f "$LEGACY_KEY"  || true

# Fetch the release signing key into the modern location. Download to a temp
# file first so a moved/404 key URL fails loudly on curl (with set -e) instead
# of feeding empty input to gpg ("no valid OpenPGP data found"). The key lives
# at /gpg/bashclub.pub (the old /gpg.key path no longer exists).
mkdir -p /usr/share/keyrings
if [ ! -s "$KEY" ]; then
  curl -fsSL https://apt.bashclub.org/gpg/bashclub.pub -o /tmp/bashclub.pub
  # Non-interactive: an SSH session has no TTY, and a stale 0-byte key from a
  # prior failed run would make `gpg -o` prompt to overwrite -> "gpg: cannot
  # open '/dev/tty'". --batch/--yes/--no-tty keep it fully non-interactive.
  rm -f "$KEY"
  gpg --batch --yes --no-tty --dearmor -o "$KEY" < /tmp/bashclub.pub
  rm -f /tmp/bashclub.pub
  chmod 0644 "$KEY"
fi

# Write the deb822 .sources stanza; rewrite if the suite changed (e.g. after
# a PVE major upgrade from bookworm to trixie).
if [ ! -s "$SRC" ] || ! grep -qx "Suites: $SUITE" "$SRC"; then
  cat > "$SRC" <<EOSRC
Types: deb
URIs: https://apt.bashclub.org/release/
Suites: $SUITE
Components: main
Signed-By: $KEY
Enabled: true
EOSRC
  chmod 0644 "$SRC"
fi

# Non-fatal: a broken *foreign* repo (e.g. pve-enterprise without a
# subscription) must not abort the install. apt still refreshes the bashclub
# list; if bashclub itself is unreachable the install below fails clearly.
DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
DEBIAN_FRONTEND=noninteractive apt-get install -y bashclub-zsync
command -v bashclub-zsync
""".strip()


def install(host: Dict[str, Any]) -> Dict[str, Any]:
    """Install bashclub-zsync via the official bashclub APT repository.

    Adds the deb822 ``.sources`` stanza (suite derived from the host, see
    :func:`_build_install_script`) and the keyring at
    ``/usr/share/keyrings/bashclub-archive-keyring.gpg``. Cleans up the legacy
    ``bashclub.list`` + ``/etc/apt/keyrings/bashclub.gpg`` files we previously
    installed, so re-running upgrades the layout in place. Idempotent.
    """
    script = _build_install_script()
    # Use `bash -s` over SSH so we don't have to quote multi-line
    cmd = f"bash -s <<'EOF'\n{script}\nEOF"
    r = run_command(host, cmd, timeout=180)
    return {
        "success": r["success"],
        "stdout": r["stdout"],
        "stderr": r["stderr"],
    }


# ---------------------------------------------------------------------------
# Config write
# ---------------------------------------------------------------------------

def _is_same_host(host: Dict[str, Any], src_ip: str) -> bool:
    """True when the replication source is the very machine we are talking to.

    A same-host pair (rpool -> tank/repl on one box) is legitimate. The
    same-pool guard in write_config and the checkzfs filters both need this
    answer, so it lives in one place and cannot drift between them.
    """
    return bool(src_ip) and src_ip in {host.get("address"), "127.0.0.1", "localhost"}


_CONF_PATH_RE = re.compile(r"^" + re.escape(CONFIG_DIR) + r"/[A-Za-z0-9._-]+\.conf$")


def _validate_conf_path(path: str) -> str:
    path = (path or "").strip()
    if not _CONF_PATH_RE.match(path) or ".." in path:
        raise ValueError(f"config path must be {CONFIG_DIR}/<name>.conf")
    return path


def managed_by(values: Dict[str, Any]) -> str:
    """Who rewrites this zsync config, if anyone besides this tool.

    The Miyagi script (sysops) writes ``/etc/bashclub/<source>.conf`` anew at
    the start of every run and stamps it with a ``checkzfs_prefix`` of
    ``miyagi-<source>-<backup>-<tag>``. A change made here would last until
    the next run, and a cron line added here would start a second replication
    beside Miyagi's own.
    """
    prefix = str((values or {}).get("checkzfs_prefix") or "").strip().strip("'\"")
    return "miyagi" if prefix.startswith("miyagi-") else ""


def _read_config_file(host: Dict[str, Any], cfg_path: str) -> Dict[str, Any]:
    r = run_command(host, f"cat {shlex.quote(cfg_path)} 2>/dev/null", timeout=10)
    if not r["success"] or not r["stdout"]:
        return {"exists": False, "values": {}, "raw": "", "config_path": cfg_path}
    parsed = _parse_config(r["stdout"])
    return {"exists": True, "values": parsed["values"], "raw": r["stdout"],
            "_lines": parsed["lines"], "config_path": cfg_path}


def read_config(host: Dict[str, Any], source: Optional[str] = None) -> Dict[str, Any]:
    return _read_config_file(host, config_path_for(source))


def read_config_path(host: Dict[str, Any], cfg_path: str) -> Dict[str, Any]:
    """Read a config by its path rather than by source -- for files that do
    not follow the tool's <source-ip>.conf convention yet (see import)."""
    return _read_config_file(host, _validate_conf_path(cfg_path))


def write_config(host: Dict[str, Any], values: Dict[str, str],
                 source: Optional[str] = None) -> Dict[str, Any]:
    """Write config preserving comments/order from existing file.

    Strategy: read current file, parse, replace values in place, write back.
    A timestamped backup is created alongside. The path is derived from the
    ``source`` argument (per-source config) or the source value embedded in
    ``values["source"]``; otherwise the legacy default is used.
    """
    cfg_path = config_path_for(source or values.get("source"))

    # A config the Miyagi script rewrites on every run is not edited here: the
    # change would be gone after the next run without anyone being told.
    current = _read_config_file(host, cfg_path)
    if current.get("exists") and managed_by(current.get("values")) == "miyagi":
        return {
            "success": False,
            "config_path": cfg_path,
            "stderr": ("this config is written by Miyagi on every run -- "
                       "change it in the Miyagi config instead"),
            "error_code": "managed_by_miyagi",
        }

    # Same-host pool overlap guard. If the source spec resolves to the
    # SAME machine we're writing the config on, the target pool MUST be
    # different from any pool that has tagged datasets -- otherwise the
    # replica lives on the very vdevs the source data lives on, which
    # defeats the point. The frontend blocks this earlier; we double-check
    # here so a direct API call can't bypass it.
    target_ds = (values.get("target") or "").strip()
    src_spec = (source or values.get("source") or "").strip()
    src_ip = _extract_ip(src_spec)
    if target_ds and "/" in target_ds and _is_same_host(host, src_ip):
        target_pool = target_ds.split("/", 1)[0]
        tag = (values.get("tag") or "bashclub:zsync").strip() or "bashclub:zsync"
        try:
            tagged = list_tagged_datasets(host, tag).get("datasets") or []
        except Exception:
            tagged = []
        src_pools = {d["name"].split("/", 1)[0] for d in tagged
                     if d.get("tagged") and d.get("name")}
        if target_pool in src_pools:
            return {
                "success": False,
                "config_path": cfg_path,
                "stderr": (f"refusing same-host write: target pool "
                           f"'{target_pool}' is also a source pool "
                           f"(replica on the same vdevs is not a backup)"),
                "error_code": "same_pool",
                "target_pool": target_pool,
                "source_pools": sorted(src_pools),
            }

    # Read existing to preserve layout
    r_read = run_command(host, f"cat {shlex.quote(cfg_path)} 2>/dev/null", timeout=10)
    existing_lines = None
    if r_read["success"] and r_read["stdout"]:
        existing_lines = _parse_config(r_read["stdout"])["lines"]

    # Filter: only non-empty values get written (empty string = "clear")
    cleaned = {k: v for k, v in values.items() if v is not None and str(v) != ""}
    new_text = _serialize_config(cleaned, existing_lines)

    # Encode as base64 to transport safely
    b64 = base64.b64encode(new_text.encode("utf-8")).decode("ascii")
    script = (
        f"mkdir -p {shlex.quote(CONFIG_DIR)} && "
        f"if [ -f {shlex.quote(cfg_path)} ]; then "
        f"cp -a {shlex.quote(cfg_path)} {shlex.quote(cfg_path)}.bak.$(date +%Y%m%d%H%M%S); "
        f"fi && "
        f"echo {shlex.quote(b64)} | base64 -d > {shlex.quote(cfg_path)} && "
        f"chmod 0640 {shlex.quote(cfg_path)}"
    )
    r = run_command(host, script, timeout=15)
    return {"success": r["success"], "stderr": r["stderr"], "config_path": cfg_path}


def delete_config(host: Dict[str, Any], source: Optional[str] = None,
                  purge_snapshots: bool = False,
                  purge_children: bool = False,
                  purge_async: bool = True,
                  source_host: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Delete a per-source replication config and (optionally) the
    zfs-auto-snapshots underneath the replica target.

    A source is required: without one the path would fall back to the
    legacy /etc/bashclub/zsync.conf, a file and a cron line the tool does
    not own.

    Steps:
      1. Read the config to discover ``target=...``.
      2. Remove the cron entry for this config (if any).
      3. Backup + delete the config file itself.
      4. If ``purge_snapshots`` is True: enumerate snapshots under
         ``<target>`` matching ``@zfs-auto-snap_*`` and destroy each one
         individually. Datasets and non-auto snapshots are left intact.

    Returns a structured result so the UI can show what happened.
    """
    if not source:
        return {"success": False, "error": "source required"}
    cfg_path = config_path_for(source)
    cfg = read_config(host, source=source)
    target_ds = (cfg.get("values") or {}).get("target", "").strip()

    out: Dict[str, Any] = {
        "success": False,
        "config_path": cfg_path,
        "config_existed": cfg.get("exists", False),
        "target_dataset": target_ds,
        "cron_removed": False,
        "config_removed": False,
        "snapshots_purged": False,
        "snapshots_destroyed_count": 0,
        "snapshots_failed_count": 0,
        "snapshots_examples": [],
        "destroy_output": "",
        "purge_task_id": None,
        "purge_children_task_id": None,
        "error": "",
    }

    # 1. cron entry
    try:
        cron_res = remove_cron(host, source=source)
        out["cron_removed"] = bool(cron_res.get("success"))
    except Exception as e:
        out["error"] = f"cron remove failed: {e}"

    # 2. config file (with backup)
    # Use a single ``mv`` instead of cp+rm: it's atomic and impossible to end
    # up in the previous failure mode (backup created but original still
    # present). After mv we explicitly verify the original is gone.
    if cfg.get("exists"):
        rm = run_command(
            host,
            f"if [ -f {shlex.quote(cfg_path)} ]; then "
            f"  TS=$(date +%Y%m%d%H%M%S); "
            f"  if mv {shlex.quote(cfg_path)} {shlex.quote(cfg_path)}.bak.$TS; then "
            f"    if [ ! -f {shlex.quote(cfg_path)} ]; then echo __CFG_OK__; "
            f"    else echo __CFG_STILL_EXISTS__; fi; "
            f"  else echo __MV_FAILED__; "
            f"  fi; "
            f"else echo __CFG_NONE__; fi",
            timeout=15,
        )
        stdout = rm.get("stdout") or ""
        out["config_removed"] = "__CFG_OK__" in stdout
        if not out["config_removed"]:
            reason = "unknown"
            if "__MV_FAILED__" in stdout:
                reason = "mv failed: " + (rm.get("stderr") or "").strip()
            elif "__CFG_STILL_EXISTS__" in stdout:
                reason = "mv reported success but file is still present"
            elif "__CFG_NONE__" in stdout:
                # Race: file vanished between read_config and our removal.
                # Treat as already-gone.
                out["config_removed"] = True
            else:
                reason = (rm.get("stderr") or stdout or "no output").strip()[:200]
            if not out["config_removed"]:
                out["error"] = (out["error"] + " | " if out["error"] else "") + \
                               "config remove failed: " + reason

    # 3. ZFS-auto-snapshot purge under the replica target.
    # Only snapshots matching "@zfs-auto-snap_*" are destroyed -- the datasets
    # themselves and any non-auto snapshots (e.g. zsync_* baselines) stay
    # intact. With purge_async=True (the default) the purge runs as a
    # background task so the HTTP request returns immediately.
    if purge_snapshots and target_ds:
        if not re.match(r"^[A-Za-z0-9._:/-]+$", target_ds):
            out["error"] = (out["error"] + " | " if out["error"] else "") + \
                           "target dataset has invalid characters"
        elif "/" not in target_ds:
            # Refuse top-level pools as a safety net even though we never
            # destroy the dataset itself; an accidental purge on rpool would
            # still wipe a huge amount of auto-snapshots.
            out["error"] = (out["error"] + " | " if out["error"] else "") + \
                           f"refusing to operate on top-level pool: {target_ds}"
        elif purge_async:
            try:
                out["purge_task_id"] = purge_auto_snapshots_async(host, target_ds, source_host=source_host)
            except Exception as e:
                out["error"] = (out["error"] + " | " if out["error"] else "") + \
                               f"purge task launch failed: {e}"
        else:
            list_cmd = (
                f"zfs list -H -t snapshot -o name -r {shlex.quote(target_ds)} 2>/dev/null "
                f"| grep '@zfs-auto-snap_' || true"
            )
            r_list = run_command(host, list_cmd, timeout=60)
            snap_names = [s for s in (r_list.get("stdout") or "").splitlines() if s.strip()]
            destroyed = 0
            failed = 0
            failures: List[str] = []
            for snap in snap_names:
                # Defence in depth: re-validate every name before passing to destroy.
                if "@" not in snap or not re.match(r"^[A-Za-z0-9._:/@-]+$", snap):
                    failed += 1
                    failures.append(snap + ": invalid name")
                    continue
                rd = run_command(host, f"zfs destroy {shlex.quote(snap)} 2>&1", timeout=30)
                if rd.get("success"):
                    destroyed += 1
                else:
                    failed += 1
                    if len(failures) < 5:
                        failures.append(f"{snap}: {(rd.get('stderr') or rd.get('stdout') or '').strip()[:120]}")
            out["snapshots_destroyed_count"] = destroyed
            out["snapshots_failed_count"] = failed
            out["snapshots_examples"] = snap_names[:5]
            out["snapshots_purged"] = (failed == 0)
            if failures:
                out["destroy_output"] = "\n".join(failures)[-2000:]

    # 4. Optional: destroy the replica child datasets so a fresh sync into
    # the same target works (zsync's recv refuses to overwrite existing
    # filesystems without a matching baseline). Always async because a
    # subtree of dozens of zvols can take a while.
    if purge_children and target_ds:
        if not re.match(r"^[A-Za-z0-9._:/-]+$", target_ds):
            out["error"] = (out["error"] + " | " if out["error"] else "") + \
                           "target dataset has invalid characters"
        elif "/" not in target_ds:
            out["error"] = (out["error"] + " | " if out["error"] else "") + \
                           f"refusing to operate on top-level pool: {target_ds}"
        else:
            try:
                out["purge_children_task_id"] = purge_replica_children_async(host, target_ds, source_host=source_host)
            except Exception as e:
                out["error"] = (out["error"] + " | " if out["error"] else "") + \
                               f"children purge launch failed: {e}"

    out["success"] = out["config_removed"] or not out["config_existed"]
    return out


def list_auto_snap_disabled(host: Dict[str, Any]) -> Dict[str, Any]:
    """Return filesystems on ``host`` whose ``com.sun:auto-snapshot`` property
    is set to ``false`` — i.e. datasets that are safe to use as a replication
    target because zfs-auto-snapshot will not pollute them with rotating
    snapshots that conflict with zsync's stream baseline.

    Inheritance counts: a child without the property explicitly set inherits
    the parent's ``false`` value, which still satisfies the contract.
    """
    cmd = "zfs list -H -o name,com.sun:auto-snapshot -t filesystem 2>/dev/null"
    r = run_command(host, cmd, timeout=20)
    if not r.get("success"):
        return {"datasets": [], "error": (r.get("stderr") or "").strip()[:200]}
    out: List[Dict[str, Any]] = []
    for line in (r.get("stdout") or "").splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        name, value = parts[0].strip(), parts[1].strip()
        if value == "false":
            out.append({"name": name, "value": value})
    return {"datasets": out}


def list_configs(host: Dict[str, Any], cache_ttl: int = 0) -> Dict[str, Any]:
    """Enumerate config files in /etc/bashclub.

    Returns ``{configs: [{path, source, target, canonical_path, needs_import}]}``.
    ``canonical_path`` is where the tool would keep this pair
    (``<source-ip>.conf``); ``needs_import`` says the file lives elsewhere --
    a grown upstream ``zsync.conf`` or a hand-named file -- and cannot be
    opened in the wizard until it is imported.

    ``cache_ttl`` is for read-only callers that run this on every host of an
    estate (the backup overview): replication configs change by hand, so
    re-reading them on every page view buys nothing. Callers that act on the
    result leave it at 0.
    """
    cmd = (
        f"for f in {shlex.quote(CONFIG_DIR)}/*.conf; do "
        f"  [ -f \"$f\" ] || continue; "
        f"  echo __FILE__ $f; cat $f; echo __END__; "
        f"done 2>/dev/null"
    )
    r = run_command(host, cmd, timeout=15, cache_ttl=cache_ttl)
    out: List[Dict[str, Any]] = []
    if r["success"] and r["stdout"]:
        cur = None
        buf: List[str] = []
        for line in r["stdout"].splitlines():
            if line.startswith("__FILE__ "):
                cur = line[len("__FILE__ "):].strip()
                buf = []
            elif line == "__END__":
                if cur:
                    parsed = _parse_config("\n".join(buf))
                    src = (parsed["values"].get("source") or "").strip()
                    canonical = config_path_for(src) if src else cur
                    out.append({
                        "path": cur,
                        "source": src,
                        "target": parsed["values"].get("target", ""),
                        "canonical_path": canonical,
                        "needs_import": cur != canonical,
                        # zsync's local mode: no SSH, replication on one host.
                        # Removed upstream after 1.0.19 -- see LOCAL_MODE_LAST_VERSION.
                        "local_mode": not src,
                        "managed_by": managed_by(parsed["values"]),
                    })
                cur = None
            elif cur is not None:
                buf.append(line)
    return {"configs": out}


# ---------------------------------------------------------------------------
# Run + log
# ---------------------------------------------------------------------------

def run_now(host: Dict[str, Any], source: Optional[str] = None) -> Dict[str, Any]:
    """Trigger bashclub-zsync manually for the given source's config.

    Output is captured into the standard log so the UI can read it back.
    A short timeout is used for the SSH channel; the log is authoritative.
    """
    cfg_path = config_path_for(source)
    cmd = (
        f"mkdir -p {shlex.quote(LOG_DIR)} && touch {shlex.quote(LOG_PATH)} && "
        f"{BINARY_NAME} -c {shlex.quote(cfg_path)} "
        f">> {shlex.quote(LOG_PATH)} 2>&1; echo __exit=$?"
    )
    r = run_command(host, cmd, timeout=600)
    # Extract trailing __exit=N
    exit_code = None
    if r["stdout"]:
        m = re.search(r"__exit=(\d+)\s*$", r["stdout"].strip())
        if m:
            exit_code = int(m.group(1))
    return {
        "success": r["success"] and (exit_code == 0),
        "exit_code": exit_code,
        "stderr": r["stderr"],
    }


def run_now_async(host: Dict[str, Any], source: Optional[str] = None) -> str:
    """Async variant of run_now() for first-sync / large transfers.

    The first zsync run easily exceeds 10 minutes (full baseline transfer),
    which would time out the foreground HTTP request and leave the UI hanging.
    This launches the run in a background thread and returns a task id; the
    UI then polls /api/replication/task?id=... for progress.
    """
    cfg_path = config_path_for(source)

    def _job(progress, _host, _cfg_path):
        progress(f"Starting bashclub-zsync with {_cfg_path} …")
        cmd = (
            f"mkdir -p {shlex.quote(LOG_DIR)} && touch {shlex.quote(LOG_PATH)} && "
            f"{BINARY_NAME} -c {shlex.quote(_cfg_path)} "
            f">> {shlex.quote(LOG_PATH)} 2>&1; echo __exit=$?"
        )
        # Generous timeout — initial replication of a multi-TB pool can take
        # hours. The thread sits patiently; nothing else blocks.
        r = run_command(_host, cmd, timeout=6 * 3600)
        exit_code = None
        if r.get("stdout"):
            m = re.search(r"__exit=(\d+)\s*$", r["stdout"].strip())
            if m:
                exit_code = int(m.group(1))

        # bashclub-zsync's exit code reflects whichever step ran last. When
        # replication finishes and the trailing ``checkzfs`` step finds any
        # non-replicated source datasets, it exits non-zero with status warn
        # — that bubbles out as exit=1 even though replication itself was a
        # full success. Disambiguate by inspecting the tail of the log.
        log_r = run_command(_host, _tail_log_cmd(200), timeout=15)
        log_tail = (log_r.get("stdout") or "")
        finished_count = len(re.findall(r"Replication of \S+ finished\.", log_tail))
        has_checkzfs_step = "Running checkzfs" in log_tail
        # Hard failure markers — these indicate the replication itself blew up.
        fatal_markers = (
            "cannot receive new filesystem stream",
            "cannot receive incremental stream",
            "destination has snapshots",
            "ERROR",
            "Permission denied",
            "lost connection",
        )
        has_fatal = any(m in log_tail for m in fatal_markers)

        if exit_code == 0:
            classification = "ok"
            summary = f"Replication completed cleanly ({finished_count} dataset(s))."
        elif has_fatal:
            classification = "error"
            summary = "Replication failed — see log."
        elif finished_count > 0 and has_checkzfs_step:
            # Replication ran fine, only checkzfs reported warnings at the end.
            classification = "warning"
            summary = (f"Replication completed for {finished_count} dataset(s); "
                       f"checkzfs reported warnings (untagged source datasets) "
                       f"— this is informational, not a failure.")
        elif finished_count > 0:
            classification = "warning"
            summary = (f"Replication completed for {finished_count} dataset(s); "
                       f"non-zero exit (={exit_code}) without a clear error marker.")
        else:
            classification = "error"
            summary = f"Replication failed (exit={exit_code}, no datasets replicated)."

        ok = (classification != "error")
        progress(f"Finished (exit={exit_code}, classification={classification})",
                 exit_code=exit_code, ok=ok, classification=classification,
                 finished_count=finished_count)
        return {
            "success": ok,
            "exit_code": exit_code,
            "classification": classification,
            "summary": summary,
            "finished_count": finished_count,
            "stderr": r.get("stderr", ""),
        }

    return start_task("run_now", _job, host, cfg_path)


def _source_pool_names(source_host: Dict[str, Any]) -> Dict[str, Any]:
    """Return ``{success, pools: [...], error}`` for the source host's zpools.

    Used as a whitelist for the purge operations: only datasets directly under
    ``<target>/<pool>/...`` for one of these pool names belong to this
    replication pair, so we can safely destroy them. Anything else under the
    same target is left alone.
    """
    if not source_host:
        return {"success": False, "pools": [], "error": "source host not available"}
    r = run_command(source_host, "zpool list -H -o name 2>/dev/null", timeout=15)
    if not r.get("success"):
        return {"success": False, "pools": [],
                "error": (r.get("stderr") or "source host unreachable").strip()[:200]}
    pools = [n.strip() for n in (r.get("stdout") or "").splitlines() if n.strip()]
    if not pools:
        return {"success": False, "pools": [], "error": "source host returned no pools"}
    return {"success": True, "pools": pools}


def purge_auto_snapshots_async(host: Dict[str, Any], target_ds: str,
                               source_host: Optional[Dict[str, Any]] = None) -> str:
    """Async variant of the auto-snapshot purge inside delete_config().

    A multi-VM Proxmox host typically carries hundreds of zfs-auto-snap_*
    snapshots under the replica target — destroying each one synchronously
    inside an HTTP request reliably times out. The same job runs as a
    background task here, with per-snapshot progress.
    """
    if not re.match(r"^[A-Za-z0-9._:/-]+$", target_ds or "") or "/" not in (target_ds or ""):
        raise ValueError("invalid or top-level dataset")

    # Resolve source pool whitelist up front so we never touch a dataset that
    # doesn't belong to this pair. If we can't determine the whitelist, the
    # task fails loudly rather than guessing.
    src_info = _source_pool_names(source_host) if source_host else {"success": False, "pools": [], "error": "source host not registered"}

    def _job(progress, _host, _ds, _src):
        if not _src["success"]:
            return {"success": False, "error": "Cannot determine source pools (" + _src.get("error", "?") + "). Refusing to purge — bring the source host online or do it manually.",
                    "snapshots_destroyed_count": 0, "snapshots_failed_count": 0,
                    "snapshots_examples": [], "destroy_output": "", "target_dataset": _ds}
        pools = _src["pools"]
        progress("Source pool whitelist: " + ", ".join(pools), pools=pools)

        # Limit the snapshot listing to subtrees ``<target>/<pool>``: those
        # are the only branches owned by this replication pair.
        snap_names: List[str] = []
        for pool in pools:
            if not re.match(r"^[A-Za-z0-9._-]+$", pool):
                continue  # ignore weird pool names
            branch = f"{_ds}/{pool}"
            # Confirm the branch exists before listing — a fresh pair may have
            # only some of the source pools replicated.
            chk = run_command(_host, f"zfs list -H {shlex.quote(branch)} 2>/dev/null", timeout=15)
            if not chk.get("success") or not (chk.get("stdout") or "").strip():
                continue
            list_cmd = (
                f"zfs list -H -t snapshot -o name -r {shlex.quote(branch)} 2>/dev/null "
                f"| grep '@zfs-auto-snap_' || true"
            )
            r_list = run_command(_host, list_cmd, timeout=120)
            for s in (r_list.get("stdout") or "").splitlines():
                s = s.strip()
                if s:
                    snap_names.append(s)
        names = snap_names
        total = len(names)
        progress(f"Found {total} auto-snapshot(s) to destroy", total=total)
        destroyed = 0
        failed = 0
        failures: List[str] = []
        for i, snap in enumerate(names, start=1):
            if "@" not in snap or not re.match(r"^[A-Za-z0-9._:/@-]+$", snap):
                failed += 1
                failures.append(snap + ": invalid name")
                continue
            rd = run_command(_host, f"zfs destroy {shlex.quote(snap)} 2>&1", timeout=60)
            if rd.get("success"):
                destroyed += 1
            else:
                failed += 1
                if len(failures) < 10:
                    failures.append(f"{snap}: {(rd.get('stderr') or rd.get('stdout') or '').strip()[:120]}")
            # Heartbeat every 5 destroys (or on the last one) so polling sees life.
            if i == total or i % 5 == 0:
                progress(f"Destroyed {destroyed}/{total} (failed={failed})",
                         destroyed=destroyed, failed=failed, total=total)
        return {
            "success": failed == 0,
            "snapshots_destroyed_count": destroyed,
            "snapshots_failed_count": failed,
            "snapshots_examples": names[:5],
            "destroy_output": "\n".join(failures)[-2000:] if failures else "",
            "target_dataset": _ds,
        }

    return start_task("purge_auto_snapshots", _job, host, target_ds, src_info)


def purge_replica_children_async(host: Dict[str, Any], target_ds: str,
                                 source_host: Optional[Dict[str, Any]] = None) -> str:
    """Destroy every direct child of the replica target dataset.

    After a previous replication pair was deleted, the child datasets such as
    ``rpool/repl/rpool/ROOT/pve-1`` stay behind. A fresh sync into the same
    target then fails with ``cannot receive new filesystem stream: dataset
    already exists`` because zsync's recv refuses to overwrite an existing
    filesystem without a matching baseline. This wipes the children (one by
    one, recursive) so the next zsync run starts clean. The target itself
    (e.g. ``rpool/repl``) is preserved.
    """
    if not re.match(r"^[A-Za-z0-9._:/-]+$", target_ds or "") or "/" not in (target_ds or ""):
        raise ValueError("invalid or top-level dataset")

    src_info = _source_pool_names(source_host) if source_host else {"success": False, "pools": [], "error": "source host not registered"}

    def _job(progress, _host, _ds, _src):
        if not _src["success"]:
            return {"success": False,
                    "error": "Cannot determine source pools (" + _src.get("error", "?") + "). Refusing to purge — bring the source host online or do it manually.",
                    "children_destroyed_count": 0, "children_failed_count": 0,
                    "children_examples": [], "destroy_output": "",
                    "target_dataset": _ds}
        pools = _src["pools"]
        progress("Source pool whitelist: " + ", ".join(pools), pools=pools)

        # Only direct children of the target whose name is a source pool name
        # can have been created by this replication pair. Anything else under
        # the target was put there by the user (or another tool) and stays.
        list_cmd = (
            f"zfs list -H -o name -t filesystem,volume -r -d 1 {shlex.quote(_ds)} 2>/dev/null"
        )
        r_list = run_command(_host, list_cmd, timeout=60)
        all_names = [s for s in (r_list.get("stdout") or "").splitlines() if s.strip()]

        pools_set = set(pools)
        children: List[str] = []
        skipped: List[str] = []
        for name in all_names:
            if name == _ds:
                continue  # target itself stays
            # Direct child name component (last path segment)
            tail = name[len(_ds) + 1:] if name.startswith(_ds + "/") else ""
            if tail and tail in pools_set:
                children.append(name)
            else:
                skipped.append(name)

        total = len(children)
        progress(f"Found {total} pair-owned child dataset(s) under {_ds} "
                 f"(skipped {len(skipped)} unrelated)",
                 total=total, skipped=len(skipped))

        destroyed = 0
        failed = 0
        failures: List[str] = []
        for i, name in enumerate(children, start=1):
            if not re.match(r"^[A-Za-z0-9._:/-]+$", name) or "/" not in name:
                failed += 1
                failures.append(name + ": invalid name")
                continue
            # zfs destroy -r removes the child plus everything under it,
            # including any leftover snapshots. Generous timeout; large
            # subtrees can take a while.
            rd = run_command(_host, f"zfs destroy -r {shlex.quote(name)} 2>&1", timeout=300)
            if rd.get("success"):
                destroyed += 1
            else:
                failed += 1
                if len(failures) < 10:
                    failures.append(f"{name}: {(rd.get('stderr') or rd.get('stdout') or '').strip()[:160]}")
            progress(f"Destroyed {destroyed}/{total} child(ren) (failed={failed})",
                     destroyed=destroyed, failed=failed, total=total)
        return {
            "success": failed == 0,
            "children_destroyed_count": destroyed,
            "children_failed_count": failed,
            "children_examples": children[:5],
            "skipped_unrelated": skipped[:10],
            "skipped_unrelated_count": len(skipped),
            "destroy_output": "\n".join(failures)[-2000:] if failures else "",
            "target_dataset": _ds,
        }

    return start_task("purge_replica_children", _job, host, target_ds, src_info)


def bootstrap_ssh(target_host: Dict[str, Any], source_host: Dict[str, Any]) -> Dict[str, Any]:
    """Enable passwordless SSH from target -> source.

    Steps (all idempotent):
      1. Ensure /root/.ssh/id_ed25519 exists on the target; generate if missing.
      2. Read the target's public key.
      3. Populate target's known_hosts with the source's host key (ssh-keyscan).
      4. Append the target's public key to source's authorized_keys.
      5. Probe the SSH connection from target to source in BatchMode.

    Returns a dict describing each step so the UI can surface partial failures.
    """
    src_addr = source_host["address"]
    src_port = int(source_host.get("port") or 22)
    src_user = source_host.get("user") or "root"

    out: Dict[str, Any] = {
        "success": False,
        "key_generated": False,
        "target_pubkey": "",
        "known_hosts_updated": False,
        "authorized_keys_updated": False,
        "probe_ok": False,
        "probe_output": "",
        "error": "",
    }

    # Step 1+2: ensure key + fetch public
    gen_script = (
        "mkdir -p /root/.ssh && chmod 700 /root/.ssh && "
        "if [ ! -f /root/.ssh/id_ed25519 ]; then "
        "  ssh-keygen -t ed25519 -f /root/.ssh/id_ed25519 -N '' -C bashclub-zsync-$(hostname) >/dev/null && "
        "  echo __GENERATED__; "
        "fi && "
        "cat /root/.ssh/id_ed25519.pub"
    )
    r = run_command(target_host, gen_script, timeout=20)
    if not r["success"]:
        out["error"] = "Key generation/read failed on target: " + (r["stderr"] or r["stdout"])
        return out
    stdout = r["stdout"]
    if "__GENERATED__" in stdout:
        out["key_generated"] = True
        stdout = stdout.replace("__GENERATED__", "").strip()
    pubkey = stdout.strip().splitlines()[-1] if stdout.strip() else ""
    if not pubkey.startswith("ssh-"):
        out["error"] = "Unexpected public key format on target"
        return out
    out["target_pubkey"] = pubkey

    # Step 3: known_hosts on target
    kh_script = (
        f"touch /root/.ssh/known_hosts && chmod 600 /root/.ssh/known_hosts && "
        f"tmp=$(mktemp) && "
        f"ssh-keyscan -T 10 -p {src_port} {shlex.quote(src_addr)} >\"$tmp\" 2>/dev/null && "
        f"if [ -s \"$tmp\" ]; then "
        f"  while IFS= read -r line; do "
        f"    grep -qxF \"$line\" /root/.ssh/known_hosts || echo \"$line\" >> /root/.ssh/known_hosts; "
        f"  done < \"$tmp\"; "
        f"  rm -f \"$tmp\"; echo __KH_OK__; "
        f"else rm -f \"$tmp\"; fi"
    )
    r = run_command(target_host, kh_script, timeout=20)
    out["known_hosts_updated"] = "__KH_OK__" in (r.get("stdout") or "")

    # Step 4: install the target's key on the source -- restricted.
    #
    # This key is what a compromised replication TARGET would use against its
    # source. Unrestricted it is a full root shell. `restrict` turns off PTY,
    # port and agent forwarding and X11 (none of which zsync, the reverse
    # sync, the migration pull or the probe use -- all are non-interactive
    # `ssh host 'cmd'` in BatchMode), and `from=` pins the key to the target's
    # address. No forced command: the disaster-recovery reverse sync
    # legitimately runs `zfs recv` on the source, so a command allowlist
    # would either break DR or permit the one thing worth restricting.
    from app.ssh_manager import _append_authorized_key, _remove_authorized_key
    options = authorized_key_options(target_host)
    if not options:
        out["error"] = (f"target address {target_host.get('address')!r} cannot be used in an "
                        f"SSH from= restriction")
        return out
    r = _append_authorized_key(source_host, pubkey, options=options)
    out["authorized_keys_updated"] = bool(r.get("success"))
    out["key_options"] = options
    if not out["authorized_keys_updated"]:
        out["error"] = "Failed to append authorized_keys on source: " + (r.get("stderr") or r.get("stdout") or "unknown")
        return out
    # Migration: a setup made before this restriction left the bare key line
    # behind. Removed AFTER the restricted line is in place, so there is never
    # a moment without access; harmless when there is no such line.
    _remove_authorized_key(source_host, pubkey)

    # Step 5: probe from target
    pr = probe_ssh_trust(target_host, source_host)
    out["probe_output"] = pr["output"]
    out["probe_ok"] = pr["probe_ok"]
    out["success"] = out["probe_ok"]
    if not out["probe_ok"] and not out["error"]:
        out["error"] = ("SSH probe failed. If the source sees the target under a different "
                        "address than the tool does (NAT, a second interface), the from= "
                        "restriction on the key blocks it -- register the target under the "
                        "address the source sees.")
    return out


_FROM_ADDR_RE = re.compile(r"^[A-Za-z0-9.:_-]+$")


def authorized_key_options(target_host: Dict[str, Any]) -> str:
    """The authorized_keys option prefix for the replication key, or "" when
    the target's address cannot be embedded safely."""
    addr = (target_host.get("address") or "").strip()
    if not _FROM_ADDR_RE.match(addr):
        return ""
    return f'restrict,from="{addr}"'


def probe_ssh_trust(target_host: Dict[str, Any], source_host: Dict[str, Any]) -> Dict[str, Any]:
    """Read-only check: can the target SSH into the source without a password?

    Used as the pre-flight indicator in the setup step (green/red) and as the
    final verification inside bootstrap_ssh. BatchMode ensures no interactive
    prompt; StrictHostKeyChecking makes an unknown host key a failure too.
    """
    src_addr = source_host["address"]
    src_port = int(source_host.get("port") or 22)
    src_user = source_host.get("user") or "root"
    probe = (
        f"ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 "
        f"-p {src_port} {shlex.quote(src_user + '@' + src_addr)} 'echo __PROBE_OK__'"
    )
    r = run_command(target_host, probe, timeout=20)
    combined = (r.get("stdout") or "") + (r.get("stderr") or "")
    return {
        "probe_ok": r.get("success", False) and "__PROBE_OK__" in (r.get("stdout") or ""),
        "output": combined.strip()[-500:],
    }


def create_target_dataset(host: Dict[str, Any], dataset: str) -> Dict[str, Any]:
    """Create a ZFS filesystem intended as a replication target.

    Uses ``-p`` to create parents and disables auto-snapshots via the
    ``com.sun:auto-snapshot=false`` property (same property ``zfs-auto-snapshot``
    and Proxmox honor). Idempotent: succeeds silently if the dataset already
    exists and enforces the property either way.
    """
    name = (dataset or "").strip()
    if not name or "/" not in name or name.startswith("/") or name.endswith("/"):
        return {"success": False, "error": "Invalid dataset name (expected pool/path)"}
    if not re.match(r"^[A-Za-z0-9._:/-]+$", name):
        return {"success": False, "error": "Dataset name contains invalid characters"}
    q = shlex.quote(name)
    script = (
        f"if zfs list -H -o name {q} >/dev/null 2>&1; then "
        f"  zfs set com.sun:auto-snapshot=false {q}; echo __EXISTS__; "
        f"else "
        f"  zfs create -p -o com.sun:auto-snapshot=false {q} && echo __CREATED__; "
        f"fi"
    )
    r = run_command(host, script, timeout=30)
    msg = r.get("stdout", "")
    return {
        "success": r["success"],
        "existed": "__EXISTS__" in msg,
        "created": "__CREATED__" in msg,
        "stderr": r.get("stderr", ""),
    }


def list_tagged_datasets(host: Dict[str, Any], tag: str = "bashclub:zsync") -> Dict[str, Any]:
    """List all filesystems + volumes on a host with their tag value.

    Returns ``{datasets: [{name, type, tagged, value}], tag: tag}``.
    ``value`` is ``""`` for unset (ZFS output ``-``).

    Upstream knows three values: ``all`` (dataset and children), ``subvols``
    (children only) and ``exclude``. Only ``all`` means "this dataset is
    replicated", so only ``all`` counts as tagged -- the checklist used to show
    an ``exclude`` as ticked, which is the opposite of what it says.
    """
    # Only allow a safe tag format to avoid shell-escape surprises
    if not re.match(r"^[A-Za-z0-9_.:-]+$", tag):
        return {"datasets": [], "tag": tag, "error": "invalid tag format"}
    cmd = f"zfs list -H -o name,type,{shlex.quote(tag)} -t filesystem,volume"
    r = run_command(host, cmd, timeout=20)
    if not r["success"]:
        return {"datasets": [], "tag": tag, "error": (r["stderr"] or r["stdout"] or "").strip()}
    datasets = []
    for line in r["stdout"].splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        name, dtype, value = parts[0], parts[1], parts[2]
        tagged = value == "all"
        datasets.append({
            "name": name,
            "type": dtype,
            "tagged": tagged,
            "value": "" if value == "-" else value,
        })
    return {"datasets": datasets, "tag": tag}


# Guest disk datasets: rpool/data/vm-100-disk-0, .../subvol-111-disk-0,
# .../base-9000-disk-0. The VMID is the number; only real disks count (state /
# cloudinit datasets are transient / often untagged and would cause false
# "partial" flags, so they're excluded).
_GUEST_DISK_RE = re.compile(r"(?:^|/)(?:vm|subvol|base|basevol)-(\d+)-disk-\d+$")


def replication_targets(host: Dict[str, Any]) -> List[str]:
    """The replica roots on this host: the ``target`` of every zsync config,
    placeholders left out. Datasets under them are copies of other guests."""
    out = []
    for c in list_configs(host, cache_ttl=30).get("configs") or []:
        t = (c.get("target") or "").strip().strip("/")
        if t and "/" in t and t.lower() != "pool/dataset":
            out.append(t)
    return out


def without_replicas(datasets: List[Dict[str, Any]], targets: List[str]) -> List[Dict[str, Any]]:
    """Drop the datasets that live under a replica root.

    A replica is received with ``-x bashclub:zsync``, so it never carries the
    tag -- and it is named after the SOURCE's guest. On pve1,
    ``tankhdd/repl/tank/data/vm-111-disk-0`` is another host's VM 111; counted
    next to the local ``subvol-111-disk-0`` it made the local guest look
    half-replicated ("1/2"). Only datasets outside every target are guests
    of this host.
    """
    roots = [t.strip("/") for t in (targets or []) if t]
    out = []
    for d in datasets or []:
        name = d.get("name", "") or ""
        if any(name == r or name.startswith(r + "/") for r in roots):
            continue
        out.append(d)
    return out


def guest_replication_map(datasets: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Group a list_tagged_datasets() ``datasets`` list by VMID.

    Returns ``{vmid: {total, tagged, state}}`` where ``state`` is:
      * ``none``    — no disk of the guest carries the tag
      * ``partial`` — some but not all disks are tagged (a disk would be missing
                      from the replica)
      * ``full``    — every disk is tagged
    """
    agg: Dict[str, Dict[str, int]] = {}
    for d in datasets or []:
        m = _GUEST_DISK_RE.search(d.get("name", "") or "")
        if not m:
            continue
        a = agg.setdefault(m.group(1), {"total": 0, "tagged": 0})
        a["total"] += 1
        if d.get("tagged"):
            a["tagged"] += 1
    out: Dict[str, Dict[str, Any]] = {}
    for vmid, a in agg.items():
        if a["tagged"] == 0:
            state = "none"
        elif a["tagged"] == a["total"]:
            state = "full"
        else:
            state = "partial"
        out[vmid] = {"total": a["total"], "tagged": a["tagged"], "state": state}
    return out


def guest_replication_states(datasets: List[Dict[str, Any]],
                             source_status: Optional[str] = None) -> Dict[str, Dict[str, Any]]:
    """Combine the tag map with this host's replication health as a *source*.

    ``source_status`` is the worst status the target-side monitor reports for
    this host as a replication source (``ok|warn|crit|pending|None``). A
    lagging source (warn/crit) downgrades otherwise-fully-tagged guests to
    yellow. Returns ``{vmid: {state: green|yellow|red, reason, tagged, total}}``.
    """
    lagging = source_status in ("warn", "crit")
    out: Dict[str, Dict[str, Any]] = {}
    for vmid, info in guest_replication_map(datasets).items():
        st = info["state"]
        if st == "none":
            color, reason = "red", "none"
        elif st == "partial":
            color, reason = "yellow", "partial"
        elif lagging:
            color, reason = "yellow", "lag"
        else:
            color, reason = "green", "ok"
        out[vmid] = {"state": color, "reason": reason,
                     "tagged": info["tagged"], "total": info["total"]}
    return out


def set_dataset_tags(host: Dict[str, Any], tag: str,
                     enable: List[str], disable: List[str],
                     value: str = "all") -> Dict[str, Any]:
    """Apply ``zfs set <tag>=<value>`` / ``zfs inherit <tag>`` to a list of datasets.

    The call is idempotent — running it twice is safe. Operates on filesystems
    and volumes only; invalid names are rejected client-side by the caller.
    """
    if not re.match(r"^[A-Za-z0-9_.:-]+$", tag):
        return {"success": False, "error": "invalid tag format"}
    if not re.match(r"^[A-Za-z0-9_./:@-]*$", value or ""):
        return {"success": False, "error": "invalid value format"}

    # Validate dataset names
    name_re = re.compile(r"^[A-Za-z0-9._:/-]+$")
    for lst in (enable, disable):
        for n in lst:
            if not name_re.match(n or ""):
                return {"success": False, "error": f"invalid dataset name: {n}"}

    results: List[Dict[str, Any]] = []
    all_ok = True
    for n in enable:
        cmd = f"zfs set {shlex.quote(tag)}={shlex.quote(value)} {shlex.quote(n)}"
        r = run_command(host, cmd, timeout=15)
        ok = r.get("success", False)
        if not ok:
            all_ok = False
        results.append({"dataset": n, "op": "set", "success": ok,
                        "stderr": r.get("stderr", "").strip()})
    for n in disable:
        cmd = f"zfs inherit {shlex.quote(tag)} {shlex.quote(n)}"
        r = run_command(host, cmd, timeout=15)
        ok = r.get("success", False)
        if not ok:
            all_ok = False
        results.append({"dataset": n, "op": "inherit", "success": ok,
                        "stderr": r.get("stderr", "").strip()})
    return {"success": all_ok, "results": results}


def _ere_escape(s: str) -> str:
    return re.sub(r"([.\[\]{}()*+?^$|\\])", r"\\\1", s)


# The tool's own cron line for a config, and nothing else. Field report: a
# foreign line with the same path plus another flag (``-c X.conf -d``), a
# ``X.conf.alt``, and a commented-out line all vanished because the marker
# was matched as a bare substring. This pattern needs the path to END the
# command, or to be followed only by the tool's own redirect; a commented
# line never matches. One template, two flavours: ERE for grep on the host,
# Python for the tests -- so they cannot drift.
_OWN_CRON_LINE_TEMPLATE = "^{ws}*[^#{ws}].*{ws}(/usr/bin/)?bashclub-zsync -c {path}({ws}+>>.*)?{ws}*$"


def own_cron_line_pattern(cfg_path: str, flavor: str = "ere") -> str:
    if flavor == "python":
        return _OWN_CRON_LINE_TEMPLATE.format(ws=r"\s", path=re.escape(cfg_path))
    return _OWN_CRON_LINE_TEMPLATE.format(ws="[[:space:]]", path=_ere_escape(cfg_path))


def _crontab_rewrite_script(cfg_path: str, append_b64: Optional[str] = None) -> str:
    """Shell for: read root's crontab, back it up, drop the tool's own line
    for ``cfg_path``, optionally append a new one, install.

    Fail closed: ``crontab -l`` failing for any reason other than "no crontab
    for root" aborts before anything is written. The old form piped
    ``(crontab -l || true)`` straight into the replacement -- a read error
    silently installed a crontab consisting of the one zsync line. The
    previous content is kept as ~/crontab.bak-<timestamp> when it was not
    empty.
    """
    return _crontab_rewrite_with(own_cron_line_pattern(cfg_path), append_b64)


def _crontab_rewrite_with(pattern_ere: str, append_b64: Optional[str] = None) -> str:
    """The same rewrite for any pattern of "the tool's own lines" -- used by
    the Miyagi schedule, whose lines call a wrapper instead of zsync."""
    re_b64 = base64.b64encode(pattern_ere.encode("utf-8")).decode("ascii")
    s = (
        f"RE=$(echo {shlex.quote(re_b64)} | base64 -d); "
        "TMP=$(mktemp); CUR=\"$TMP.cur\"; ERR=\"$TMP.err\"; "
        "if crontab -l > \"$CUR\" 2> \"$ERR\"; then :; "
        "elif grep -qi 'no crontab for' \"$ERR\"; then : > \"$CUR\"; "
        "else echo __CRONTAB_UNREADABLE__; cat \"$ERR\"; rm -f \"$TMP\" \"$CUR\" \"$ERR\"; exit 1; fi; "
        "if [ -s \"$CUR\" ]; then cp \"$CUR\" \"${HOME:-/root}/crontab.bak-$(date +%Y%m%d-%H%M%S)\"; fi; "
        "grep -vE -- \"$RE\" \"$CUR\" > \"$TMP\" || true; "
    )
    if append_b64:
        s += f"echo {shlex.quote(append_b64)} | base64 -d >> \"$TMP\"; printf '\\n' >> \"$TMP\"; "
    s += "crontab \"$TMP\"; rm -f \"$TMP\" \"$CUR\" \"$ERR\"; "
    return s


def _cron_marker(cfg_path: str) -> str:
    """Stable, grep-able marker that uniquely identifies a zsync cron line for
    a specific config file. Used to find/replace/remove the entry without
    touching unrelated user cron jobs."""
    return f"{BINARY_NAME} -c {cfg_path}"


# Common cron presets surfaced to the UI. ``label`` is i18n-key; ``schedule``
# is a literal cron expression. The bashclub default is "20 0-22 * * *"
# (twenty past every hour, leaving the 23:00 slot free for housekeeping).
CRON_PRESETS = [
    {"id": "bashclub_default", "label": "repl_cron_preset_default", "schedule": "20 0-22 * * *"},
    {"id": "every_15min",      "label": "repl_cron_preset_15min",   "schedule": "*/15 * * * *"},
    {"id": "every_30min",      "label": "repl_cron_preset_30min",   "schedule": "*/30 * * * *"},
    {"id": "hourly",           "label": "repl_cron_preset_hourly",  "schedule": "0 * * * *"},
    {"id": "every_2h",         "label": "repl_cron_preset_2h",      "schedule": "0 */2 * * *"},
    {"id": "every_6h",         "label": "repl_cron_preset_6h",      "schedule": "0 */6 * * *"},
    {"id": "daily_0300",       "label": "repl_cron_preset_daily",   "schedule": "0 3 * * *"},
]

# Cron expression: 5 fields of *, digits, /, -, ,. Reject anything else to
# avoid command injection through the schedule.
_CRON_RE = re.compile(r"^[\s\d\*/,\-]+$")


def _validate_cron(schedule: str) -> bool:
    schedule = (schedule or "").strip()
    if not _CRON_RE.match(schedule):
        return False
    fields = schedule.split()
    return len(fields) == 5


_CROND_PATH_RE = re.compile(r"^/etc/cron\.d/[A-Za-z0-9._-]+$")


def _find_zsync_cron_lines(host: Dict[str, Any], cfg_path: str) -> List[Dict[str, Any]]:
    """Every cron line that runs bashclub-zsync with ``cfg_path`` -- in root's
    crontab AND in /etc/cron.d, where upstream's documentation puts it (with
    a sixth, user field). Returns ``[{where, schedule, user, command, raw}]``;
    ``where`` is ``"crontab"`` or the cron.d file's path."""
    marker = _cron_marker(cfg_path)
    cmd = ("echo __CRONTAB__; crontab -l 2>/dev/null; "
           "for f in /etc/cron.d/*; do [ -f \"$f\" ] || continue; "
           "echo \"__CROND__ $f\"; cat \"$f\"; done 2>/dev/null")
    r = run_command(host, cmd, timeout=15)
    found: List[Dict[str, Any]] = []
    where = "crontab"
    for line in (r.get("stdout") or "").splitlines():
        if line == "__CRONTAB__":
            where = "crontab"
            continue
        if line.startswith("__CROND__ "):
            where = line[len("__CROND__ "):].strip()
            continue
        s = line.strip()
        if not s or s.startswith("#") or marker not in s:
            continue
        if where == "crontab":
            parts = s.split(None, 5)
            if len(parts) >= 6:
                found.append({"where": where, "schedule": " ".join(parts[:5]),
                              "user": "", "command": parts[5], "raw": s})
        else:
            parts = s.split(None, 6)
            if len(parts) >= 7:
                found.append({"where": where, "schedule": " ".join(parts[:5]),
                              "user": parts[5], "command": parts[6], "raw": s})
    return found


def _remove_cron_line(host: Dict[str, Any], where: str, cfg_path: str) -> Dict[str, Any]:
    """Drop the line(s) running zsync with ``cfg_path`` from root's crontab or
    from one /etc/cron.d file. The cron.d file is rewritten in place (``cat >``
    into the existing inode) so its ownership and mode survive -- cron ignores
    a file that is group-writable or not root-owned."""
    if where == "crontab":
        cmd = "set -e; " + _crontab_rewrite_script(cfg_path) + "echo __OK__"
    else:
        if not _CROND_PATH_RE.match(where or ""):
            return {"success": False, "stderr": "invalid cron.d path"}
        re_b64 = base64.b64encode(own_cron_line_pattern(cfg_path).encode("utf-8")).decode("ascii")
        cmd = (f"RE=$(echo {shlex.quote(re_b64)} | base64 -d); F={shlex.quote(where)}; TMP=$(mktemp); "
               f"cp \"$F\" \"$F.bak-$(date +%Y%m%d-%H%M%S)\"; "
               f"grep -vE -- \"$RE\" \"$F\" > \"$TMP\" || true; cat \"$TMP\" > \"$F\" && rm -f \"$TMP\" && echo __OK__")
    r = run_command(host, cmd, timeout=15)
    ok = "__OK__" in (r.get("stdout") or "")
    return {"success": ok, "stderr": "" if ok else (r.get("stderr") or r.get("stdout") or "")}


def import_config_preview(host: Dict[str, Any], path: str) -> Dict[str, Any]:
    """What importing ``path`` would do -- read-only.

    A config that grew outside the tool (upstream's default zsync.conf, or a
    hand-named file) is invisible to the wizard: it reads only
    <source-ip>.conf, and its cron marker names that path too. Import moves
    the pair into that convention. This shows the move before it happens.
    """
    try:
        path = _validate_conf_path(path)
    except ValueError as e:
        return {"success": False, "error": str(e)}
    cfg = read_config_path(host, path)
    if not cfg.get("exists"):
        return {"success": False, "error": f"{path} not found or empty"}
    values = dict(cfg["values"])
    source = (values.get("source") or "").strip()
    if not _extract_ip(source):
        return {"success": False, "error": "config has no 'source' -- it relies on zsync's local "
                                           "mode, which upstream removed after 1.0.19. Set "
                                           "source=root@<this host's address> in the file, "
                                           "run it once, then import"}
    canonical = config_path_for(source)
    if canonical == path:
        return {"success": False, "error": "already at the tool's path; open it instead"}
    ex = run_command(host, f"[ -e {shlex.quote(canonical)} ] && echo __YES__ || echo __NO__", timeout=10)
    return {
        "success": True,
        "path": path,
        "canonical_path": canonical,
        "canonical_exists": "__YES__" in (ex.get("stdout") or ""),
        "source": source,
        "source_user": source.split("@", 1)[0] if "@" in source else "root",
        "target": (values.get("target") or "").strip(),
        "values": values,
        "cron": _find_zsync_cron_lines(host, path),
    }


def import_config(host: Dict[str, Any], path: str, adopt_cron: bool = True) -> Dict[str, Any]:
    """Move a foreign config into the tool's convention.

    Order is deliberate: write the new file, then move the cron, then park
    the old file. If anything stops in the middle, both files exist and no
    schedule has been lost. The old file is renamed, not deleted -- with a
    suffix that is not ``.conf``, so the scanner stops listing it.
    """
    pv = import_config_preview(host, path)
    if not pv.get("success"):
        return pv
    if pv["canonical_exists"]:
        return {"success": False, "error_code": "exists",
                "error": f"{pv['canonical_path']} already exists -- refusing to overwrite it"}
    steps: List[Dict[str, Any]] = []
    w = write_config(host, pv["values"], source=pv["source"])
    steps.append({"step": "write_config", "success": bool(w.get("success")),
                  "detail": w.get("stderr") or pv["canonical_path"]})
    if not w.get("success"):
        return {"success": False, "steps": steps,
                "error": "writing the new config failed: " + (w.get("stderr") or "unknown error")}

    cron = "skipped"
    if adopt_cron:
        if len(pv["cron"]) == 1:
            c = pv["cron"][0]
            s = set_cron(host, c["schedule"], source=pv["source"])
            steps.append({"step": "set_cron", "success": bool(s.get("success")), "detail": c["schedule"]})
            if s.get("success"):
                rm = _remove_cron_line(host, c["where"], path)
                steps.append({"step": "remove_old_cron", "success": bool(rm.get("success")), "detail": c["raw"]})
                cron = "adopted" if rm.get("success") else "adopted_old_kept"
            else:
                cron = "failed"
        elif len(pv["cron"]) > 1:
            cron = "ambiguous"        # two schedules for one file: a human decides
        else:
            cron = "none"

    mv = run_command(host,
                     f"P={shlex.quote(path)}; N=\"$P.imported-$(date +%Y%m%d%H%M%S)\"; "
                     f"mv \"$P\" \"$N\" && echo \"__PARKED__ $N\"", timeout=10)
    parked = ""
    for ln in (mv.get("stdout") or "").splitlines():
        if ln.startswith("__PARKED__ "):
            parked = ln[len("__PARKED__ "):].strip()
    steps.append({"step": "park_old_config", "success": bool(parked), "detail": parked})
    return {"success": True, "config_path": pv["canonical_path"], "parked": parked,
            "cron": cron, "cron_lines": pv["cron"], "steps": steps}


def get_cron(host: Dict[str, Any], source: Optional[str] = None) -> Dict[str, Any]:
    """Read root's crontab and return the current zsync entry (if any) for
    the per-source config file."""
    cfg_path = config_path_for(source)
    marker = _cron_marker(cfg_path)
    r = run_command(host, "crontab -l 2>/dev/null", timeout=10)
    raw = r.get("stdout", "") or ""
    entry = None
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if marker in stripped:
            # Split off the schedule (first 5 whitespace-separated fields)
            parts = stripped.split(None, 5)
            if len(parts) >= 6:
                entry = {
                    "schedule": " ".join(parts[:5]),
                    "command": parts[5],
                    "raw": stripped,
                }
            break
    return {"installed": entry is not None, "entry": entry,
            "config_path": cfg_path, "presets": CRON_PRESETS}


def set_cron(host: Dict[str, Any], schedule: str,
             source: Optional[str] = None,
             log_path: str = LOG_PATH) -> Dict[str, Any]:
    """Install or replace the zsync cron entry for the per-source config.

    Idempotent: existing zsync lines for this config are removed first, then
    the new one is appended. All other cron lines are preserved verbatim.
    """
    cfg_path = config_path_for(source)
    if not _validate_cron(schedule):
        return {"success": False, "error": "invalid cron schedule (expected 5 fields, digits / * - , /)"}
    if not re.match(r"^[A-Za-z0-9._/-]+$", log_path or ""):
        return {"success": False, "error": "invalid log path"}
    # The cron line appends zsync's output as root to this file. Bound to
    # the log directory, no "..": otherwise it is an append to any file,
    # /root/.ssh/authorized_keys included.
    import posixpath
    norm = posixpath.normpath(log_path)
    if norm != log_path or not norm.startswith(LOG_DIR + "/") or norm == LOG_DIR + "/":
        return {"success": False, "error": f"log path must be a file under {LOG_DIR}"}

    marker = _cron_marker(cfg_path)
    new_line = f"{schedule.strip()} {BINARY_NAME} -c {cfg_path} >> {log_path} 2>&1"
    # Build a small awk filter that drops existing zsync lines for THIS config
    # but keeps everything else. Then append the new line.
    if not source:
        return {"success": False, "error": "source required -- the tool does not schedule "
                                           "the legacy /etc/bashclub/zsync.conf"}
    appended = base64.b64encode(new_line.encode("utf-8")).decode("ascii")
    # cron requires a trailing newline on the last line ("missing newline
    # before EOF" otherwise); base64 -d writes none, so one is appended. The
    # explicit reload afterwards covers Debian's cron, cronie and systemd-cron.
    log_dir = os.path.dirname(log_path)
    script = (
        "set -e; "
        # ensure the log directory exists (upstream: /var/log/bashclub-zsync)
        + (f"mkdir -p {shlex.quote(log_dir)}; " if log_dir and log_dir != "/var/log" else "")
        + _crontab_rewrite_script(cfg_path, appended)
        + _cron_reload_snippet() +
        "echo __OK__"
    )
    r = run_command(host, script, timeout=15)
    ok = r.get("success", False) and "__OK__" in (r.get("stdout") or "")
    return {"success": ok, "schedule": schedule.strip(), "command": new_line,
            "config_path": cfg_path,
            "stderr": r.get("stderr", "")}


def remove_cron(host: Dict[str, Any], source: Optional[str] = None) -> Dict[str, Any]:
    """Remove the zsync cron entry for the given config file."""
    if not source:
        return {"success": False, "error": "source required"}
    cfg_path = config_path_for(source)
    script = ("set -e; " + _crontab_rewrite_script(cfg_path)
              + _cron_reload_snippet() + "echo __OK__")
    r = run_command(host, script, timeout=15)
    ok = r.get("success", False) and "__OK__" in (r.get("stdout") or "")
    return {"success": ok, "stderr": r.get("stderr", "")}


def _cron_reload_snippet() -> str:
    """Return a shell snippet that reloads whichever cron implementation is
    active. All branches are best-effort — never fail the outer command."""
    return (
        "if command -v systemctl >/dev/null 2>&1; then "
        "  systemctl reload cron 2>/dev/null || "
        "  systemctl reload crond 2>/dev/null || "
        "  systemctl reload-or-restart cron 2>/dev/null || true; "
        "elif command -v service >/dev/null 2>&1; then "
        "  service cron reload 2>/dev/null || service cron restart 2>/dev/null || true; "
        "fi; "
    )


def checkzfs_replica_filter(target: str) -> str:
    """Regex for --replicafilter: local datasets under the pair's target."""
    return "^" + re.escape(target) + "/"


def checkzfs_source_filter(target: str) -> str:
    """Regex for --filter on a same-host pair: any host, dataset not under target."""
    return "^[^#]*#(?!" + re.escape(target) + "/)"


def run_checkzfs(host: Dict[str, Any], source: str) -> Dict[str, Any]:
    """Run ``checkzfs --source <ip> --columns +message`` on the given (target)
    host and parse the box-drawing table output into structured rows.

    Returns ``{success, raw, rows: [{status, source, replica, snapshot, age,
    count, message}], summary: {ok, warn, crit}}``.
    """
    ip = _extract_ip(source)
    if not ip or not re.match(r"^[A-Za-z0-9._:-]+$", ip):
        return {"success": False, "error": "invalid source", "raw": "", "rows": []}
    # checkzfs pairs snapshots by GUID. On a same-host pair the same dataset
    # is seen twice -- via SSH as a source and locally -- with identical
    # GUIDs, so every dataset became a replica of itself and the panel filled
    # with false WARN/CRIT about auto-snapshot on "replication partners".
    #
    # The two filters see DIFFERENT strings (checkzfs.py, verbatim):
    #   --filter        searches _dsname = "{remote}#{dataset}"  (always a "#")
    #   --replicafilter searches dataset_name, which is "{remote}#{dataset}"
    #                   for a remote and the BARE "{dataset}" when remote is
    #                   empty -- i.e. for every local dataset.
    # Replicas of a pair are local to the host running checkzfs and live under
    # its target, so the bare anchored form "^<target>/" finds exactly them
    # and, as a side effect, never matches the "<ip>#..." copies seen over
    # SSH. The first version of this anchored on "^#<target>/", which matches
    # nothing local at all and reported every pair as having no replica.
    #
    # On a same-host pair the target subtree is additionally kept out of the
    # SOURCE set, or the replicas would show up a second time, via SSH, as
    # sources of themselves.
    filters = ""
    target = ((read_config(host, source).get("values") or {}).get("target") or "").strip()
    if target and re.match(r"^[A-Za-z0-9][A-Za-z0-9_./:-]*$", target):
        filters += f" --replicafilter {shlex.quote(checkzfs_replica_filter(target))}"
        if _is_same_host(host, ip):
            filters += f" --filter {shlex.quote(checkzfs_source_filter(target))}"
    # ``--no-color`` would be ideal but isn't supported by every checkzfs
    # version. We force ``TERM=dumb`` and additionally strip ANSI escapes
    # below, which covers both cases.
    cmd = (f"TERM=dumb {CHECKZFS_BINARY} --source {shlex.quote(ip)}{filters} "
           f"--columns +message 2>&1")
    r = run_command(host, cmd, timeout=120)
    raw = r.get("stdout", "") or ""
    # Strip ANSI escape sequences (CSI ... letter) and lone ESC chars.
    ansi_re = re.compile(r"\x1b\[[0-9;]*[A-Za-z]|\x1b")
    raw_clean = ansi_re.sub("", raw)
    rows: List[Dict[str, Any]] = []
    summary = {"ok": 0, "warn": 0, "crit": 0, "other": 0}
    sep = "║"  # box-drawing column separator
    for line in raw_clean.splitlines():
        if sep not in line:
            continue
        parts = [p.strip() for p in line.split(sep)]
        # Header row: starts with "status"
        if parts and parts[0].lower().startswith("status"):
            continue
        # Need at least: status, source, replica, snapshot, age, count, message
        if len(parts) < 7:
            continue
        status = parts[0].lower()
        if status in summary:
            summary[status] += 1
        else:
            summary["other"] += 1
        replica = parts[2]
        rows.append({
            "status": status,
            "source": parts[1],
            "replica": "" if replica in ("", "—", "-") else replica,
            "snapshot": parts[3],
            "age": parts[4],
            "count": parts[5],
            "message": parts[6],
        })
    return {
        "success": r.get("success", False),
        "raw": raw[-8000:],  # cap
        "rows": rows,
        "summary": summary,
    }


def tail_log(host: Dict[str, Any], lines: int = 200) -> Dict[str, Any]:
    lines = max(1, min(int(lines), 5000))
    r = run_command(host, _tail_log_cmd(lines), timeout=15)
    return {
        "success": r["success"],
        "content": r["stdout"] if r["success"] else "",
        "present": bool(r["success"] and r["stdout"]),
    }

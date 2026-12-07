"""Miyagi(c) on the backup host: set it up, run it, keep it current.

Miyagi is the backup workflow by sysops (https://sysops.de): a backup server
that is off most of the day wakes, pulls the ZFS replicas with bashclub-zsync,
has the source back itself up to a Proxmox Backup Server, runs the weekly
maintenance and shuts down again. The name is theirs and so is the script --
this tool does not ship it. It fetches it on the backup host from the upstream
repository and takes over the handwork around it: the config file, the
schedule, the manual run, the log, the update. What a run left behind on the
source is read by :mod:`app.backup_cycle`.

Three things shape the code:

* **The config file is executed.** The script ``source``s it as root. So a
  value is never written because it "looks fine": every key has its own
  validator over a closed character set, values go between single quotes, and
  the file must pass ``bash -n`` on the host before it replaces the old one.
* **The tool never talks to the PBS.** Whatever needs the backup server is
  done by the backup host; the tool only asks the backup host to try.
* **Secrets stay where they are.** ``PBS_PASSWORD`` is neither returned nor
  rewritten; the line is carried over verbatim, and no API answer contains
  the raw file.
"""

import base64
import json
import logging
import os
import re
import shlex
import threading
import time
from typing import Any, Dict, List, Optional

from app.ssh_manager import load_hosts, run_command
from app.tasks import start_or_join

log = logging.getLogger(__name__)

# bashclub's published repository. A newer line of the script (v3, with a
# result line per guest and a maintenance status) lives elsewhere and can be
# chosen with MIYAGI_REPO_URL; the config written here satisfies both.
REPO_URL_DEFAULT = "https://github.com/bashclub/miyagi-backup.git"
REPO_BRANCH = "main"
INSTALL_DIR = "/opt/miyagi-backup"
SCRIPT = INSTALL_DIR + "/miyagi-backup.sh"
CONFIG_DIR = "/etc/miyagi-backup"
SYMLINK = "/usr/local/bin/miyagi-backup"
LOG_PATH = "/var/log/miyagi-backup.log"
WRAPPER = "/usr/local/sbin/miyagi-alle-quellen.sh"
WRAPPER_LOG = "/var/log/miyagi-cron.log"
WRAPPER_LOCK = "/run/lock/miyagi-alle-quellen.lock"
HOOK_STAGES = ("pre-shutdown", "post-update", "post-backup")

DATA_DIR = "/app/data"
PAIRS_FILE = os.path.join(DATA_DIR, "miyagi_pairs.json")

SECRET_KEYS = ("PBS_PASSWORD",)
# Managed by the schedule step, not by the per-source form: only the last
# config of a run may shut the host down.
SCHEDULE_KEYS = ("SHUTDOWN",)

_pairs_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Where the script comes from
# ---------------------------------------------------------------------------

_REPO_RE = re.compile(r"https://[A-Za-z0-9.\-]+(?::\d{1,5})?(?:/[A-Za-z0-9._\-]+)+")


def repo_url() -> str:
    """The upstream repository. ``MIYAGI_REPO_URL`` may point elsewhere, but
    only at an https URL made of plain path characters -- it ends up on a
    command line run as root."""
    url = (os.environ.get("MIYAGI_REPO_URL") or "").strip()
    if not url:
        return REPO_URL_DEFAULT
    if not _REPO_RE.fullmatch(url):
        log.warning("MIYAGI_REPO_URL ignored: not a plain https URL")
        return REPO_URL_DEFAULT
    return url


# ---------------------------------------------------------------------------
# The config file
# ---------------------------------------------------------------------------

_YN = re.compile(r"yes|no")
_ADDR = re.compile(r"[A-Za-z0-9][A-Za-z0-9.:_\-]{0,252}")
_PORT = re.compile(r"[1-9]\d{0,4}")
_USER = re.compile(r"[a-z_][a-z0-9_\-]{0,31}")
_DATASET = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:\-]*(?:/[A-Za-z0-9][A-Za-z0-9._:\-]*)+")
_TAG = re.compile(r"[a-z0-9][a-z0-9._\-]*:[a-z0-9._:\-]+")
_INT = re.compile(r"[1-9]\d{0,3}")
_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._\-]{0,63}")
_FILTER = re.compile(r"[A-Za-z0-9_.\-]+(?:[|,][A-Za-z0-9_.\-]+)*")
_DAY = re.compile(r"[1-7]")
_STORE = re.compile(r"[A-Za-z][A-Za-z0-9._\-]{0,99}")
_IDS = re.compile(r"\d{1,9}(?:,\d{1,9})*")
_BWLIMIT = re.compile(r"[1-9]\d{0,8}")
_IONICE = re.compile(r"[0-8]")
_DS_OR_NONE = re.compile(r"none|[A-Za-z0-9][A-Za-z0-9._:\-]*(?:/[A-Za-z0-9][A-Za-z0-9._:\-]*)*")
_NAMESPACE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_\-]*(?:/[A-Za-z0-9_][A-Za-z0-9_\-]*)*")

# key -> (validator, default, may be empty). Order is the order new files get.
FIELDS = {
    "UPDATES": (_YN, "no", False),
    "SHUTDOWN": (_YN, "no", False),
    "DYNROUTE": (_YN, "no", False),
    "DDNS_GATEWAY": (_ADDR, "", True),
    "DDNS_SERVER": (_ADDR, "", True),
    "REBOOT": (_YN, "no", False),
    "SOURCEPORT": (_PORT, "22", False),
    "SOURCEHOST": (_ADDR, "", False),
    "SOURCEUSER": (_USER, "root", False),
    # Required (non-empty) by the published script, used by neither line of
    # it any more: what is replicated is decided by the ZFS tag.
    "ZFSROOT": (_DS_OR_NONE, "none", False),
    "ZFSSECOND": (_DS_OR_NONE, "none", False),
    "ZFSTRGT": (_DATASET, "", False),
    "ZSYNC": (_YN, "yes", False),
    "ZPUSHTAG": (_TAG, "bashclub:zsync", False),
    "ZPUSHMINKEEP": (_INT, "3", False),
    "ZPUSHKEEP": (_INT, "14", False),
    "ZPUSHLABEL": (_LABEL, "zsync", False),
    "ZPUSHFILTER": (_FILTER, "hourly|daily|weekly|monthly", True),
    "BACKUPSERVER": (_YN, "no", False),
    "MAINTDAY": (_DAY, "7", False),
    "PBSHOST": (_ADDR, "", False),
    "PBSPORT": (_PORT, "22", False),
    "PBSUSER": (_USER, "root", False),
    "BACKUPSTORE": (_STORE, "backup", False),
    "BACKUPSTOREPBS": (_STORE, "backup", False),
    "PBS_NAMESPACE": (_NAMESPACE, "none", False),
    "BACKUPEXCLUDE": (_IDS, "99999", False),
    "REPLEXCLUDE": (_IDS, "99999", False),
    "FLEECING_STORAGE": (_STORE, "", True),
    "VZDUMP_BWLIMIT": (_BWLIMIT, "", True),
    "VZDUMP_IONICE": (_IONICE, "", True),
}
# Keys the form may set. SHUTDOWN belongs to the schedule.
FORM_KEYS = tuple(k for k in FIELDS if k not in SCHEDULE_KEYS)

_ASSIGN_RE = re.compile(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)")
_COMMENTED_RE = re.compile(r"\s*#\s*([A-Z][A-Z0-9_]*)=.*")
_SQ_RE = re.compile(r"'([^']*)'(\s+#.*|\s*)")
_DQ_RE = re.compile(r'"([^"\\`]*)"(\s+#.*|\s*)')
_BARE_RE = re.compile(r"([A-Za-z0-9._:/@,|+\-]*)(\s+#.*|\s*)")


def _split_value(rest: str):
    """The right-hand side of an assignment to ``(value, comment)``, or None
    when it is anything but one plain literal -- command substitution, a
    variable, concatenation. Such a line is somebody's handwork and is left
    exactly as it is."""
    m = _SQ_RE.fullmatch(rest)
    if m:
        return m.group(1), m.group(2)
    m = _DQ_RE.fullmatch(rest)
    if m:
        if "$" in m.group(1):
            return None
        return m.group(1), m.group(2)
    m = _BARE_RE.fullmatch(rest)
    if m:
        return m.group(1), m.group(2)
    return None


def parse_config(text: str) -> Dict[str, Any]:
    """A Miyagi config to ``{values, foreign, extra, secret_set, lines}``.

    values      known keys with a plain literal value (the last assignment
                wins, as in the shell)
    foreign     known keys whose value is not a plain literal; shown as set
                by hand and never rewritten
    extra       names of keys this tool does not know (kept verbatim)
    secret_set  whether a secret is present -- its value never leaves here
    """
    values: Dict[str, str] = {}
    foreign: List[str] = []
    extra: List[str] = []
    secret_set = False
    lines = []
    for raw in (text or "").splitlines():
        entry = {"raw": raw, "key": None, "commented": None}
        m = _ASSIGN_RE.fullmatch(raw)
        if m:
            key, rest = m.group(1), m.group(2)
            entry["key"] = key
            if key in SECRET_KEYS:
                secret_set = secret_set or bool(rest.strip().strip("'\""))
            elif key in FIELDS:
                parsed = _split_value(rest)
                if parsed is None:
                    # The one reference upstream's example itself uses.
                    if key == "REPLEXCLUDE" and rest.split("#")[0].strip().strip('"') == "$BACKUPEXCLUDE":
                        values[key] = values.get("BACKUPEXCLUDE", "")
                        entry["comment"] = ("#" + rest.split("#", 1)[1]) if "#" in rest else ""
                    else:
                        if key not in foreign:
                            foreign.append(key)
                        values.pop(key, None)
                else:
                    values[key] = parsed[0]
                    entry["comment"] = parsed[1].strip()
                    if key in foreign:
                        foreign.remove(key)
            elif key not in extra:
                extra.append(key)
        else:
            c = _COMMENTED_RE.fullmatch(raw)
            if c:
                entry["commented"] = c.group(1)
        lines.append(entry)
    return {"values": values, "foreign": foreign, "extra": extra,
            "secret_set": secret_set, "lines": lines}


def validate_values(values: Dict[str, Any], keys=FORM_KEYS) -> Dict[str, str]:
    """Clean values for ``keys``, or ValueError naming the offending key.

    Every validator is a full match over a closed character set: no quote, no
    ``$``, no backtick, no whitespace, no line break can pass, whatever the
    key. That -- not the quoting -- is what keeps the file safe to source.
    """
    clean: Dict[str, str] = {}
    values = dict(values or {})
    if "PBSHOST" in keys and values.get("BACKUPSERVER") == "no" and not values.get("PBSHOST"):
        # The script lists PBSHOST among its required variables even for a
        # run that never contacts a backup server.
        values["PBSHOST"] = "none"
    if "DDNS_GATEWAY" in keys and values.get("DYNROUTE", "no") != "yes" and not values.get("DDNS_GATEWAY"):
        # The published script requires a DDNS_GATEWAY even without DYNROUTE.
        values["DDNS_GATEWAY"] = "none"
    for key in keys:
        validator, default, may_be_empty = FIELDS[key]
        raw = values.get(key, default)
        val = "" if raw is None else str(raw)
        if val == "":
            if may_be_empty:
                clean[key] = ""
                continue
            if default == "":
                raise ValueError(f"{key} is required")
            val = default
        if not validator.fullmatch(val):
            raise ValueError(f"{key} has an invalid value")
        clean[key] = val
    for key in ("SOURCEPORT", "PBSPORT"):
        if key in clean and not 1 <= int(clean[key]) <= 65535:
            raise ValueError(f"{key} has an invalid value")
    if clean.get("DYNROUTE") == "yes" and (clean.get("DDNS_GATEWAY") in ("", "none")
                                           or not clean.get("DDNS_SERVER")):
        raise ValueError("DYNROUTE needs DDNS_GATEWAY and DDNS_SERVER")
    if clean.get("ZSYNC") == "no" and clean.get("BACKUPSERVER") == "no":
        raise ValueError("ZSYNC and BACKUPSERVER are both off: the run would do nothing")
    return clean


def _line(key: str, value: str, comment: str = "") -> str:
    return f"{key}='{value}'" + (f"  {comment}" if comment.startswith("#") else "")


def serialize_config(clean: Dict[str, str], existing: Optional[Dict[str, Any]] = None) -> str:
    """The config text: existing lines kept in place, managed keys replaced.

    A key that only exists as a commented template line (``#FLEECING_STORAGE=''``
    in upstream's example) takes that line's place when it gets a value; a new
    key goes to the end. Foreign and unknown lines, comments and the secret are
    carried over untouched.
    """
    existing = existing or {"lines": [], "foreign": []}
    foreign = set(existing.get("foreign") or [])
    todo = {k: v for k, v in clean.items() if k not in foreign}
    out: List[str] = []
    seen = set()
    for entry in existing.get("lines") or []:
        key = entry.get("key")
        if key in todo:
            out.append(_line(key, todo[key], entry.get("comment") or ""))
            seen.add(key)
        elif (entry.get("commented") in todo and entry["commented"] not in seen
              and todo[entry["commented"]] != ""
              and not any(e.get("key") == entry["commented"] for e in existing["lines"])):
            out.append(_line(entry["commented"], todo[entry["commented"]]))
            seen.add(entry["commented"])
        else:
            out.append(entry["raw"])
    rest = [k for k in FIELDS if k in todo and k not in seen]
    if rest and not existing.get("lines"):
        out.append("# Miyagi(c) by sysops -- https://sysops.de")
        out.append("# Written by PVE ZFS Tool. Values are plain literals in single quotes.")
    for key in rest:
        if todo[key] == "" and FIELDS[key][2] and existing.get("lines"):
            continue                              # an empty optional adds no line
        out.append(_line(key, todo[key]))
    return "\n".join(out) + "\n"


_NAME_RE = re.compile(r"[A-Za-z0-9._\-]+")


def config_name_for(source_address: str) -> str:
    name = re.sub(r"[^A-Za-z0-9._\-]", "_", (source_address or "").strip())
    if not name or name.startswith(".") or not _NAME_RE.fullmatch(name):
        raise ValueError("invalid source address")
    return name


def config_path_for(source_address: str) -> str:
    return f"{CONFIG_DIR}/{config_name_for(source_address)}.conf"


_CONF_PATH_RE = re.compile(re.escape(CONFIG_DIR) + r"/[A-Za-z0-9._\-]+\.conf")


def _valid_conf_path(path: str) -> str:
    path = (path or "").strip()
    if not _CONF_PATH_RE.fullmatch(path) or ".." in path:
        raise ValueError(f"config path must be {CONFIG_DIR}/<name>.conf")
    return path


def _public(parsed: Dict[str, Any], exists: bool, path: str) -> Dict[str, Any]:
    """What may leave the server: no raw text, no secret value."""
    values = {k: parsed["values"].get(k, FIELDS[k][1]) for k in FIELDS
              if k not in parsed["foreign"]}
    return {"exists": exists, "config_path": path, "values": values,
            "foreign": parsed["foreign"], "extra": parsed["extra"],
            "secret_set": parsed["secret_set"]}


def _read_raw(host: Dict[str, Any], path: str) -> Optional[str]:
    r = run_command(host, f"cat {shlex.quote(path)} 2>/dev/null", timeout=15)
    if not r.get("success") or not r.get("stdout"):
        return None
    return r["stdout"]


def read_config(host: Dict[str, Any], source_address: str) -> Dict[str, Any]:
    path = config_path_for(source_address)
    raw = _read_raw(host, path)
    return _public(parse_config(raw or ""), raw is not None, path)


def _write_script(path: str, text: str) -> str:
    b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    q = shlex.quote(path)
    return (
        "set -e; umask 077; "
        f"mkdir -p {shlex.quote(CONFIG_DIR)}; "
        f"T=$(mktemp {shlex.quote(CONFIG_DIR)}/.conf.XXXXXX); trap 'rm -f \"$T\"' EXIT; "
        f"echo {shlex.quote(b64)} | base64 -d > \"$T\"; "
        "if ! bash -n \"$T\"; then echo __MIYAGI_SYNTAX__; exit 4; fi; "
        f"if [ -f {q} ]; then cp -p {q} {q}.bak-$(date +%Y%m%d-%H%M%S); fi; "
        f"chmod 600 \"$T\"; mv \"$T\" {q}; trap - EXIT; echo __MIYAGI_CONF_WRITTEN__"
    )


def write_config(host: Dict[str, Any], source_address: str,
                 values: Dict[str, Any]) -> Dict[str, Any]:
    """Validate and write the config for one source. SOURCEHOST is the source
    the file is named after; SHUTDOWN keeps what the schedule step set."""
    if (source_address or "").strip() == (host.get("address") or "").strip():
        raise ValueError("backup host and source are the same machine")
    path = config_path_for(source_address)
    values = dict(values or {})
    values["SOURCEHOST"] = source_address.strip()
    validate_values(values)          # refuse bad input before the host is touched at all
    raw = _read_raw(host, path)
    existing = parse_config(raw or "")
    # A key the caller did not send keeps what the file has, rather than
    # falling back to the default.
    for key, val in existing["values"].items():
        values.setdefault(key, val)
    clean = validate_values(values)
    clean["SHUTDOWN"] = existing["values"].get("SHUTDOWN") if \
        _YN.fullmatch(existing["values"].get("SHUTDOWN") or "") else "no"
    text = serialize_config(clean, existing if raw is not None else None)
    r = run_command(host, _write_script(path, text), timeout=30)
    out = r.get("stdout") or ""
    if "__MIYAGI_SYNTAX__" in out:
        return {"success": False, "error": "the file did not pass bash -n and was not written",
                "detail": (r.get("stderr") or "").strip()[:300]}
    ok = bool(r.get("success")) and "__MIYAGI_CONF_WRITTEN__" in out
    res = {"success": ok, "config_path": path,
           "error": "" if ok else ((r.get("stderr") or out).strip().splitlines() or ["write failed"])[-1][:300]}
    if ok:
        res.update(_public(parse_config(text), True, path))
    return res


def _set_key(host: Dict[str, Any], path: str, key: str, value: str) -> Dict[str, Any]:
    """Rewrite one managed key in an existing config (used by the schedule)."""
    path = _valid_conf_path(path)
    clean = validate_values({key: value}, keys=(key,))
    raw = _read_raw(host, path)
    if raw is None:
        return {"success": False, "error": f"{path} not found"}
    existing = parse_config(raw)
    if key in existing["foreign"]:
        return {"success": False, "error": f"{key} in {path} is set by hand and is not rewritten"}
    if existing["values"].get(key) == clean[key]:
        return {"success": True, "unchanged": True}
    r = run_command(host, _write_script(path, serialize_config(clean, existing)), timeout=30)
    ok = bool(r.get("success")) and "__MIYAGI_CONF_WRITTEN__" in (r.get("stdout") or "")
    return {"success": ok, "error": "" if ok else (r.get("stderr") or "write failed").strip()[:300]}


# ---------------------------------------------------------------------------
# Status of a backup host
# ---------------------------------------------------------------------------

_STATUS = r"""
D=__DIR__; C=__CONF__
echo "@@HOSTNAME $(hostname -s 2>/dev/null)"
if [ -f "$D/miyagi-backup.sh" ]; then echo "@@SCRIPT yes"; else echo "@@SCRIPT no"; fi
if [ -d "$D/.git" ]; then
  echo "@@COMMIT $(git -C "$D" rev-parse --short HEAD 2>/dev/null) $(git -C "$D" log -1 --format=%cI 2>/dev/null)"
  echo "@@REMOTE $(git -C "$D" config --get remote.origin.url 2>/dev/null)"
fi
for b in git bashclub-zsync checkzfs ethtool flock; do
  command -v "$b" >/dev/null 2>&1 && echo "@@BIN $b"
done
[ -f /root/.ssh/id_ed25519.pub ] && echo "@@PUBKEY $(cat /root/.ssh/id_ed25519.pub)"
for f in "$C"/*.conf; do [ -f "$f" ] && echo "@@CONF $f"; done
for s in __STAGES__; do
  for h in "$D/hooks.d/$s"/*.sh; do [ -f "$h" ] && echo "@@HOOKAVAIL $s $(basename "$h")"; done
  for h in "$C/hooks.d/$s"/*.sh; do
    [ -f "$h" ] || continue
    if [ -x "$h" ]; then echo "@@HOOK $s on $(basename "$h")"; else echo "@@HOOK $s off $(basename "$h")"; fi
  done
done
if [ -f __WRAPPER__ ]; then
  echo "@@WRAPPER yes"
  grep -E "^#@order " __WRAPPER__ 2>/dev/null | sed 's/^#@order /@@ORDER /'
fi
crontab -l 2>/dev/null | grep -F -- __WRAPPER__ | grep -v '^[[:space:]]*#' | sed 's/^/@@CRON /'
echo "@@END"
"""


def status_script() -> str:
    return (_STATUS.replace("__DIR__", INSTALL_DIR).replace("__CONF__", CONFIG_DIR)
            .replace("__STAGES__", " ".join(HOOK_STAGES)).replace("__WRAPPER__", WRAPPER))


_HOOK_NAME_RE = re.compile(r"[A-Za-z0-9._\-]+\.sh")


def parse_status(stdout: str) -> Dict[str, Any]:
    out: Dict[str, Any] = {"complete": False, "hostname": "", "installed": False,
                           "managed": False, "commit": "", "commit_date": "", "remote": "",
                           "bins": [], "pubkey": "", "configs": [], "hooks": [],
                           "wrapper": False, "order": [], "cron": []}
    avail: Dict[tuple, bool] = {}
    for line in (stdout or "").splitlines():
        tag, _, rest = line.partition(" ")
        rest = rest.strip()
        if tag == "@@HOSTNAME":
            out["hostname"] = rest
        elif tag == "@@SCRIPT":
            out["installed"] = rest == "yes"
        elif tag == "@@COMMIT":
            parts = rest.split()
            out["managed"] = True
            out["commit"] = parts[0] if parts else ""
            out["commit_date"] = parts[1] if len(parts) > 1 else ""
        elif tag == "@@REMOTE":
            out["remote"] = rest
        elif tag == "@@BIN":
            out["bins"].append(rest)
        elif tag == "@@PUBKEY":
            out["pubkey"] = rest if rest.startswith("ssh-") else ""
        elif tag == "@@CONF" and _CONF_PATH_RE.fullmatch(rest):
            out["configs"].append(rest)
        elif tag == "@@HOOKAVAIL":
            stage, _, name = rest.partition(" ")
            if stage in HOOK_STAGES and _HOOK_NAME_RE.fullmatch(name):
                avail.setdefault((stage, name), False)
        elif tag == "@@HOOK":
            stage, state, name = (rest.split(" ", 2) + ["", ""])[:3]
            if stage in HOOK_STAGES and _HOOK_NAME_RE.fullmatch(name):
                avail[(stage, name)] = state == "on"
        elif tag == "@@WRAPPER":
            out["wrapper"] = rest == "yes"
        elif tag == "@@ORDER":
            out["order"] = [p for p in rest.split() if _CONF_PATH_RE.fullmatch(p)]
        elif tag == "@@CRON":
            out["cron"].append(rest)
        elif tag == "@@END":
            out["complete"] = True
    out["hooks"] = [{"stage": s, "name": n, "enabled": on}
                    for (s, n), on in sorted(avail.items())]
    return out


def status(host: Dict[str, Any]) -> Dict[str, Any]:
    r = run_command(host, status_script(), timeout=30)
    st = parse_status(r.get("stdout", "")) if r.get("success") else parse_status("")
    st["reachable"] = bool(r.get("success")) and st["complete"]
    st["repo_url"] = repo_url()
    st["schedule"] = parse_schedule(st["cron"])
    return st


# ---------------------------------------------------------------------------
# Install, update, hooks
# ---------------------------------------------------------------------------

def install_script(url: str) -> str:
    d, c = shlex.quote(INSTALL_DIR), shlex.quote(CONFIG_DIR)
    stages = " ".join(shlex.quote(f"{CONFIG_DIR}/hooks.d/{s}") for s in HOOK_STAGES)
    return (
        "set -e; export DEBIAN_FRONTEND=noninteractive; "
        "command -v git >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq git; }; "
        f"if [ -d {d}/.git ]; then echo __MIYAGI_PRESENT__; "
        f"elif [ -e {d} ] && [ -n \"$(ls -A {d} 2>/dev/null)\" ]; then echo __MIYAGI_FOREIGN__; exit 3; "
        f"else git clone --quiet --depth 1 -b {shlex.quote(REPO_BRANCH)} {shlex.quote(url)} {d}; fi; "
        f"bash -n {shlex.quote(SCRIPT)}; chmod +x {shlex.quote(SCRIPT)}; "
        f"mkdir -p {c} {stages}; chmod 700 {c}; "
        f"[ -f {d}/config.example ] && cp -f {d}/config.example {c}/config.example; "
        f"ln -sf {shlex.quote(SCRIPT)} {shlex.quote(SYMLINK)}; "
        f"echo __MIYAGI_INSTALLED__ $(git -C {d} rev-parse --short HEAD)"
    )


def install(host: Dict[str, Any]) -> Dict[str, Any]:
    """Clone the script from upstream and lay out the directories.

    An install directory that exists without being a git checkout (upstream's
    own installer downloads single files) is left alone and reported: taking
    it over would discard whatever was put there by hand. The default hooks of
    the upstream installer are NOT switched on -- they clear logs and turn off
    PVE notifications, which is a decision, not a default.
    """
    r = run_command(host, install_script(repo_url()), timeout=240)
    out = r.get("stdout") or ""
    if "__MIYAGI_FOREIGN__" in out:
        return {"success": False, "foreign": True,
                "error": f"{INSTALL_DIR} exists and is not a git checkout -- left untouched"}
    m = re.search(r"__MIYAGI_INSTALLED__ ([0-9a-f]{4,40})", out)
    ok = bool(r.get("success")) and bool(m)
    return {"success": ok, "commit": m.group(1) if m else "",
            "already": "__MIYAGI_PRESENT__" in out,
            "error": "" if ok else ((r.get("stderr") or out).strip().splitlines() or ["install failed"])[-1][:300]}


def check_update(host: Dict[str, Any]) -> Dict[str, Any]:
    d = shlex.quote(INSTALL_DIR)
    b = shlex.quote(REPO_BRANCH)
    cmd = (f"set -e; [ -d {d}/.git ] || {{ echo __MIYAGI_NOGIT__; exit 0; }}; "
           f"git -C {d} fetch --quiet origin {b}; "
           f"echo \"@@CUR $(git -C {d} rev-parse --short HEAD)\"; "
           f"echo \"@@NEW $(git -C {d} rev-parse --short origin/{b})\"; "
           f"git -C {d} log --format='@@LOG %h %s' HEAD..origin/{b} | head -n 30")
    r = run_command(host, cmd, timeout=90)
    out = r.get("stdout") or ""
    if "__MIYAGI_NOGIT__" in out:
        return {"success": False, "error": "not installed by this tool (no git checkout)"}
    cur = re.search(r"@@CUR ([0-9a-f]+)", out)
    new = re.search(r"@@NEW ([0-9a-f]+)", out)
    if not r.get("success") or not cur or not new:
        return {"success": False,
                "error": ((r.get("stderr") or out).strip().splitlines() or ["fetch failed"])[-1][:300]}
    commits = [ln[6:].strip()[:200] for ln in out.splitlines() if ln.startswith("@@LOG ")]
    return {"success": True, "current": cur.group(1), "available": new.group(1),
            "update": cur.group(1) != new.group(1), "commits": commits}


def apply_update(host: Dict[str, Any]) -> Dict[str, Any]:
    """Move the checkout to upstream's head; back to the old commit if the
    new script does not even parse."""
    d, c = shlex.quote(INSTALL_DIR), shlex.quote(CONFIG_DIR)
    b = shlex.quote(REPO_BRANCH)
    cmd = (f"set -e; cd {d}; [ -d .git ]; OLD=$(git rev-parse HEAD); "
           f"git fetch --quiet origin {b}; git reset --quiet --hard origin/{b}; "
           f"if ! bash -n {shlex.quote(SCRIPT)}; then git reset --quiet --hard \"$OLD\"; "
           "echo __MIYAGI_ROLLED_BACK__; exit 5; fi; "
           f"chmod +x {shlex.quote(SCRIPT)}; [ -f config.example ] && cp -f config.example {c}/config.example; "
           "echo __MIYAGI_UPDATED__ $(git rev-parse --short HEAD)")
    r = run_command(host, cmd, timeout=180)
    out = r.get("stdout") or ""
    if "__MIYAGI_ROLLED_BACK__" in out:
        return {"success": False, "rolled_back": True,
                "error": "the new script did not pass bash -n -- the old version is back in place"}
    m = re.search(r"__MIYAGI_UPDATED__ ([0-9a-f]+)", out)
    ok = bool(r.get("success")) and bool(m)
    return {"success": ok, "commit": m.group(1) if m else "",
            "error": "" if ok else ((r.get("stderr") or out).strip().splitlines() or ["update failed"])[-1][:300]}


def set_hook(host: Dict[str, Any], stage: str, name: str, enable: bool) -> Dict[str, Any]:
    """Switch one hook on or off. On: copy it from the checkout if it is not
    in place yet, then make it executable. Off: remove the executable bit --
    the file stays, as upstream handles its example hook."""
    if stage not in HOOK_STAGES or not _HOOK_NAME_RE.fullmatch(name or ""):
        raise ValueError("unknown hook")
    src = shlex.quote(f"{INSTALL_DIR}/hooks.d/{stage}/{name}")
    dst = shlex.quote(f"{CONFIG_DIR}/hooks.d/{stage}/{name}")
    if enable:
        cmd = (f"set -e; mkdir -p {shlex.quote(CONFIG_DIR + '/hooks.d/' + stage)}; "
               f"[ -f {dst} ] || cp {src} {dst}; bash -n {dst}; chmod 700 {dst}; echo __HOOK_OK__")
    else:
        cmd = f"set -e; if [ -f {dst} ]; then chmod 600 {dst}; fi; echo __HOOK_OK__"
    r = run_command(host, cmd, timeout=20)
    ok = bool(r.get("success")) and "__HOOK_OK__" in (r.get("stdout") or "")
    return {"success": ok, "error": "" if ok else (r.get("stderr") or "failed").strip()[:300]}


def arm_wol(host: Dict[str, Any]) -> Dict[str, Any]:
    """Have the script switch Wake-on-LAN on (its own function, needs no
    config), then remember the MAC so the host can be woken."""
    r = run_command(host, f"{shlex.quote(SCRIPT)} set_wol_g_enabled 2>&1 | tail -n 20", timeout=180)
    try:
        from app.wol import ensure_host_mac
        ensure_host_mac(host)
    except Exception:
        pass
    mac = next((h.get("wol_mac") for h in load_hosts()
                if h.get("address") == host.get("address")), "") or ""
    return {"success": bool(r.get("success")), "output": (r.get("stdout") or "")[-1500:], "mac": mac}


# ---------------------------------------------------------------------------
# The backup host's own key, and the PBS seen from the backup host
# ---------------------------------------------------------------------------

def ensure_pubkey(host: Dict[str, Any]) -> Dict[str, Any]:
    cmd = ("mkdir -p /root/.ssh && chmod 700 /root/.ssh && "
           "if [ ! -f /root/.ssh/id_ed25519 ]; then "
           "ssh-keygen -t ed25519 -f /root/.ssh/id_ed25519 -N '' -C miyagi-$(hostname) >/dev/null; fi && "
           "cat /root/.ssh/id_ed25519.pub")
    r = run_command(host, cmd, timeout=20)
    key = (r.get("stdout") or "").strip().splitlines()[-1:] or [""]
    ok = bool(r.get("success")) and key[0].startswith("ssh-")
    return {"success": ok, "pubkey": key[0] if ok else ""}


def probe_pbs(host: Dict[str, Any], pbs_host: str, port: Any = 22, user: str = "root") -> Dict[str, Any]:
    """Can the backup host reach the PBS by key? Asked of the backup host --
    this tool opens no connection to the backup server itself."""
    clean = validate_values({"PBSHOST": pbs_host, "PBSPORT": str(port or 22), "PBSUSER": user or "root"},
                            keys=("PBSHOST", "PBSPORT", "PBSUSER"))
    cmd = ("ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 "
           f"-p {clean['PBSPORT']} {shlex.quote(clean['PBSUSER'] + '@' + clean['PBSHOST'])} "
           "'proxmox-backup-manager version 2>/dev/null | head -n 1; echo __PBS_PROBE__' 2>&1")
    r = run_command(host, cmd, timeout=25)
    out = (r.get("stdout") or "") + (r.get("stderr") or "")
    reached = "__PBS_PROBE__" in out
    version = next((ln.strip() for ln in out.splitlines()
                    if ln.strip().startswith("proxmox-backup")), "")
    return {"reached": reached, "is_pbs": bool(version), "version": version,
            "host_key_unknown": "Host key verification failed" in out,
            "output": out.replace("__PBS_PROBE__", "").strip()[-400:]}


_PVESM_RE = re.compile(r"([A-Za-z][A-Za-z0-9._\-]*)\s+(\S+)\s+(\S+)")


def source_facts(source: Dict[str, Any]) -> Dict[str, Any]:
    """What the setup needs to know about the source: its storages, whether
    the result directory is there, whether the config dataset exists."""
    from app.backup_cycle import SPOOL_DIR
    cmd = ("echo \"@@HOSTNAME $(hostname -s 2>/dev/null)\"; "
           f"if [ -d {SPOOL_DIR} ]; then echo '@@SPOOL ok'; elif [ -e {SPOOL_DIR} ]; "
           "then echo '@@SPOOL not_a_dir'; else echo '@@SPOOL missing'; fi; "
           "zfs list -H -o name rpool/pveconf >/dev/null 2>&1 && echo '@@PVECONF yes'; "
           "pvesm status 2>/dev/null | sed 1d | sed 's/^/@@STORE /'; echo '@@END'")
    r = run_command(source, cmd, timeout=30)
    out = {"reachable": False, "hostname": "", "spool": None, "pveconf": False, "storages": []}
    for line in (r.get("stdout") or "").splitlines():
        tag, _, rest = line.partition(" ")
        if tag == "@@HOSTNAME":
            out["hostname"] = rest.strip()
        elif tag == "@@SPOOL":
            out["spool"] = rest.strip()
        elif tag == "@@PVECONF":
            out["pveconf"] = True
        elif tag == "@@STORE":
            m = _PVESM_RE.match(rest.strip())
            if m:
                out["storages"].append({"name": m.group(1), "type": m.group(2),
                                        "status": m.group(3)})
        elif tag == "@@END":
            out["reachable"] = bool(r.get("success"))
    return out


# ---------------------------------------------------------------------------
# Schedule on the backup host: one wrapper, all sources in order
# ---------------------------------------------------------------------------

_HHMM_RE = re.compile(r"([01]\d|2[0-3]):([0-5]\d)")


def wrapper_text(order: List[str]) -> str:
    """The wrapper: every config in turn, one run at a time (flock), the worst
    exit code kept. Modelled on the wrapper in the sysops article."""
    paths = [_valid_conf_path(p) for p in order]
    if not paths:
        raise ValueError("no config in the schedule")
    if len(set(paths)) != len(paths):
        raise ValueError("a config is listed twice")
    items = " ".join(shlex.quote(p) for p in paths)
    return (
        "#!/bin/bash\n"
        "# Miyagi(c) by sysops -- https://sysops.de\n"
        "# Written by PVE ZFS Tool; saving the schedule there overwrites this file.\n"
        f"#@order {' '.join(paths)}\n"
        "set -uo pipefail\n"
        f"exec 9>{WRAPPER_LOCK}\n"
        "flock -n 9 || exit 0\n"
        "rc=0\n"
        f"for c in {items}; do\n"
        f"  {SCRIPT} -c \"$c\" </dev/null || rc=1\n"
        "done\n"
        "exit \"$rc\"\n"
    )


def cron_lines(on_boot: bool, safety_time: str = "") -> List[str]:
    cmd = f"{WRAPPER} >> {WRAPPER_LOG} 2>&1"
    lines = []
    if on_boot:
        lines.append(f"@reboot {cmd}")
    if safety_time:
        m = _HHMM_RE.fullmatch(safety_time)
        if not m:
            raise ValueError("safety time must be HH:MM")
        lines.append(f"{int(m.group(2))} {int(m.group(1))} * * * {cmd}")
    return lines


def parse_schedule(cron: List[str]) -> Dict[str, Any]:
    on_boot, safety = False, ""
    for line in cron or []:
        parts = line.split()
        if parts and parts[0] == "@reboot":
            on_boot = True
        elif len(parts) >= 5 and parts[0].isdigit() and parts[1].isdigit():
            safety = f"{int(parts[1]):02d}:{int(parts[0]):02d}"
    return {"on_boot": on_boot, "safety_time": safety}


def _own_cron_pattern() -> str:
    """ERE for the tool's own cron lines: the wrapper as the command, with
    nothing after it but the tool's redirect. A commented line never matches."""
    ws = "[[:space:]]"
    path = re.sub(r"([.\[\]{}()*+?^$|\\])", r"\\\1", WRAPPER)
    return f"^{ws}*[^#{ws}].*{ws}{path}({ws}+>>.*)?{ws}*$"


def set_schedule(host: Dict[str, Any], order: List[str], shutdown: bool,
                 on_boot: bool = True, safety_time: str = "") -> Dict[str, Any]:
    """Write the wrapper and the cron lines, and put SHUTDOWN where it belongs.

    Only the last config of the run may carry ``SHUTDOWN='yes'``: the script
    powers the host off at the end of *its* run, so a 'yes' anywhere earlier
    would cut off every source after it.
    """
    from app.replication import _cron_reload_snippet, _crontab_rewrite_with
    paths = [_valid_conf_path(p) for p in (order or [])]
    text = wrapper_text(paths)
    lines = cron_lines(bool(on_boot), safety_time or "")

    for i, path in enumerate(paths):
        want = "yes" if (shutdown and i == len(paths) - 1) else "no"
        res = _set_key(host, path, "SHUTDOWN", want)
        if not res.get("success"):
            return {"success": False, "error": res.get("error") or "could not set SHUTDOWN"}

    w64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    append = base64.b64encode("\n".join(lines).encode("utf-8")).decode("ascii") if lines else None
    w = shlex.quote(WRAPPER)
    script = (
        "set -e; "
        f"T=$(mktemp {w}.XXXXXX); echo {shlex.quote(w64)} | base64 -d > \"$T\"; "
        f"bash -n \"$T\"; chmod 700 \"$T\"; mv \"$T\" {w}; "
        + _crontab_rewrite_with(_own_cron_pattern(), append)
        + _cron_reload_snippet() + "echo __MIYAGI_SCHEDULE__"
    )
    r = run_command(host, script, timeout=30)
    ok = bool(r.get("success")) and "__MIYAGI_SCHEDULE__" in (r.get("stdout") or "")
    return {"success": ok, "order": paths, "cron": lines, "shutdown": bool(shutdown),
            "error": "" if ok else ((r.get("stderr") or r.get("stdout") or "").strip().splitlines()
                                    or ["failed"])[-1][:300]}


def remove_schedule(host: Dict[str, Any]) -> Dict[str, Any]:
    from app.replication import _cron_reload_snippet, _crontab_rewrite_with
    script = ("set -e; " + _crontab_rewrite_with(_own_cron_pattern(), None)
              + _cron_reload_snippet() + f"rm -f {shlex.quote(WRAPPER)}; echo __MIYAGI_SCHEDULE__")
    r = run_command(host, script, timeout=30)
    ok = bool(r.get("success")) and "__MIYAGI_SCHEDULE__" in (r.get("stdout") or "")
    return {"success": ok, "error": "" if ok else (r.get("stderr") or "failed").strip()[:300]}


# ---------------------------------------------------------------------------
# Run, log
# ---------------------------------------------------------------------------

def run_async(host: Dict[str, Any], source_address: Optional[str] = None):
    """Start a run in the background: one source's config, or the wrapper with
    every source in order. One run per backup host at a time -- a second click
    joins the running task. Returns ``(task_id, joined)``."""
    if source_address:
        target = config_path_for(source_address)
        cmd_run = f"{shlex.quote(SCRIPT)} -c {shlex.quote(target)}"
    else:
        target = WRAPPER
        cmd_run = shlex.quote(WRAPPER)

    def _job(progress, _host, _cmd, _target):
        progress(f"Starting {_target} …")
        cmd = f"{_cmd} >> {shlex.quote(WRAPPER_LOG)} 2>&1 </dev/null; echo __exit=$?"
        r = run_command(_host, cmd, timeout=12 * 3600)
        m = re.search(r"__exit=(\d+)\s*$", (r.get("stdout") or "").strip())
        if m:
            code = int(m.group(1))
            return {"success": code == 0, "exit_code": code, "shutdown": False,
                    "summary": "Run finished." if code == 0 else f"Run ended with exit code {code}."}
        # No exit code came back. With SHUTDOWN='yes' that is the normal end:
        # the host powered off under the SSH session. Whether the run was any
        # good is what the source says afterwards, not this connection.
        return {"success": True, "exit_code": None, "shutdown": True,
                "summary": "The connection ended without an exit code -- the backup host "
                           "has most likely shut down at the end of its run. The result "
                           "is read from the source."}

    return start_or_join("miyagi_run", _job, host, cmd_run, target, prefix="miyagi",
                         dedupe_key=f"miyagi-run:{host.get('address')}")


def tail_log(host: Dict[str, Any], lines: int = 200, which: str = "run") -> Dict[str, Any]:
    lines = max(1, min(int(lines), 5000))
    path = WRAPPER_LOG if which == "cron" else LOG_PATH
    r = run_command(host, f"if [ -f {shlex.quote(path)} ]; then tail -n {lines} {shlex.quote(path)}; fi",
                    timeout=15)
    ok = bool(r.get("success"))
    return {"success": ok, "path": path, "content": r.get("stdout", "") if ok else "",
            "present": bool(ok and r.get("stdout"))}


# ---------------------------------------------------------------------------
# Pairs across the estate
# ---------------------------------------------------------------------------

_PAIR_KEYS = ("SOURCEHOST", "ZFSTRGT", "ZSYNC", "BACKUPSERVER", "SHUTDOWN", "MAINTDAY",
              "PBSHOST", "ZPUSHTAG")
_PAIRS_CMD = (f"for f in {CONFIG_DIR}/*.conf; do [ -f \"$f\" ] || continue; echo \"@@CONF $f\"; "
              f"grep -E '^[[:space:]]*({'|'.join(_PAIR_KEYS)})=' \"$f\"; done; echo @@END")


def parse_pairs(stdout: str) -> Optional[List[Dict[str, Any]]]:
    """The pair listing of one backup host, or None when it was cut off."""
    if "@@END" not in (stdout or ""):
        return None
    pairs = []
    for chunk in stdout.split("@@CONF ")[1:]:
        head, _, body = chunk.partition("\n")
        path = head.strip()
        if not _CONF_PATH_RE.fullmatch(path):
            continue
        vals = parse_config(body.split("@@END")[0])["values"]
        pairs.append({"config_path": path, "source": vals.get("SOURCEHOST", ""),
                      "target": vals.get("ZFSTRGT", ""), "zsync": vals.get("ZSYNC", ""),
                      "backup": vals.get("BACKUPSERVER", ""), "shutdown": vals.get("SHUTDOWN", ""),
                      "maintday": vals.get("MAINTDAY", ""), "pbs": vals.get("PBSHOST", ""),
                      "tag": vals.get("ZPUSHTAG", "")})
    return pairs


def _load_pairs() -> Dict[str, Any]:
    try:
        with open(PAIRS_FILE, "r") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_pairs(data: Dict[str, Any]) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = PAIRS_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, PAIRS_FILE)


def shutdown_expected(backup_address: str) -> bool:
    """Whether the runs on this backup host end with a shutdown, as last seen
    in its configs. Unknown (never seen) counts as no: a host that is meant to
    stay on must not be reported for staying on."""
    rec = _load_pairs().get(backup_address or "") or {}
    return any(p.get("shutdown") == "yes" for p in rec.get("pairs") or [])


def list_pairs(hosts: Optional[List[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """Every Miyagi pair of the estate: each registered host is asked for its
    configs. A backup host that is off -- its normal state -- answers from
    what was seen the last time it was up, marked ``stale``."""
    from concurrent.futures import ThreadPoolExecutor
    hosts = load_hosts() if hosts is None else hosts
    remembered = _load_pairs()

    def ask(h):
        r = run_command(h, _PAIRS_CMD, timeout=15)
        return h, (parse_pairs(r.get("stdout", "")) if r.get("success") else None)

    results = []
    if hosts:
        with ThreadPoolExecutor(max_workers=min(8, len(hosts))) as pool:
            results = list(pool.map(ask, hosts))

    out, changed = [], False
    for h, pairs in results:
        addr = h.get("address")
        stale = pairs is None
        if stale:
            rec = remembered.get(addr) or {}
            pairs, seen = rec.get("pairs") or [], rec.get("seen") or 0
        else:
            seen = int(time.time())
            if pairs or addr in remembered:
                if pairs:
                    remembered[addr] = {"pairs": pairs, "seen": seen}
                else:
                    remembered.pop(addr, None)
                changed = True
        for p in pairs:
            out.append({**p, "backup_host": addr, "backup_name": h.get("name") or addr,
                        "stale": stale, "seen": seen})
    known = {h.get("address") for h in hosts}
    for addr in [a for a in remembered if a not in known]:
        remembered.pop(addr, None)
        changed = True
    if changed:
        with _pairs_lock:
            _save_pairs(remembered)
    return out

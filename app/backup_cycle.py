"""The backup cycle of a pull setup, read from the source host.

In the Miyagi workflow (sysops) the backup server is off most of the day. It
wakes, pulls the ZFS replicas, has the source back itself up to the PBS, does
its maintenance, and shuts down again. A machine that is off cannot be asked
how its last run went -- so the run leaves its result where it can be read
while the backup server sleeps: on the source, in the Checkmk agent's spool
directory, as local-check files.

Upstream reads those files with Checkmk. This module reads them directly, so
the tool takes Checkmk's part: it shows the last run, judges it, and notifies
when a run failed or did not happen at all. Nothing here connects to the
backup server, and nothing needs a Checkmk agent -- only the directory.

What the run leaves behind (file name = ``<max age in seconds>_<name>``, the
file's mtime is the time of the run):

    <n>_checkpbs                    DailyPBS, and PBS_Guest_<vmid> per guest
    <n>_<source>_checkmaint         PBS_Prune / PBS_GC / PBS_Verify (maintenance day)
    <n>_miyagi-<source>-<backup>    piggyback: written right before the shutdown
    <n>_miyagi-<source>-<backup>-<tag>   checkzfs result, one line per dataset

The number in the name is Checkmk's staleness limit and is shown but not used
as the threshold here: upstream's default for checkpbs is 1200000 seconds,
close to fourteen days.

The second half of the module is the clock: waking the backup server on a
schedule (the article advises against leaving that to the production host)
and alerting when a run is overdue.
"""

import json
import logging
import os
import re
import threading
import time
from datetime import datetime
from typing import Any, Dict, List, Optional

from app.ssh_manager import load_hosts, run_command
from app.timezone import now as tz_now

log = logging.getLogger(__name__)

DATA_DIR = "/app/data"
CONFIG_FILE = os.path.join(DATA_DIR, "backup_cycle.json")
SPOOL_DIR = "/var/lib/check_mk_agent/spool"

DEFAULT_MAX_AGE_HOURS = 26          # a daily run with two hours of slack
MAINT_MAX_AGE_HOURS = 8 * 24        # the maintenance day comes once a week
DEFAULT_EXPECT_HOURS = 6            # a woken run should report within this
MAX_LOCAL_BYTES = 262144            # larger "local check" files are not read
MAX_ITEMS = 300                     # replication lines kept per file

TICK_SECONDS = 300
CHECK_INTERVAL = 900                # the source is read at most this often

_lock = threading.RLock()

# ---------------------------------------------------------------------------
# Reading the spool directory
# ---------------------------------------------------------------------------

_COLLECT = r"""
d=__DIR__
echo "@@HOST $(hostname -s 2>/dev/null)"
if [ ! -e "$d" ]; then echo "@@NODIR"; exit 0; fi
if [ ! -d "$d" ]; then echo "@@NOTADIR"; exit 0; fi
echo "@@DIR"
for f in "$d"/*; do
  [ -f "$f" ] || continue
  n=$(basename "$f")
  m=$(stat -c %Y "$f" 2>/dev/null || echo 0)
  s=$(stat -c %s "$f" 2>/dev/null || echo 0)
  if [ "$s" -le __MAX__ ] && [ "$(head -n 1 "$f" 2>/dev/null)" = "<<<local>>>" ]; then
    echo "@@FILE $m $s L $n"
    cat "$f"
    echo
  else
    echo "@@FILE $m $s - $n"
  fi
done
echo "@@END"
"""


def collect_script() -> str:
    return (_COLLECT.replace("__DIR__", SPOOL_DIR)
            .replace("__MAX__", str(MAX_LOCAL_BYTES)))


_FILE_RE = re.compile(r"@@FILE (\d+) (\d+) ([L-]) (.+)")


def parse_spool_listing(stdout: str) -> Dict[str, Any]:
    """The collect script's output to ``{hostname, dir, files}``.

    ``dir`` is "ok", "missing" or "not_a_dir" (a *file* named spool is what a
    first scp leaves behind when the directory was never created), or None
    when the script did not get that far. ``complete`` says the listing ran to
    its end; a cut-off answer must not be judged.
    """
    out: Dict[str, Any] = {"hostname": "", "dir": None, "files": [], "complete": False}
    cur = None
    for line in (stdout or "").splitlines():
        if line.startswith("@@HOST"):
            out["hostname"] = line[6:].strip()
        elif line == "@@NODIR":
            out["dir"], out["complete"] = "missing", True
        elif line == "@@NOTADIR":
            out["dir"], out["complete"] = "not_a_dir", True
        elif line == "@@DIR":
            out["dir"] = "ok"
        elif line == "@@END":
            out["complete"] = True
            cur = None
        elif line.startswith("@@FILE "):
            m = _FILE_RE.fullmatch(line)
            cur = None
            if m:
                cur = {"name": m.group(4), "mtime": int(m.group(1)),
                       "size": int(m.group(2)), "local": m.group(3) == "L", "lines": []}
                out["files"].append(cur)
        elif cur is not None and cur["local"]:
            cur["lines"].append(line)
    for f in out["files"]:                     # the separator the script adds
        while f["lines"] and not f["lines"][-1].strip():
            f["lines"].pop()
    return out


_NAME_RE = re.compile(r"(\d+)_(.+)")


def classify_spool_name(name: str, local: bool, hostname: str = "") -> Dict[str, Any]:
    """What a spool file is, from its name and whether it holds local checks.

    Piggyback and checkzfs files share the ``miyagi-<source>-<backup>`` stem;
    what tells them apart is the content -- a piggyback file opens with a
    ``<<<<host>>>>`` header, the checkzfs result with ``<<<local>>>``.
    """
    m = _NAME_RE.fullmatch(name or "")
    if not m:
        return {"kind": "other", "max_age": None, "partner": ""}
    max_age, rest = int(m.group(1)), m.group(2)
    kind, partner = "other", ""
    if rest == "checkpbs":
        kind = "checkpbs" if local else "other"
    elif rest.endswith("_checkmaint"):
        kind = "checkmaint" if local else "other"
    elif rest.startswith("miyagi-"):
        stem = rest[len("miyagi-"):]
        for suffix in ("_piggyback_external", "_checkzfs_external"):
            if stem.endswith(suffix):
                stem = stem[:-len(suffix)]
        if hostname and stem.startswith(hostname + "-"):
            stem = stem[len(hostname) + 1:]
        if local:
            kind = "checkzfs"
            # <backup>-<tag>; the tag is a ZFS user property and carries a ":".
            colon = stem.find(":")
            cut = stem.rfind("-", 0, colon) if colon > 0 else -1
            partner = stem[:cut] if cut > 0 else ""
        else:
            kind = "piggyback"
            partner = stem
    return {"kind": kind, "max_age": max_age, "partner": partner}


_LOCAL_RE = re.compile(r'([0-3P])\s+("[^"]+"|\S+)\s+(\S+)\s*(.*)')


def parse_local_checks(lines: List[str]) -> List[Dict[str, Any]]:
    """Checkmk local-check lines: ``<state> <service> <perfdata> <text>``.

    State ``P`` (computed by Checkmk from the perfdata thresholds) is kept as
    None: without Checkmk nobody computes it, and guessing would be worse than
    saying so.
    """
    out = []
    for line in lines or []:
        line = line.strip()
        if not line or line.startswith("<<<"):
            continue
        m = _LOCAL_RE.fullmatch(line)
        if not m:
            continue
        out.append({"state": None if m.group(1) == "P" else int(m.group(1)),
                    "service": m.group(2).strip('"'), "text": m.group(4).strip()[:300]})
    return out


def _worst(states: List[Optional[int]]) -> int:
    """Checkmk order of badness: CRIT(2) > UNKNOWN(3) > WARN(1) > OK(0)."""
    rank = {0: 0, 1: 1, 3: 2, 2: 3}
    known = [s for s in states if s is not None]
    return max(known, key=lambda s: rank.get(s, 2)) if known else 0


def _newest(files: List[Dict[str, Any]], kind: str) -> Optional[Dict[str, Any]]:
    hits = [f for f in files if f.get("kind") == kind]
    return max(hits, key=lambda f: f["mtime"]) if hits else None


_GUEST_RE = re.compile(r"PBS_Guest_(\d+)")


def cycle_state(listing: Dict[str, Any], now: Optional[float] = None,
                max_age_hours: float = DEFAULT_MAX_AGE_HOURS) -> Dict[str, Any]:
    """The last run as the source knows it, judged.

    status   none     no run has ever left a file here
             ok       the last run is recent and reported nothing bad
             warn     recent, but a part warned or was not renewed
             failed   recent, and a part reported CRIT
             missed   the newest file is older than ``max_age_hours``
    A stale run is ``missed`` whatever it said back then: yesterday's success
    says nothing about today.
    """
    now = time.time() if now is None else now
    hostname = listing.get("hostname") or ""
    files = []
    for f in listing.get("files") or []:
        c = classify_spool_name(f["name"], f.get("local", False), hostname)
        if c["kind"] != "other":
            files.append({**f, **c})

    out: Dict[str, Any] = {"status": "none", "partner": "", "last_run": 0,
                           "spool_dir": listing.get("dir"), "max_age_hours": max_age_hours,
                           "backup": None, "replication": None, "maintenance": None,
                           "shutdown": None, "problems": [], "raw": []}
    if not files:
        return out

    limit = max_age_hours * 3600
    for f in files:
        if f.get("partner") and not out["partner"]:
            out["partner"] = f["partner"]
        out["raw"].append({"name": f["name"], "kind": f["kind"], "mtime": f["mtime"],
                           "max_age": f["max_age"], "lines": (f.get("lines") or [])[:MAX_ITEMS]})

    worst = 0
    pbs = _newest(files, "checkpbs")
    if pbs:
        checks = parse_local_checks(pbs["lines"])
        guests = {}
        overall = None
        for c in checks:
            g = _GUEST_RE.fullmatch(c["service"])
            if g:
                guests[g.group(1)] = {"state": c["state"], "text": c["text"]}
            elif c["service"] == "DailyPBS":
                overall = c["state"]
        state = _worst([overall] + [g["state"] for g in guests.values()])
        out["backup"] = {"ts": pbs["mtime"], "state": state, "overall": overall,
                         "guests": guests, "stale": now - pbs["mtime"] > limit}
    rep = _newest(files, "checkzfs")
    if rep:
        checks = parse_local_checks(rep["lines"])
        counts = {"ok": 0, "warn": 0, "crit": 0, "unknown": 0}
        for c in checks:
            counts[{0: "ok", 1: "warn", 2: "crit"}.get(c["state"], "unknown")] += 1
        bad = [c for c in checks if c["state"] not in (0,)][:MAX_ITEMS]
        out["replication"] = {"ts": rep["mtime"], "state": _worst([c["state"] for c in checks]),
                              "counts": counts, "total": len(checks), "bad": bad,
                              "stale": now - rep["mtime"] > limit}
    mnt = _newest(files, "checkmaint")
    if mnt:
        checks = {c["service"]: c for c in parse_local_checks(mnt["lines"])}
        out["maintenance"] = {
            "ts": mnt["mtime"],
            "state": _worst([c["state"] for c in checks.values()]),
            "prune": checks.get("PBS_Prune"), "gc": checks.get("PBS_GC"),
            "verify": checks.get("PBS_Verify"),
            "stale": now - mnt["mtime"] > MAINT_MAX_AGE_HOURS * 3600}
    pig = _newest(files, "piggyback")
    if pig:
        out["shutdown"] = {"ts": pig["mtime"]}

    run_parts = [p for p in (out["backup"], out["replication"]) if p]
    stamps = [p["ts"] for p in run_parts] + ([pig["mtime"]] if pig else [])
    out["last_run"] = max(stamps) if stamps else (mnt["mtime"] if mnt else 0)

    if not out["last_run"] or now - out["last_run"] > limit:
        out["status"] = "missed"
        out["problems"].append("no_recent_run")
        return out

    for key in ("backup", "replication"):
        part = out[key]
        if not part:
            continue
        if part["stale"]:
            # The run happened (another part is fresh) but this part of it did
            # not report: say so instead of showing its old green.
            out["problems"].append(key + "_not_renewed")
            worst = _worst([worst, 1])
        else:
            if part["state"] == 2:
                out["problems"].append(key + "_failed")
            elif part["state"] in (1, 3):
                out["problems"].append(key + "_warn")
            worst = _worst([worst, part["state"]])
    if out["maintenance"]:
        part = out["maintenance"]
        if part["stale"]:
            out["problems"].append("maintenance_overdue")
            worst = _worst([worst, 1])
        else:
            if part["state"] == 2:
                out["problems"].append("maintenance_failed")
            elif part["state"] in (1, 3):
                out["problems"].append("maintenance_warn")
            worst = _worst([worst, part["state"]])

    out["status"] = {0: "ok", 1: "warn", 3: "warn", 2: "failed"}[worst]
    return out


def read_cycle(host: Dict[str, Any], max_age_hours: float = DEFAULT_MAX_AGE_HOURS,
               cache_ttl: int = 300) -> Optional[Dict[str, Any]]:
    """The cycle of one source, or None when the source could not be asked.

    None is deliberately not a status: an unreachable source says nothing
    about its backups, and the host-offline monitor already reports it.
    """
    r = run_command(host, collect_script(), timeout=30, cache_ttl=cache_ttl)
    if not r.get("success"):
        return None
    listing = parse_spool_listing(r.get("stdout", ""))
    if not listing["complete"]:
        return None
    return cycle_state(listing, max_age_hours=max_age_hours)


def ensure_spool_dir(host: Dict[str, Any]) -> Dict[str, Any]:
    """Create the directory the run drops its result files into.

    Without a Checkmk agent it does not exist, and the first ``scp`` then
    either fails or creates a *file* named spool. A file in its place is
    reported, never replaced -- it may be exactly such a first result.
    """
    cmd = (f'd={SPOOL_DIR}; if [ -d "$d" ]; then echo __SPOOL_OK__; '
           f'elif [ -e "$d" ]; then echo __SPOOL_NOTADIR__; '
           f'else mkdir -p "$d" && chmod 755 "$d" && echo __SPOOL_CREATED__; fi')
    r = run_command(host, cmd, timeout=20)
    out = r.get("stdout") or ""
    if "__SPOOL_NOTADIR__" in out:
        return {"success": False, "state": "not_a_dir",
                "error": f"{SPOOL_DIR} exists but is not a directory"}
    if "__SPOOL_CREATED__" in out:
        return {"success": True, "state": "created"}
    if "__SPOOL_OK__" in out:
        return {"success": True, "state": "exists"}
    return {"success": False, "state": "error",
            "error": ((r.get("stderr") or out).strip().splitlines() or ["no answer"])[0][:300]}


# ---------------------------------------------------------------------------
# Config and remembered state
# ---------------------------------------------------------------------------

_TIME_RE = re.compile(r"([01]\d|2[0-3]):([0-5]\d)")


def default_source_config() -> Dict[str, Any]:
    return {"monitor": False, "max_age_hours": DEFAULT_MAX_AGE_HOURS, "backup_host": "",
            "wake": {"enabled": False, "mac": "", "time": "19:00",
                     "weekdays": [0, 1, 2, 3, 4, 5, 6],
                     "expect_within_hours": DEFAULT_EXPECT_HOURS}}


def load_config() -> Dict[str, Any]:
    with _lock:
        try:
            with open(CONFIG_FILE, "r") as f:
                cfg = json.load(f)
            if not isinstance(cfg, dict):
                raise ValueError("not an object")
        except (OSError, ValueError):
            cfg = {}
        cfg.setdefault("sources", {})
        cfg.setdefault("state", {})
        return cfg


def save_config(cfg: Dict[str, Any]) -> None:
    with _lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = CONFIG_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp, CONFIG_FILE)


def get_source_config(address: str) -> Dict[str, Any]:
    base = default_source_config()
    stored = load_config()["sources"].get(address) or {}
    base.update({k: v for k, v in stored.items() if k != "wake"})
    base["wake"].update(stored.get("wake") or {})
    return base


def validate_source_config(data: Dict[str, Any]) -> Dict[str, Any]:
    """A clean config from request data, or ValueError naming the field."""
    from app.wol import parse_mac
    data = data or {}
    wake_in = data.get("wake") or {}
    try:
        max_age = float(data.get("max_age_hours", DEFAULT_MAX_AGE_HOURS))
        expect = float(wake_in.get("expect_within_hours", DEFAULT_EXPECT_HOURS))
    except (TypeError, ValueError):
        raise ValueError("hours must be numbers")
    if not 1 <= max_age <= 24 * 31:
        raise ValueError("max_age_hours out of range (1 to 744)")
    if not 0.5 <= expect <= 72:
        raise ValueError("expect_within_hours out of range (0.5 to 72)")
    wtime = str(wake_in.get("time") or "19:00").strip()
    if not _TIME_RE.fullmatch(wtime):
        raise ValueError("wake time must be HH:MM")
    days = wake_in.get("weekdays")
    if days is None:
        days = [0, 1, 2, 3, 4, 5, 6]
    if (not isinstance(days, list)
            or any(not isinstance(d, int) or isinstance(d, bool) or not 0 <= d <= 6 for d in days)):
        raise ValueError("weekdays must be numbers 0 (Monday) to 6 (Sunday)")
    wake_on = bool(wake_in.get("enabled"))
    mac_raw = str(wake_in.get("mac") or "").strip()
    mac = parse_mac(mac_raw) if mac_raw else ""
    if mac_raw and mac is None:
        raise ValueError("not a MAC address")
    backup_host = str(data.get("backup_host") or "").strip()
    if backup_host and not any(h.get("address") == backup_host for h in load_hosts()):
        raise ValueError("backup host is not a registered host")
    if wake_on and not mac and not backup_host:
        raise ValueError("waking needs a MAC address or a registered backup host")
    if wake_on and not days:
        raise ValueError("waking needs at least one weekday")
    return {"monitor": bool(data.get("monitor")), "max_age_hours": max_age,
            "backup_host": backup_host,
            "wake": {"enabled": wake_on, "mac": mac or "", "time": wtime,
                     "weekdays": sorted(set(days)), "expect_within_hours": expect}}


def set_source_config(address: str, data: Dict[str, Any]) -> Dict[str, Any]:
    clean = validate_source_config(data)
    with _lock:
        cfg = load_config()
        was = cfg["sources"].get(address) or {}
        cfg["sources"][address] = clean
        st = cfg["state"].setdefault(address, {})
        if clean["monitor"] and not was.get("monitor"):
            st["monitor_since"] = int(time.time())
        save_config(cfg)
    return clean


def forget_source(address: str) -> None:
    with _lock:
        cfg = load_config()
        hit = cfg["sources"].pop(address, None) is not None
        hit = cfg["state"].pop(address, None) is not None or hit
        if hit:
            save_config(cfg)


def wake_mac_for(cfg: Dict[str, Any], hosts: Optional[List[Dict[str, Any]]] = None) -> str:
    """The MAC to wake: the typed one, else the registered backup host's."""
    from app.wol import parse_mac
    mac = parse_mac((cfg.get("wake") or {}).get("mac") or "")
    if mac:
        return mac
    addr = cfg.get("backup_host") or ""
    for h in (load_hosts() if hosts is None else hosts):
        if addr and h.get("address") == addr:
            return parse_mac(h.get("wol_mac") or "") or ""
    return ""


# ---------------------------------------------------------------------------
# The clock: waking and judging
# ---------------------------------------------------------------------------

def wake_due(wake: Dict[str, Any], last_wake_ts: float, now: datetime) -> bool:
    """Whether the scheduled wake should be sent now (pure).

    Once per day, at or after the set time, on the chosen weekdays. A window
    missed while the container was down is caught up the same day; after
    midnight it is the next day's turn.
    """
    if not wake or not wake.get("enabled"):
        return False
    if now.weekday() not in (wake.get("weekdays") or []):
        return False
    m = _TIME_RE.fullmatch(str(wake.get("time") or ""))
    if not m:
        return False
    if (now.hour, now.minute) < (int(m.group(1)), int(m.group(2))):
        return False
    if last_wake_ts:
        last = datetime.fromtimestamp(last_wake_ts, tz=now.tzinfo) if now.tzinfo \
            else datetime.fromtimestamp(last_wake_ts)
        if last.date() == now.date():
            return False
    return True


def next_wake(wake: Dict[str, Any], last_wake_ts: float, now: datetime) -> Optional[int]:
    """Epoch of the next scheduled wake within eight days, or None."""
    from datetime import timedelta
    if not wake or not wake.get("enabled"):
        return None
    m = _TIME_RE.fullmatch(str(wake.get("time") or ""))
    if not m or not wake.get("weekdays"):
        return None
    for add in range(0, 8):
        day = (now + timedelta(days=add)).replace(
            hour=int(m.group(1)), minute=int(m.group(2)), second=0, microsecond=0)
        if day.weekday() not in wake["weekdays"]:
            continue
        if add == 0 and not wake_due(wake, last_wake_ts, now) and day <= now:
            continue                                   # today's turn is done
        return int(day.timestamp())
    return None


def judge(cycle: Dict[str, Any], state: Dict[str, Any], cfg: Dict[str, Any],
          now: Optional[float] = None) -> Dict[str, Any]:
    """The monitored verdict: the cycle's own status plus what the clock adds.

    * nothing ever seen: ``pending`` until the grace of one max age since
      monitoring was switched on has passed, then ``missed``;
    * woken and no new result within the expected hours: ``missed`` -- sooner
      than waiting for the whole max age;
    * the backup host still answers after that although the run announced its
      shutdown before: ``warn``.
    """
    now = time.time() if now is None else now
    status = cycle["status"]
    problems = list(cycle.get("problems") or [])
    limit = float(cfg.get("max_age_hours") or DEFAULT_MAX_AGE_HOURS) * 3600
    if status == "none":
        since = state.get("monitor_since") or now
        if now - since > limit:
            status, problems = "missed", ["no_run_ever"]
        else:
            status = "pending"
    last_wake = state.get("last_wake") or 0
    expect = float((cfg.get("wake") or {}).get("expect_within_hours")
                   or DEFAULT_EXPECT_HOURS) * 3600
    if last_wake and now > last_wake + expect and (cycle.get("last_run") or 0) < last_wake:
        if status != "missed":
            problems = ["no_run_after_wake"]
        status = "missed"
    if status in ("ok",) and state.get("still_on_since_wake") == last_wake and last_wake:
        status = "warn"
        problems.append("backup_host_still_on")
    return {"status": status, "problems": problems}


_RANK = {"ok": 0, "pending": 0, "none": 0, "warn": 1, "missed": 2, "failed": 2}
_TITLES = {
    "failed": "Sicherungslauf fehlgeschlagen",
    "missed": "Sicherungslauf ausgeblieben",
    "warn": "Sicherungslauf mit Warnung",
    "ok": "Sicherungslauf wieder in Ordnung",
}
_PROBLEM_TEXT = {
    "no_recent_run": "Kein neuer Stand innerhalb der Frist.",
    "no_run_ever": "Seit dem Einschalten der Überwachung ist kein Lauf angekommen.",
    "no_run_after_wake": "Der Backup-Host wurde geweckt, aber es kam kein neuer Stand.",
    "backup_failed": "Das Backup hat einen Fehler gemeldet.",
    "backup_warn": "Das Backup hat eine Warnung gemeldet.",
    "backup_not_renewed": "Der Backup-Status wurde in diesem Lauf nicht erneuert.",
    "replication_failed": "Die Replikationsprüfung meldet kritische Datasets.",
    "replication_warn": "Die Replikationsprüfung meldet Warnungen.",
    "replication_not_renewed": "Der Replikationsstatus wurde in diesem Lauf nicht erneuert.",
    "maintenance_failed": "Prune, Garbage Collection oder Verify ist fehlgeschlagen.",
    "maintenance_warn": "Die Wartung hat eine Warnung gemeldet.",
    "maintenance_overdue": "Die wöchentliche Wartung ist überfällig.",
    "backup_host_still_on": "Der Backup-Host läuft noch, obwohl er sich abschalten sollte.",
}


def _notify(host: Dict[str, Any], verdict: Dict[str, Any], cycle: Optional[Dict[str, Any]],
            resolved: bool) -> None:
    try:
        from app.notifications import send_notification
        name = host.get("name") or host.get("address")
        status = "ok" if resolved else verdict["status"]
        lines = [f"Quelle: {name} ({host.get('address')})"]
        if cycle and cycle.get("partner"):
            lines.append(f"Backup-Host: {cycle['partner']}")
        if cycle and cycle.get("last_run"):
            lines.append("Letzter Lauf: " + time.strftime(
                "%Y-%m-%d %H:%M", time.localtime(cycle["last_run"])))
        for p in ([] if resolved else verdict["problems"]):
            lines.append("- " + _PROBLEM_TEXT.get(p, p))
        if cycle and not resolved and (cycle.get("backup") or {}).get("guests"):
            bad = sorted(v for v, g in cycle["backup"]["guests"].items() if g["state"] == 2)
            if bad:
                lines.append("Fehlgeschlagene Gäste: " + ", ".join(bad))
        send_notification(
            "backup_cycle", f"{_TITLES[status]}: {name}", "\n".join(lines),
            priority={"failed": 8, "missed": 8, "warn": 6, "ok": 3}[status],
            state="resolved" if resolved else "new",
            key=f"backup_cycle:{host.get('address')}", host=host.get("address"))
    except Exception as e:
        log.warning("backup cycle notification failed: %s", e)


def _audit(action: str, address: str, success: bool, details: Dict[str, Any]) -> None:
    try:
        from app.audit import log_action
        log_action(action, target=address, host=address, success=success,
                   details=details, user="scheduler", ip="")
    except Exception:
        pass


def _probe(host: Dict[str, Any]) -> bool:
    from app.ssh_manager import test_connection
    try:
        return bool(test_connection(host))
    except Exception:
        return False


def _shutdown_expected(address: str) -> bool:
    from app.miyagi import shutdown_expected
    return shutdown_expected(address)


def _sample(host: Dict[str, Any]) -> None:
    from app.metrics import _sample_and_monitor
    _sample_and_monitor(host)


def send_wake(address: str, cfg: Dict[str, Any], hosts: List[Dict[str, Any]]) -> Dict[str, Any]:
    from app.wol import wake_mac
    mac = wake_mac_for(cfg, hosts)
    if not mac:
        return {"success": False, "error": "no MAC known for the backup host"}
    return wake_mac(mac, hosts=hosts, skip_address=cfg.get("backup_host") or None)


def _tick(now: Optional[datetime] = None, now_ts: Optional[float] = None) -> None:
    """One pass: wake what is due, follow up on the woken host, judge and
    notify on change. Split out of the loop so tests drive it directly."""
    now = now or tz_now()
    now_ts = time.time() if now_ts is None else now_ts
    cfg = load_config()
    hosts = load_hosts()
    by_addr = {h.get("address"): h for h in hosts}
    changed = False

    for address, raw in list(cfg["sources"].items()):
        host = by_addr.get(address)
        if not host:
            continue
        scfg = get_source_config(address)
        st = cfg["state"].setdefault(address, {})

        # (a) the scheduled wake
        if wake_due(scfg["wake"], st.get("last_wake") or 0, now):
            res = send_wake(address, scfg, hosts)
            st["last_wake"] = int(now_ts)
            st.pop("seen_online", None)
            st.pop("still_on_since_wake", None)
            changed = True
            log.info("backup cycle: woke the backup host of %s (%s)", address,
                     "sent" if res.get("success") else res.get("error"))
            _audit("backup_cycle.wake", address, bool(res.get("success")),
                   {"mac": res.get("mac"), "sent_local": res.get("sent_local"),
                    "error": res.get("error", "")})

        # (b) the woken backup host, when it is registered here: sample it once
        # as soon as it answers, so even a short run leaves its pool and SMART
        # state behind; after the expected hours, note whether it is still up.
        last_wake = st.get("last_wake") or 0
        bhost = by_addr.get(scfg.get("backup_host") or "")
        expect = float(scfg["wake"].get("expect_within_hours") or DEFAULT_EXPECT_HOURS) * 3600
        if bhost and last_wake:
            if st.get("seen_online") != last_wake and now_ts <= last_wake + expect:
                if _probe(bhost):
                    st["seen_online"] = last_wake
                    changed = True
                    try:
                        _sample(bhost)
                    except Exception as e:
                        log.warning("backup cycle: sampling %s failed: %s",
                                    bhost.get("address"), e)
            if (now_ts > last_wake + expect and st.get("still_checked") != last_wake):
                st["still_checked"] = last_wake
                changed = True
                if _shutdown_expected(bhost.get("address")) and _probe(bhost):
                    st["still_on_since_wake"] = last_wake

        # (c) the verdict
        if not scfg["monitor"] or host.get("standby"):
            continue
        if now_ts - (st.get("last_check") or 0) < CHECK_INTERVAL:
            continue
        cycle = read_cycle(host, max_age_hours=scfg["max_age_hours"], cache_ttl=0)
        if cycle is None:
            continue                                   # could not ask: no verdict
        st["last_check"] = int(now_ts)
        changed = True
        verdict = judge(cycle, st, scfg, now=now_ts)
        st["status"] = verdict["status"]
        st["problems"] = verdict["problems"]
        alerted = st.get("alerted") or ""
        if _RANK[verdict["status"]] > 0:
            # Notify when it turns bad, and again only if it turns into a
            # different kind of bad -- not on every pass while it stays so.
            if verdict["status"] != alerted:
                _notify(host, verdict, cycle, resolved=False)
                st["alerted"] = verdict["status"]
        elif alerted and verdict["status"] == "ok":
            _notify(host, verdict, cycle, resolved=True)
            st["alerted"] = ""

    if changed:
        with _lock:
            fresh = load_config()
            for address, st in cfg["state"].items():
                if address not in fresh["sources"] and address not in fresh["state"]:
                    continue                           # forgotten meanwhile
                since = (fresh["state"].get(address) or {}).get("monitor_since")
                fresh["state"][address] = dict(st)
                if since:                              # set by a save in between
                    fresh["state"][address]["monitor_since"] = since
            save_config(fresh)


_thread = None
_stop = threading.Event()
_start_lock = threading.Lock()


def _loop():
    log.info("Backup cycle scheduler started")
    while not _stop.is_set():
        try:
            _tick()
        except Exception as e:
            log.error("Backup cycle scheduler error: %s", e)
        _stop.wait(TICK_SECONDS)
    log.info("Backup cycle scheduler stopped")


def start_scheduler():
    global _thread
    with _start_lock:
        if _thread and _thread.is_alive():
            return
        _stop.clear()
        _thread = threading.Thread(target=_loop, daemon=True, name="backup-cycle")
        _thread.start()


def run_covers_backups(host: Dict[str, Any], cache_ttl: int = 300) -> bool:
    """Whether a recent run of the pull setup backed this source up.

    The run starts ``vzdump --all`` on the source from outside, so no job in
    jobs.cfg covers the guests -- and "no enabled backup job covers this
    guest" would then sit on every single row for ever. A backup part that is
    not stale is what stands in for the job.
    """
    scfg = get_source_config(host.get("address"))
    cycle = read_cycle(host, max_age_hours=scfg["max_age_hours"], cache_ttl=cache_ttl)
    return bool(cycle and cycle.get("backup") and not cycle["backup"]["stale"])


# ---------------------------------------------------------------------------
# For the API
# ---------------------------------------------------------------------------

def overview(host: Dict[str, Any], cache_ttl: int = 300) -> Dict[str, Any]:
    """Everything the cycle card shows for one source."""
    address = host.get("address")
    scfg = get_source_config(address)
    st = dict(load_config()["state"].get(address) or {})
    cycle = read_cycle(host, max_age_hours=scfg["max_age_hours"], cache_ttl=cache_ttl)
    out: Dict[str, Any] = {"config": scfg, "readable": cycle is not None,
                           "wake_mac": wake_mac_for(scfg),
                           "last_wake": st.get("last_wake") or 0,
                           "next_wake": next_wake(scfg["wake"], st.get("last_wake") or 0, tz_now())}
    if cycle is not None:
        verdict = judge(cycle, st, scfg) if scfg["monitor"] else \
            {"status": cycle["status"], "problems": cycle["problems"]}
        cycle["status"], cycle["problems"] = verdict["status"], verdict["problems"]
        out["cycle"] = cycle
    return out

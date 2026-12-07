"""Where Miyagi(c) touches the rest of the tool.

Three places used to misread a Miyagi setup, each in its own way:

* the replication view treated the zsync config as its own, although Miyagi
  rewrites it at the start of every run -- an edit there lasted one day, and
  "create schedule" would have started a second replication beside Miyagi's;
* the replication monitor reported "no cron" for a pair that has none on
  purpose;
* the backup column warned "no backup job covers this guest" on every row,
  because the run starts vzdump from outside and jobs.cfg knows nothing of it.

Plus the routes of the Miyagi view, as the browser calls them.
"""

import json
import time

import pytest

from app import backup_cycle as bc
from app import backups as b
from app import miyagi as mi
from app import replication as rep
from app import replication_monitor as rm

MIYAGI_CONF = """target=rpool/repl/pve21
source=root@192.168.168.21
sshport=22
tag=bashclub:zsync
checkzfs_prefix=miyagi-pve21-miyagi-bashclub:zsync
checkzfs_spool=1
"""
OWN_CONF = "target=tank/repl\nsource=root@10.0.0.5\ntag=bashclub:zsync\ncheckzfs_prefix=zsync\n"


# --- the zsync config belongs to whoever rewrites it -------------------------------

@pytest.mark.parametrize("values,who", [
    ({"checkzfs_prefix": "miyagi-pve21-miyagi-bashclub:zsync"}, "miyagi"),
    ({"checkzfs_prefix": '"miyagi-pve21-miyagi-x"'}, "miyagi"),
    ({"checkzfs_prefix": "zsync"}, ""),
    ({"checkzfs_prefix": "my-miyagi-like-name"}, ""),
    ({}, ""),
])
def test_a_config_stamped_by_miyagi_is_recognised(values, who):
    assert rep.managed_by(values) == who


def test_the_pair_listing_says_who_manages_each_config(monkeypatch):
    out = (f"__FILE__ /etc/bashclub/192.168.168.21.conf\n{MIYAGI_CONF}__END__\n"
           f"__FILE__ /etc/bashclub/10.0.0.5.conf\n{OWN_CONF}__END__\n")
    monkeypatch.setattr(rep, "run_command", lambda h, c, **k: {"success": True, "stdout": out, "stderr": ""})
    configs = {c["path"]: c for c in rep.list_configs({"address": "h"})["configs"]}
    assert configs["/etc/bashclub/192.168.168.21.conf"]["managed_by"] == "miyagi"
    assert configs["/etc/bashclub/10.0.0.5.conf"]["managed_by"] == ""


def test_saving_a_miyagi_config_from_the_replication_form_is_refused(monkeypatch):
    cmds = []

    def run(host, cmd, **k):
        cmds.append(cmd)
        if cmd.startswith("cat "):
            return {"success": True, "stdout": MIYAGI_CONF, "stderr": ""}
        return {"success": True, "stdout": "", "stderr": ""}
    monkeypatch.setattr(rep, "run_command", run)
    res = rep.write_config({"address": "192.168.168.250"},
                           {"target": "rpool/elsewhere", "source": "root@192.168.168.21"},
                           source="root@192.168.168.21")
    assert res["success"] is False and res["error_code"] == "managed_by_miyagi"
    assert len(cmds) == 1 and cmds[0].startswith("cat ")          # read, then nothing


def test_an_own_config_is_still_written(monkeypatch):
    cmds = []

    def run(host, cmd, **k):
        cmds.append(cmd)
        if cmd.startswith("cat "):
            return {"success": True, "stdout": OWN_CONF, "stderr": ""}
        return {"success": True, "stdout": "", "stderr": ""}
    monkeypatch.setattr(rep, "run_command", run)
    res = rep.write_config({"address": "10.0.0.9"},
                           {"target": "tank/repl", "source": "root@10.0.0.5"}, source="root@10.0.0.5")
    assert res.get("error_code") != "managed_by_miyagi" and len(cmds) > 1


# --- the monitor: no cron is not a finding for a Miyagi pair ------------------------------

def _check(monkeypatch, managed, age_hours, schedule=None):
    monkeypatch.setattr(rm, "get_cron", lambda h, source=None: {"entry": {"schedule": schedule} if schedule else None})
    newest = {"name": "x@zsync_1", "creation_ts": int(time.time() - age_hours * 3600)} if age_hours is not None else None
    monkeypatch.setattr(rm, "_newest_replica_snapshot", lambda h, ds: newest)
    return rm._check_pair({"address": "192.168.168.250", "name": "miyagi"},
                          {"path": "/etc/bashclub/192.168.168.21.conf", "source": "root@192.168.168.21",
                           "target": "rpool/repl/pve21", "managed_by": managed})


@pytest.mark.parametrize("age_h,status", [(20, "ok"), (50, "warn"), (100, "crit"), (None, "pending")])
def test_a_miyagi_pair_is_judged_against_a_daily_run(monkeypatch, age_h, status):
    snap = _check(monkeypatch, "miyagi", age_h)
    assert snap["status"] == status and snap["managed_by"] == "miyagi"
    assert snap["interval_seconds"] == 86400


def test_an_own_pair_without_cron_still_says_so(monkeypatch):
    assert _check(monkeypatch, "", None)["status"] == "no_schedule"


# --- the backup column: the run is the job --------------------------------------------------

NOW_VOL = int(time.time()) - 3600


def _backed_up_without_job(monkeypatch, covers):
    def run(host, command, timeout=30, cache_ttl=0):
        if command == "hostname":
            return {"success": True, "stdout": "pve21\n", "stderr": ""}
        if "/storage --content backup" in command:
            return {"success": True, "stderr": "", "stdout": json.dumps(
                [{"storage": "backup", "type": "pbs", "enabled": 1, "active": 1}])}
        if "/content --content backup" in command:
            return {"success": True, "stderr": "", "stdout": json.dumps(
                [{"volid": "backup:backup/vm/100/x", "vmid": "100", "ctime": NOW_VOL, "size": 1,
                  "format": "pbs-vm", "subtype": "qemu", "verification": {"state": "ok"}}])}
        if "jobs.cfg" in command:
            return {"success": True, "stdout": "", "stderr": ""}      # read fine, no job at all
        return {"success": False, "stdout": "", "stderr": "unexpected"}
    monkeypatch.setattr(b, "run_command", run)
    calls = []
    monkeypatch.setattr(bc, "run_covers_backups", lambda host, cache_ttl=300: calls.append(1) or covers)
    return b.host_backup_states({"address": "192.168.168.21"}, vmids=["100", "101"]), calls


def test_without_a_run_the_missing_job_is_still_a_warning(monkeypatch):
    res, calls = _backed_up_without_job(monkeypatch, covers=False)
    assert res["states"]["100"]["reason"] == "no_job" and calls == [1]


def test_a_recent_run_stands_in_for_the_job(monkeypatch):
    res, _ = _backed_up_without_job(monkeypatch, covers=True)
    st = res["states"]["100"]
    assert (st["state"], st["reason"], st["covered_by"]) == (b.STATE_OK, "ok", ["miyagi"])
    assert res["states"]["101"]["reason"] == "none"               # a guest without any backup stays red


def test_a_host_with_ordinary_jobs_is_not_asked_about_a_run(monkeypatch):
    def run(host, command, timeout=30, cache_ttl=0):
        if command == "hostname":
            return {"success": True, "stdout": "pve21\n", "stderr": ""}
        if "/storage --content backup" in command:
            return {"success": True, "stdout": "[]", "stderr": ""}
        return {"success": True, "stdout": "", "stderr": ""}
    monkeypatch.setattr(b, "run_command", run)
    monkeypatch.setattr(bc, "run_covers_backups", lambda *a, **k: pytest.fail("must not be asked"))
    b.host_backup_states({"address": "h"}, vmids=["100"])


def test_a_stale_backup_part_covers_nothing(monkeypatch):
    monkeypatch.setattr(bc, "get_source_config", lambda a: {"max_age_hours": 26})
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: {"backup": {"stale": True}})
    assert bc.run_covers_backups({"address": "h"}) is False
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: {"backup": {"stale": False}})
    assert bc.run_covers_backups({"address": "h"}) is True
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: None)
    assert bc.run_covers_backups({"address": "h"}) is False


# --- "still on" is only a finding for a host that should be off --------------------------------

def test_shutdown_is_expected_only_when_a_config_says_so(monkeypatch, tmp_path):
    monkeypatch.setattr(mi, "PAIRS_FILE", str(tmp_path / "p.json"))
    monkeypatch.setattr(mi, "DATA_DIR", str(tmp_path))
    assert mi.shutdown_expected("192.168.168.250") is False        # never seen
    mi._save_pairs({"192.168.168.250": {"seen": 1, "pairs": [{"shutdown": "no"}, {"shutdown": "yes"}]},
                    "192.168.168.251": {"seen": 1, "pairs": [{"shutdown": "no"}]}})
    assert mi.shutdown_expected("192.168.168.250") is True
    assert mi.shutdown_expected("192.168.168.251") is False


def test_a_host_meant_to_stay_on_is_not_reported_for_staying_on(monkeypatch, tmp_path):
    from datetime import datetime
    monkeypatch.setattr(bc, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(bc, "CONFIG_FILE", str(tmp_path / "c.json"))
    hosts = [{"address": "10.0.0.21"}, {"address": "10.0.0.250", "wol_mac": "aa:bb:cc:dd:ee:ff"}]
    monkeypatch.setattr(bc, "load_hosts", lambda: hosts)
    monkeypatch.setattr(bc, "_probe", lambda h: True)
    monkeypatch.setattr(bc, "_sample", lambda h: None)
    monkeypatch.setattr(bc, "_audit", lambda *a, **k: None)
    import app.wol as wol
    monkeypatch.setattr(wol, "wake_mac", lambda mac, hosts=None, skip_address=None: {"success": True, "mac": mac})
    bc.set_source_config("10.0.0.21", {"backup_host": "10.0.0.250",
                                       "wake": {"enabled": True, "time": "19:00"}})
    mon = datetime(2026, 12, 7, 19, 2)
    for expected, flagged in ((False, False), (True, True)):
        cfg = bc.load_config()
        cfg["state"] = {}
        bc.save_config(cfg)
        monkeypatch.setattr(bc, "_shutdown_expected", lambda a, e=expected: e)
        bc._tick(mon, mon.timestamp())                              # wake
        bc._tick(mon, mon.timestamp() + 7 * 3600)                   # past the expected hours
        st = bc.load_config()["state"]["10.0.0.21"]
        assert ("still_on_since_wake" in st) is flagged


# --- the routes of the view ------------------------------------------------------------------------

HOSTS = [{"address": "192.168.168.21", "name": "pve21"},
         {"address": "192.168.168.250", "name": "miyagi", "standby": True, "wol_mac": "aa:bb:cc:dd:ee:ff"}]
H = {"X-CSRF-Token": "tok"}


@pytest.fixture
def client(monkeypatch):
    import app.main as m
    monkeypatch.setattr(m, "audit_log", lambda *a, **k: None)
    monkeypatch.setattr(m, "_find_host", lambda addr: next((h for h in HOSTS if h["address"] == addr), None))
    monkeypatch.setattr(m, "load_hosts", lambda: HOSTS)
    m.app.config["TESTING"] = True
    c = m.app.test_client()
    with c.session_transaction() as s:
        s["authenticated"] = True
        s["sid"] = m.session_open("admin")
        s["csrf_token"] = "tok"
    return c


def test_the_config_route_validates_and_never_echoes_the_secret(client, monkeypatch):
    seen = {}

    def write(host, source, values):
        seen.update(host=host["address"], source=source)
        return {"success": True, "config_path": "/etc/miyagi-backup/192.168.168.21.conf",
                "values": {"ZSYNC": "yes"}, "foreign": [], "extra": [], "secret_set": True, "exists": True}
    monkeypatch.setattr(mi, "write_config", write)
    body = {"host": "192.168.168.250", "source": "192.168.168.21", "values": {"ZFSTRGT": "rpool/repl/pve21"}}
    assert client.post("/api/miyagi/config", json=body).status_code == 403          # no CSRF token
    r = client.post("/api/miyagi/config", json=body, headers=H)
    assert r.status_code == 200 and seen == {"host": "192.168.168.250", "source": "192.168.168.21"}
    assert "PBS_PASSWORD" not in r.get_data(as_text=True)


def test_a_refused_value_comes_back_as_400_with_the_key(client, monkeypatch):
    monkeypatch.setattr(mi, "run_command", lambda *a, **k: pytest.fail("must not run"))
    r = client.post("/api/miyagi/config", headers=H, json={
        "host": "192.168.168.250", "source": "192.168.168.21",
        "values": {"ZFSTRGT": "rpool/repl/a", "PBSHOST": "pbs", "ZPUSHLABEL": "x'; reboot #"}})
    assert r.status_code == 400 and "ZPUSHLABEL" in r.get_json()["error"]


@pytest.mark.parametrize("body,code", [
    ({"host": "10.9.9.9", "source": "192.168.168.21"}, 404),
    ({"host": "192.168.168.250", "source": "10.9.9.9"}, 404),
    ({"host": "192.168.168.250", "source": "192.168.168.250"}, 400),
    ({"host": "192.168.168.250"}, 400),                                # config needs a source
])
def test_hosts_must_be_registered_and_different(client, body, code):
    assert client.post("/api/miyagi/config", json=dict(body, values={}), headers=H).status_code == code


def test_the_schedule_route_passes_order_and_refuses_junk(client, monkeypatch):
    seen = {}
    monkeypatch.setattr(mi, "set_schedule",
                        lambda host, order, shutdown, on_boot=True, safety_time="":
                        seen.update(order=order, shutdown=shutdown, on_boot=on_boot, safety=safety_time)
                        or {"success": True, "order": order, "cron": [], "shutdown": shutdown})
    bad = client.post("/api/miyagi/schedule", headers=H, json={"host": "192.168.168.250", "order": "x"})
    assert bad.status_code == 400 and seen == {}
    ok = client.post("/api/miyagi/schedule", headers=H, json={
        "host": "192.168.168.250", "order": ["/etc/miyagi-backup/192.168.168.21.conf"],
        "shutdown": True, "on_boot": False, "safety_time": "19:05"})
    assert ok.status_code == 200
    assert seen == {"order": ["/etc/miyagi-backup/192.168.168.21.conf"], "shutdown": True,
                    "on_boot": False, "safety": "19:05"}


def test_the_run_route_starts_or_joins(client, monkeypatch):
    calls = []
    monkeypatch.setattr(mi, "run_async", lambda host, source=None: calls.append(source) or ("t1", len(calls) > 1))
    a = client.post("/api/miyagi/run", headers=H, json={"host": "192.168.168.250", "source": "192.168.168.21"}).get_json()
    c = client.post("/api/miyagi/run", headers=H, json={"host": "192.168.168.250"}).get_json()
    assert a == {"success": True, "task_id": "t1"} and c["already_running"] is True
    assert calls == ["192.168.168.21", None]


def test_the_pairs_route_adds_the_cycle_state(client, monkeypatch):
    monkeypatch.setattr(mi, "list_pairs", lambda hosts: [
        {"source": "192.168.168.21", "backup_host": "192.168.168.250", "backup_name": "miyagi", "stale": True},
        {"source": "10.5.5.5", "backup_host": "192.168.168.250", "backup_name": "miyagi", "stale": True}])
    monkeypatch.setattr(bc, "load_config", lambda: {"sources": {}, "state": {
        "192.168.168.21": {"status": "failed", "last_check": 5}}})
    pairs = client.get("/api/miyagi/pairs").get_json()["pairs"]
    assert (pairs[0]["cycle_status"], pairs[0]["source_registered"]) == ("failed", True)
    assert (pairs[1]["cycle_status"], pairs[1]["source_registered"]) == ("", False)


def test_the_status_route_reads_the_pair_only_when_the_backup_host_answers(client, monkeypatch):
    monkeypatch.setattr(mi, "status", lambda host: {"reachable": False, "installed": False})
    monkeypatch.setattr(mi, "read_config", lambda *a: pytest.fail("must not read"))
    monkeypatch.setattr(mi, "source_facts", lambda src: {"reachable": True, "storages": []})
    r = client.get("/api/miyagi/status?host=192.168.168.250&source=192.168.168.21").get_json()
    assert r["reachable"] is False and "config" not in r and r["source"]["reachable"] is True
    assert r["backup"] == {"address": "192.168.168.250", "name": "miyagi", "standby": True,
                           "wol_mac": "aa:bb:cc:dd:ee:ff"}


def test_the_view_carries_the_credit_and_the_link_in_both_languages():
    import os
    import re
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(root, "app", "static", "js", "i18n.js"), encoding="utf-8") as f:
        i18n = f.read()
    credits = re.findall(r"^\s+miy_credit: \"(.*)\",$", i18n, re.M)
    assert len(credits) == 2 and all("sysops GmbH" in c and "Miyagi©" in c for c in credits)
    # the menu entry reads the same in both languages
    assert re.findall(r"^\s+nav_miyagi: \"(.*)\",$", i18n, re.M) == ["Miyagi© by sysops"] * 2
    with open(os.path.join(root, "app", "static", "js", "app.js"), encoding="utf-8") as f:
        js = f.read()
    assert 'const MIYAGI_URL = "https://sysops.de";' in js
    assert 'rel: "noopener noreferrer"' in js
    assert 'className: "sysops-btn", href: MIYAGI_URL' in js       # a button, not a bare text link
    with open(os.path.join(root, "app", "templates", "index.html"), encoding="utf-8") as f:
        assert 'data-view="miyagi"' in f.read()

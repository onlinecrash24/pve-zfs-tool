"""The backup cycle of a pull setup (Miyagi workflow), read from the source.

The backup server is off between runs, so it cannot be asked how the last run
went. The run leaves local-check files in the Checkmk spool directory of the
source; this tool reads them in Checkmk's place. File names and line formats
below are taken from the scripts as written (bashclub/miyagi-pbs-zfs and
miyagi-backup-v3) -- not from a live run, which is why the raw lines stay
visible in the result.

The rules: a source that could not be asked gets no verdict; a stale run is
"missed" whatever it said back then; a notification goes out when the verdict
changes, not on every pass.
"""

from datetime import datetime

import pytest

from app import backup_cycle as bc

HOUR = 3600
NOW = 1_800_000_000

CHECKPBS_V3 = ["<<<local>>>",
               "0 DailyPBS - Daily Backup erfolgreich",
               "0 PBS_Guest_100 - Backup erfolgreich (Dauer: 00:05:23)",
               "0 PBS_Guest_101 - Backup erfolgreich (Dauer: 00:00:41)"]
CHECKPBS_FAILED = ["<<<local>>>",
                   "2 DailyPBS - Daily Backup FEHLGESCHLAGEN",
                   "0 PBS_Guest_100 - Backup erfolgreich (Dauer: 00:05:23)",
                   "2 PBS_Guest_101 - Backup fehlgeschlagen: ERROR: Backup of VM 101 failed - exit code 1"]
CHECKPBS_OLD_SCRIPT = ["<<<local>>>", "0 DailyPBS - Daily Backup"]
CHECKMAINT = ["<<<local>>>",
              "0 PBS_Prune - Prune-Job s-1a2b auf 192.168.168.252: TASK OK",
              "0 PBS_GC - Garbage Collection auf 192.168.168.252: TASK OK",
              "2 PBS_Verify - Verify Backup auf 192.168.168.252: TASK ERROR: verification failed"]
CHECKZFS = ["<<<local>>>",
            "0 miyagi-pve21-miyagi-bashclub:zsync:rpool/data/vm-100-disk-0 age=3600;90000;120000 ok",
            "1 miyagi-pve21-miyagi-bashclub:zsync:rpool/data/vm-101-disk-0 age=95000;90000;120000 snapshot too old",
            "P miyagi-pve21-miyagi-bashclub:zsync:rpool/data/subvol-102-disk-0 age=10 computed elsewhere"]


def _listing(*files, hostname="pve21", head="@@DIR"):
    """Build the collect script's output. files: (name, mtime, lines|None)."""
    out = [f"@@HOST {hostname}", head]
    for name, mtime, lines in files:
        if lines is None:
            out.append(f"@@FILE {mtime} 48211 - {name}")
        else:
            out.append(f"@@FILE {mtime} 120 L {name}")
            out.extend(lines)
            out.append("")
    out.append("@@END")
    return "\n".join(out)


def _state(*files, now=NOW, max_age=26):
    return bc.cycle_state(bc.parse_spool_listing(_listing(*files)), now=now, max_age_hours=max_age)


# --- names -------------------------------------------------------------------

@pytest.mark.parametrize("name,local,kind,partner", [
    ("1200000_checkpbs", True, "checkpbs", ""),
    ("90000_checkpbs", True, "checkpbs", ""),                     # the older script
    ("700000_pve21_checkmaint", True, "checkmaint", ""),
    ("100000_miyagi-pve21-miyagi", False, "piggyback", "miyagi"),
    ("100000_miyagi-pve21-backup-host", False, "piggyback", "backup-host"),
    ("100000_miyagi-pve21-miyagi-bashclub:zsync", True, "checkzfs", "miyagi"),
    ("100000_miyagi-pve21-miyagi-bashclub:zsync-198-ssd", True, "checkzfs", "miyagi"),
    ("100000_miyagi-pve21-miyagi_piggyback_external", False, "piggyback", "miyagi"),
    ("90000_checkpbs_local", True, "other", ""),                 # lives on the backup host
    ("1200000_checkpbs", False, "other", ""),                    # no local header: not ours
    ("some_other_plugin", True, "other", ""),
    ("600_mk_logwatch", True, "other", ""),
])
def test_spool_names_are_told_apart(name, local, kind, partner):
    c = bc.classify_spool_name(name, local, hostname="pve21")
    assert (c["kind"], c["partner"]) == (kind, partner)


def test_the_max_age_in_the_name_is_reported():
    assert bc.classify_spool_name("1200000_checkpbs", True)["max_age"] == 1200000


# --- the listing ----------------------------------------------------------------

def test_the_listing_keeps_content_only_for_local_check_files():
    lst = bc.parse_spool_listing(_listing(
        ("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3),
        ("100000_miyagi-pve21-miyagi", NOW - HOUR, None)))
    assert lst["hostname"] == "pve21" and lst["dir"] == "ok" and lst["complete"] is True
    assert lst["files"][0]["lines"][1] == "0 DailyPBS - Daily Backup erfolgreich"
    assert lst["files"][1] == {"name": "100000_miyagi-pve21-miyagi", "mtime": NOW - HOUR,
                               "size": 48211, "local": False, "lines": []}


def test_a_missing_directory_and_a_file_in_its_place_are_told_apart():
    assert bc.parse_spool_listing("@@HOST pve21\n@@NODIR\n")["dir"] == "missing"
    assert bc.parse_spool_listing("@@HOST pve21\n@@NOTADIR\n")["dir"] == "not_a_dir"


def test_a_cut_off_listing_is_not_complete():
    text = _listing(("1200000_checkpbs", NOW, CHECKPBS_V3)).replace("@@END", "")
    assert bc.parse_spool_listing(text)["complete"] is False


def test_the_collect_script_only_reads_and_names_the_directory():
    script = bc.collect_script()
    assert bc.SPOOL_DIR in script
    for word in ("rm ", "mkdir", "chmod", "mv ", "tee ", "touch"):
        assert word not in script, word
    import re
    # the only redirections are stderr to /dev/null
    assert set(re.findall(r"\d?>+\s*[^>\s\")]+", script.replace("<<<local>>>", ""))) == {"2>/dev/null"}


# --- local checks ------------------------------------------------------------------

def test_local_check_lines_are_parsed_generically():
    checks = bc.parse_local_checks(CHECKZFS + ["garbage", "", '1 "Quoted Name" - text here'])
    assert [c["state"] for c in checks] == [0, 1, None, 1]
    assert checks[0]["service"].endswith("vm-100-disk-0")
    assert checks[3] == {"state": 1, "service": "Quoted Name", "text": "text here"}


# --- the verdict -----------------------------------------------------------------------

def test_no_files_is_none_not_a_fault():
    st = _state()
    assert st["status"] == "none" and st["last_run"] == 0 and st["raw"] == []


def test_a_recent_clean_run_is_ok():
    st = _state(("1200000_checkpbs", NOW - 2 * HOUR, CHECKPBS_V3),
                ("100000_miyagi-pve21-miyagi", NOW - HOUR, None))
    assert st["status"] == "ok" and st["partner"] == "miyagi"
    assert st["last_run"] == NOW - HOUR and st["shutdown"] == {"ts": NOW - HOUR}
    assert st["backup"]["guests"]["101"]["text"].startswith("Backup erfolgreich")
    assert st["problems"] == []


def test_the_older_script_without_per_guest_lines_still_reads():
    st = _state(("90000_checkpbs", NOW - HOUR, CHECKPBS_OLD_SCRIPT))
    assert st["status"] == "ok" and st["backup"]["guests"] == {}


def test_a_failed_backup_is_failed_and_names_the_guest():
    st = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_FAILED))
    assert st["status"] == "failed" and st["problems"] == ["backup_failed"]
    assert st["backup"]["guests"]["101"]["state"] == 2


def test_a_run_older_than_the_limit_is_missed_whatever_it_said():
    st = _state(("1200000_checkpbs", NOW - 27 * HOUR, CHECKPBS_FAILED))
    assert st["status"] == "missed" and st["problems"] == ["no_recent_run"]


def test_the_number_in_the_file_name_is_not_the_threshold():
    # 1200000 s would let a run sit for almost fourteen days.
    st = _state(("1200000_checkpbs", NOW - 5 * 24 * HOUR, CHECKPBS_V3))
    assert st["status"] == "missed"


def test_a_part_that_was_not_renewed_is_a_warning_not_its_old_green():
    st = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3),
                ("100000_miyagi-pve21-miyagi-bashclub:zsync", NOW - 50 * HOUR, CHECKZFS[:2]))
    assert st["status"] == "warn" and st["problems"] == ["replication_not_renewed"]


def test_replication_lines_are_counted_and_the_bad_ones_listed():
    st = _state(("100000_miyagi-pve21-miyagi-bashclub:zsync", NOW - HOUR, CHECKZFS))
    rep = st["replication"]
    assert rep["counts"] == {"ok": 1, "warn": 1, "crit": 0, "unknown": 1} and rep["total"] == 3
    assert [c["state"] for c in rep["bad"]] == [1, None]
    assert st["status"] == "warn" and st["problems"] == ["replication_warn"]


def test_pbs_only_without_replication_is_judged_on_what_exists():
    st = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3))
    assert st["status"] == "ok" and st["replication"] is None


def test_a_failed_verify_on_the_maintenance_day_fails_the_cycle():
    st = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3),
                ("700000_pve21_checkmaint", NOW - HOUR, CHECKMAINT))
    assert st["status"] == "failed" and st["problems"] == ["maintenance_failed"]
    assert st["maintenance"]["verify"]["text"].endswith("verification failed")


def test_maintenance_has_its_own_weekly_limit():
    ok = [ln.replace("2 PBS_Verify", "0 PBS_Verify") for ln in CHECKMAINT]
    fresh = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3),
                   ("700000_pve21_checkmaint", NOW - 6 * 24 * HOUR, ok))
    overdue = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3),
                     ("700000_pve21_checkmaint", NOW - 9 * 24 * HOUR, ok))
    assert fresh["status"] == "ok"
    assert overdue["status"] == "warn" and overdue["problems"] == ["maintenance_overdue"]


def test_the_newest_file_of_a_kind_speaks():
    # A changed max-age setting leaves the old file behind under its old name.
    st = _state(("90000_checkpbs", NOW - 30 * HOUR, CHECKPBS_FAILED),
                ("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3))
    assert st["status"] == "ok"


def test_the_raw_lines_stay_visible():
    st = _state(("1200000_checkpbs", NOW - HOUR, CHECKPBS_V3))
    assert st["raw"][0]["name"] == "1200000_checkpbs" and st["raw"][0]["lines"] == CHECKPBS_V3


# --- reading -----------------------------------------------------------------------------

def test_an_unreachable_source_gets_no_verdict(monkeypatch):
    monkeypatch.setattr(bc, "run_command", lambda h, c, **k: {"success": False, "stdout": ""})
    assert bc.read_cycle({"address": "h"}) is None


def test_a_cut_off_answer_gets_no_verdict(monkeypatch):
    monkeypatch.setattr(bc, "run_command",
                        lambda h, c, **k: {"success": True, "stdout": "@@HOST pve21\n@@DIR\n"})
    assert bc.read_cycle({"address": "h"}) is None


@pytest.mark.parametrize("stdout,ok,state", [
    ("__SPOOL_OK__\n", True, "exists"),
    ("__SPOOL_CREATED__\n", True, "created"),
    ("__SPOOL_NOTADIR__\n", False, "not_a_dir"),
    ("", False, "error"),
])
def test_the_spool_directory_is_created_but_a_file_in_its_place_never_replaced(monkeypatch, stdout, ok, state):
    cmds = []
    monkeypatch.setattr(bc, "run_command",
                        lambda h, c, **k: cmds.append(c) or {"success": True, "stdout": stdout, "stderr": ""})
    res = bc.ensure_spool_dir({"address": "h"})
    assert (res["success"], res["state"]) == (ok, state)
    assert "rm " not in cmds[0] and "mkdir -p" in cmds[0]


# --- config --------------------------------------------------------------------------------

@pytest.fixture
def store(monkeypatch, tmp_path):
    monkeypatch.setattr(bc, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(bc, "CONFIG_FILE", str(tmp_path / "backup_cycle.json"))
    hosts = [{"address": "10.0.0.21", "name": "pve21"},
             {"address": "10.0.0.250", "name": "miyagi", "wol_mac": "aa:bb:cc:dd:ee:ff"}]
    monkeypatch.setattr(bc, "load_hosts", lambda: hosts)
    return hosts


def test_config_roundtrip_and_defaults(store):
    assert bc.get_source_config("10.0.0.21")["monitor"] is False
    clean = bc.set_source_config("10.0.0.21", {
        "monitor": True, "max_age_hours": 30, "backup_host": "10.0.0.250",
        "wake": {"enabled": True, "time": "19:05", "weekdays": [0, 2, 4]}})
    assert clean["wake"] == {"enabled": True, "mac": "", "time": "19:05",
                             "weekdays": [0, 2, 4], "expect_within_hours": 6.0}
    assert bc.get_source_config("10.0.0.21") == clean
    assert bc.load_config()["state"]["10.0.0.21"]["monitor_since"] > 0
    assert bc.wake_mac_for(clean) == "aa:bb:cc:dd:ee:ff"        # from the registered host


def test_a_typed_mac_wakes_a_host_that_is_not_registered(store):
    clean = bc.set_source_config("10.0.0.21", {
        "wake": {"enabled": True, "mac": "3C-EC-EF-12-34-56", "time": "19:00"}})
    assert clean["wake"]["mac"] == "3c:ec:ef:12:34:56" and clean["backup_host"] == ""
    assert bc.wake_mac_for(clean) == "3c:ec:ef:12:34:56"


@pytest.mark.parametrize("data,msg", [
    ({"max_age_hours": 0}, "max_age_hours"),
    ({"max_age_hours": "x"}, "numbers"),
    ({"wake": {"time": "25:00"}}, "HH:MM"),
    ({"wake": {"time": "19:00\n20:00"}}, "HH:MM"),
    ({"wake": {"weekdays": [7]}}, "weekdays"),
    ({"wake": {"weekdays": "mon"}}, "weekdays"),
    ({"wake": {"mac": "aa:bb; reboot"}}, "MAC"),
    ({"wake": {"enabled": True}}, "MAC address or a registered"),
    ({"wake": {"enabled": True, "mac": "aa:bb:cc:dd:ee:ff", "weekdays": []}}, "weekday"),
    ({"backup_host": "10.9.9.9"}, "not a registered host"),
    ({"wake": {"expect_within_hours": 500}}, "expect_within_hours"),
])
def test_odd_config_is_refused_and_nothing_stored(store, data, msg):
    with pytest.raises(ValueError, match=msg):
        bc.set_source_config("10.0.0.21", data)
    assert bc.load_config()["sources"] == {}


def test_forgetting_a_source_drops_config_and_state(store):
    bc.set_source_config("10.0.0.21", {"monitor": True})
    bc.forget_source("10.0.0.21")
    assert bc.load_config() == {"sources": {}, "state": {}}


# --- the clock ---------------------------------------------------------------------------------

WAKE = {"enabled": True, "mac": "aa:bb:cc:dd:ee:ff", "time": "19:00",
        "weekdays": [0, 1, 2, 3, 4], "expect_within_hours": 6}
MON = datetime(2026, 12, 7, 19, 2)                       # a Monday


def test_wake_fires_at_the_time_once_per_day():
    assert bc.wake_due(WAKE, 0, MON) is True
    assert bc.wake_due(WAKE, 0, MON.replace(hour=18, minute=59)) is False
    assert bc.wake_due(WAKE, MON.timestamp(), MON.replace(hour=22)) is False     # done today
    assert bc.wake_due(WAKE, MON.timestamp(), datetime(2026, 12, 8, 19, 0)) is True


def test_wake_skips_other_weekdays_and_a_disabled_schedule():
    assert bc.wake_due(WAKE, 0, datetime(2026, 12, 12, 19, 30)) is False         # Saturday
    assert bc.wake_due(dict(WAKE, enabled=False), 0, MON) is False


def test_a_missed_window_is_caught_up_the_same_day_only():
    assert bc.wake_due(WAKE, 0, MON.replace(hour=23, minute=40)) is True
    assert bc.wake_due(WAKE, 0, datetime(2026, 12, 8, 0, 10)) is False           # Tuesday, before 19:00


def test_next_wake_is_today_tomorrow_or_after_the_weekend():
    assert bc.next_wake(WAKE, 0, MON.replace(hour=12)) == int(MON.replace(hour=19, minute=0).timestamp())
    done = bc.next_wake(WAKE, MON.timestamp(), MON.replace(hour=21))
    assert done == int(datetime(2026, 12, 8, 19, 0).timestamp())
    fri = datetime(2026, 12, 11, 19, 30)
    assert bc.next_wake(WAKE, fri.timestamp(), fri) == int(datetime(2026, 12, 14, 19, 0).timestamp())
    assert bc.next_wake(dict(WAKE, enabled=False), 0, MON) is None


def _cyc(status="ok", last_run=NOW - HOUR, problems=None):
    return {"status": status, "last_run": last_run, "problems": problems or []}


def test_nothing_ever_seen_is_pending_then_missed():
    cfg = {"max_age_hours": 26, "wake": {}}
    early = bc.judge(_cyc("none", 0), {"monitor_since": NOW - HOUR}, cfg, now=NOW)
    late = bc.judge(_cyc("none", 0), {"monitor_since": NOW - 27 * HOUR}, cfg, now=NOW)
    assert early["status"] == "pending"
    assert late == {"status": "missed", "problems": ["no_run_ever"]}


def test_woken_without_a_new_result_is_missed_before_the_max_age():
    cfg = {"max_age_hours": 26, "wake": {"expect_within_hours": 6}}
    st = {"last_wake": NOW - 7 * HOUR}
    v = bc.judge(_cyc("ok", last_run=NOW - 20 * HOUR), st, cfg, now=NOW)
    assert v == {"status": "missed", "problems": ["no_run_after_wake"]}
    within = bc.judge(_cyc("ok", last_run=NOW - 20 * HOUR), {"last_wake": NOW - 2 * HOUR}, cfg, now=NOW)
    assert within["status"] == "ok"
    reported = bc.judge(_cyc("ok", last_run=NOW - 5 * HOUR), st, cfg, now=NOW)
    assert reported["status"] == "ok"


def test_a_backup_host_that_stayed_up_is_a_warning():
    cfg = {"max_age_hours": 26, "wake": {"expect_within_hours": 6}}
    st = {"last_wake": NOW - 7 * HOUR, "still_on_since_wake": NOW - 7 * HOUR}
    v = bc.judge(_cyc("ok", last_run=NOW - 5 * HOUR), st, cfg, now=NOW)
    assert v == {"status": "warn", "problems": ["backup_host_still_on"]}


# --- the tick ---------------------------------------------------------------------------------------

@pytest.fixture
def world(store, monkeypatch):
    w = {"wakes": [], "notes": [], "cycle": _cyc("ok"), "probe": False, "samples": [], "audits": []}

    def wake_mac(mac, hosts=None, skip_address=None):
        w["wakes"].append((mac, skip_address))
        return {"success": True, "mac": mac, "sent_local": True, "relays": []}
    import app.wol as wol
    monkeypatch.setattr(wol, "wake_mac", wake_mac)
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: w["cycle"])
    monkeypatch.setattr(bc, "_notify",
                        lambda host, verdict, cycle, resolved: w["notes"].append(
                            ("resolved" if resolved else verdict["status"], host["address"])))
    monkeypatch.setattr(bc, "_probe", lambda host: w["probe"])
    monkeypatch.setattr(bc, "_sample", lambda host: w["samples"].append(host["address"]))
    monkeypatch.setattr(bc, "_audit", lambda *a, **k: w["audits"].append(a[0]))
    return w


def _ts(dt):
    return dt.timestamp()


def test_the_tick_wakes_once_and_records_it(world):
    bc.set_source_config("10.0.0.21", {"backup_host": "10.0.0.250",
                                       "wake": dict(WAKE, mac="")})
    bc._tick(MON, _ts(MON))
    bc._tick(MON.replace(minute=7), _ts(MON) + 300)
    assert world["wakes"] == [("aa:bb:cc:dd:ee:ff", "10.0.0.250")]
    assert world["audits"] == ["backup_cycle.wake"]
    assert bc.load_config()["state"]["10.0.0.21"]["last_wake"] == int(_ts(MON))


def test_the_woken_backup_host_is_sampled_once_when_it_answers(world):
    bc.set_source_config("10.0.0.21", {"backup_host": "10.0.0.250", "wake": dict(WAKE, mac="")})
    bc._tick(MON, _ts(MON))                              # woken, not up yet
    assert world["samples"] == []
    world["probe"] = True
    bc._tick(MON, _ts(MON) + 300)
    bc._tick(MON, _ts(MON) + 600)
    assert world["samples"] == ["10.0.0.250"]


def test_notifications_go_out_on_change_only(world):
    bc.set_source_config("10.0.0.21", {"monitor": True})
    t0 = _ts(MON)
    quiet = MON.replace(hour=3)                           # no wake in play
    world["cycle"] = _cyc("failed", problems=["backup_failed"])
    bc._tick(quiet, t0)
    bc._tick(quiet, t0 + 1000)                            # still failed: silent
    world["cycle"] = _cyc("missed", problems=["no_recent_run"])
    bc._tick(quiet, t0 + 2000)                            # a different kind of bad
    world["cycle"] = _cyc("ok")
    bc._tick(quiet, t0 + 3000)
    bc._tick(quiet, t0 + 4000)
    assert world["notes"] == [("failed", "10.0.0.21"), ("missed", "10.0.0.21"),
                              ("resolved", "10.0.0.21")]


def test_recovery_is_only_announced_after_an_announced_fault(world):
    bc.set_source_config("10.0.0.21", {"monitor": True})
    bc._tick(MON.replace(hour=3), _ts(MON))
    assert world["notes"] == []


def test_the_source_is_read_at_most_every_quarter_hour(world, monkeypatch):
    bc.set_source_config("10.0.0.21", {"monitor": True})
    reads = []
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: reads.append(1) or _cyc("ok"))
    t0 = _ts(MON)
    for dt in (0, 300, 600, 900, 1200):
        bc._tick(MON.replace(hour=3), t0 + dt)
    assert len(reads) == 2


def test_an_unreachable_source_changes_nothing_and_notifies_nobody(world):
    bc.set_source_config("10.0.0.21", {"monitor": True})
    world["cycle"] = None
    bc._tick(MON.replace(hour=3), _ts(MON))
    assert world["notes"] == [] and "status" not in bc.load_config()["state"]["10.0.0.21"]


def test_a_source_marked_expected_offline_is_not_judged(world, store):
    store[0]["standby"] = True
    bc.set_source_config("10.0.0.21", {"monitor": True})
    world["cycle"] = _cyc("failed", problems=["backup_failed"])
    bc._tick(MON.replace(hour=3), _ts(MON))
    assert world["notes"] == []


def test_monitoring_switched_off_reads_nothing(world, monkeypatch):
    bc.set_source_config("10.0.0.21", {"monitor": False})
    monkeypatch.setattr(bc, "read_cycle", lambda *a, **k: pytest.fail("must not read"))
    bc._tick(MON.replace(hour=3), _ts(MON))


def test_the_event_is_registered_everywhere():
    from app.notifications import DEFAULT_CONFIG
    assert DEFAULT_CONFIG["events"]["backup_cycle"] is True


# --- the routes ---------------------------------------------------------------------------------

@pytest.fixture
def client(store, monkeypatch):
    import app.main as m
    monkeypatch.setattr(m, "audit_log", lambda *a, **k: None)
    monkeypatch.setattr(m, "_find_host", lambda addr: next(
        (h for h in store if h["address"] == addr), None))
    monkeypatch.setattr(m, "load_hosts", lambda: store)
    monkeypatch.setattr(bc, "start_scheduler", lambda: None)
    m.app.config["TESTING"] = True
    c = m.app.test_client()
    with c.session_transaction() as s:
        s["authenticated"] = True
        s["sid"] = m.session_open("admin")
        s["csrf_token"] = "tok"
    return c


H = {"X-CSRF-Token": "tok"}


def test_the_overview_route_carries_cycle_config_and_next_wake(client, monkeypatch):
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: _cyc("ok"))
    bc.set_source_config("10.0.0.21", {"backup_host": "10.0.0.250", "wake": dict(WAKE, mac="")})
    data = client.get("/api/backup-cycle?host=10.0.0.21").get_json()
    assert data["readable"] is True and data["cycle"]["status"] == "ok"
    assert data["wake_mac"] == "aa:bb:cc:dd:ee:ff" and data["next_wake"] > 0
    assert data["config"]["wake"]["time"] == "19:00"


def test_an_unreadable_source_is_reported_as_such_not_as_a_status(client, monkeypatch):
    monkeypatch.setattr(bc, "read_cycle", lambda host, **k: None)
    data = client.get("/api/backup-cycle?host=10.0.0.21").get_json()
    assert data["readable"] is False and "cycle" not in data


def test_saving_the_config_needs_the_csrf_token_and_validates(client):
    body = {"host": "10.0.0.21", "monitor": True, "wake": {"enabled": True, "time": "7pm",
                                                           "mac": "aa:bb:cc:dd:ee:ff"}}
    assert client.post("/api/backup-cycle/config", json=body).status_code == 403
    bad = client.post("/api/backup-cycle/config", json=body, headers=H)
    assert bad.status_code == 400 and "HH:MM" in bad.get_json()["error"]
    body["wake"]["time"] = "19:00"
    ok = client.post("/api/backup-cycle/config", json=body, headers=H)
    assert ok.status_code == 200 and ok.get_json()["config"]["monitor"] is True


def test_wake_now_uses_the_configured_mac_and_fails_cleanly_without_one(client, monkeypatch):
    import app.wol as wol
    sent = []
    monkeypatch.setattr(wol, "wake_mac", lambda mac, hosts=None, skip_address=None:
                        sent.append(mac) or {"success": True, "mac": mac, "sent_local": True})
    none = client.post("/api/backup-cycle/wake", json={"host": "10.0.0.21"}, headers=H)
    assert none.status_code == 400 and sent == []
    bc.set_source_config("10.0.0.21", {"wake": {"mac": "3c:ec:ef:12:34:56"}})
    ok = client.post("/api/backup-cycle/wake", json={"host": "10.0.0.21"}, headers=H)
    assert ok.status_code == 200 and sent == ["3c:ec:ef:12:34:56"]


def test_removing_a_host_forgets_its_cycle(client, monkeypatch):
    import app.main as m
    bc.set_source_config("10.0.0.21", {"monitor": True})
    monkeypatch.setattr(m, "remove_host", lambda addr: (True, "ok"))
    monkeypatch.setattr("app.monitor.clear_host_state", lambda addr: 0)
    client.delete("/api/hosts", json={"address": "10.0.0.21"}, headers=H)
    assert bc.load_config()["sources"] == {}

"""Backup state from the node's task log, for a storage that is switched off.

In a pull setup the backup server wakes for its run and the PBS storage on the
source stays disabled in between. The storage then cannot be listed, and every
guest used to read "unknown" for ever. PVE keeps a task with a log for each
vzdump run regardless; that log says which guests finished and which failed.

What the log cannot say -- whether the backup still exists, whether it
verified -- is why the result is marked ``source: tasklog`` and never claims a
verification, and why a storage that *can* be listed is never second-guessed
from here.
"""

import json

import pytest

from app import backups as b

HOUR = 3600
NOW = 1_800_000_000

UPID_A = "UPID:pve21:0001A2B3:0C0FFEE0:6933A000:vzdump::root@pam:"
UPID_B = "UPID:pve21:0001A2B4:0C0FFEE1:69324E80:vzdump:101:backup@pbs!miyagi:"

LOG_ALL = [
    "INFO: starting new backup job: vzdump --all 1 --storage backup --mode snapshot "
    "--node pve21 --exclude 99999 --notes-template '{{guestname}}' --pbs-change-detection-mode metadata",
    "INFO: Starting Backup of VM 100 (qemu)",
    "INFO: Backup started at 2026-12-06 19:05:02",
    "INFO: Finished Backup of VM 100 (00:05:23)",
    "INFO: Backup finished at 2026-12-06 19:10:25",
    "INFO: Starting Backup of VM 101 (lxc)",
    "ERROR: Backup of VM 101 failed - command 'lxc-freeze' failed: exit code 1",
    "INFO: Failed at 2026-12-06 19:10:40",
    "INFO: Backup job finished with errors",
]


def _log_json(lines):
    return json.dumps([{"n": i + 1, "t": t} for i, t in enumerate(lines)])


def _tasks(*rows):
    return json.dumps([{"upid": u, "type": "vzdump", "starttime": end - 600,
                        "endtime": end, "status": st, "node": "pve21", "user": "root@pam"}
                       for u, end, st in rows])


# --- parsers ----------------------------------------------------------------

def test_the_log_names_its_storage_and_each_guests_outcome():
    parsed = b.parse_vzdump_log(LOG_ALL)
    assert parsed == {"storage": "backup", "guests": {"100": True, "101": False}}


def test_a_log_without_a_storage_is_not_attributed():
    parsed = b.parse_vzdump_log(["INFO: starting new backup job: vzdump 100 --mode snapshot",
                                 "INFO: Finished Backup of VM 100 (00:00:09)"])
    assert parsed["storage"] is None and parsed["guests"] == {"100": True}


def test_the_last_line_about_a_guest_wins():
    parsed = b.parse_vzdump_log(["INFO: starting new backup job: vzdump 100 --storage=pbs",
                                 "ERROR: Backup of VM 100 failed - timeout",
                                 "INFO: Finished Backup of VM 100 (00:01:00)"])
    assert parsed == {"storage": "pbs", "guests": {"100": True}}


def test_the_task_list_keeps_finished_vzdump_tasks_newest_first():
    text = json.dumps([
        {"upid": UPID_B, "type": "vzdump", "endtime": NOW - 30 * HOUR, "status": "OK"},
        {"upid": UPID_A, "type": "vzdump", "endtime": NOW - HOUR, "status": "OK"},
        {"upid": UPID_A.replace("6933A000", "6933A001"), "type": "vzdump", "status": ""},   # running
        {"upid": "UPID:pve21:1:2:3:qmstart:100:root@pam:", "type": "qmstart", "endtime": NOW},
    ])
    assert [t["upid"] for t in b.parse_task_list(text)] == [UPID_A, UPID_B]


@pytest.mark.parametrize("upid", [
    UPID_A + "; rm -rf /",
    UPID_A + "\nrm -rf /",
    "UPID:pve21:1:2:3:vzdump::root@pam:$(id):",
    "UPID:pve21:1:2:3:vzdump::root pam:",
    "",
])
def test_a_prepared_upid_never_reaches_a_command_line(upid):
    text = json.dumps([{"upid": upid, "type": "vzdump", "endtime": NOW, "status": "OK"}])
    assert b.parse_task_list(text) == []


def test_logs_are_split_at_the_marker_and_foreign_heads_dropped():
    out = (f"noise\n{b._TASK_MARK}{UPID_A}\n{_log_json(LOG_ALL)}\n\n"
           f"{b._TASK_MARK}not-a-upid\n[]\n"
           f"{b._TASK_MARK}{UPID_B}\n\n")                  # pvesh failed: empty body
    logs = b.parse_task_logs(out)
    assert set(logs) == {UPID_A, UPID_B}
    assert logs[UPID_A] == LOG_ALL and logs[UPID_B] == []


# --- the verdict ---------------------------------------------------------------

def _unknown(*vmids):
    return b.guest_backup_states({}, vmids=list(vmids), unknown=True)


def test_a_finished_run_makes_the_guest_green_and_says_where_it_knows_it_from():
    st = b.apply_task_evidence(_unknown("100"), {"100": {"ts": NOW - 2 * HOUR, "ok": True,
                                                         "storage": "backup", "upid": UPID_A}},
                               now=NOW)["100"]
    assert st["state"] == b.STATE_OK and st["reason"] == "tasklog_ok"
    assert st["source"] == "tasklog" and st["storages"] == ["backup"]
    assert st["covered"] is True                      # no jobs.cfg entry needed
    assert "newest_verify" not in st                  # nothing is claimed about verification


def test_a_failed_run_is_red():
    st = b.apply_task_evidence(_unknown("101"), {"101": {"ts": NOW - HOUR, "ok": False,
                                                         "storage": "backup", "upid": UPID_A}},
                               now=NOW)["101"]
    assert st["state"] == b.STATE_BAD and st["reason"] == "tasklog_failed"


@pytest.mark.parametrize("age_h,state,reason", [
    (35, b.STATE_OK, "tasklog_ok"),
    (37, b.STATE_WARN, "stale_warn"),
    (169, b.STATE_BAD, "stale_crit"),
])
def test_age_is_judged_with_the_same_thresholds(age_h, state, reason):
    st = b.apply_task_evidence(_unknown("100"), {"100": {"ts": NOW - age_h * HOUR, "ok": True,
                                                         "storage": "backup", "upid": UPID_A}},
                               now=NOW)["100"]
    assert (st["state"], st["reason"]) == (state, reason)


def test_a_guest_without_evidence_stays_unknown_never_red():
    states = b.apply_task_evidence(_unknown("100", "102"),
                                   {"100": {"ts": NOW - HOUR, "ok": True,
                                            "storage": "backup", "upid": UPID_A}}, now=NOW)
    assert states["102"]["state"] == b.STATE_UNKNOWN


def test_a_newer_volume_on_a_readable_storage_keeps_the_verdict():
    seen = {"100": {"state": b.STATE_OK, "reason": "ok", "newest": NOW - HOUR,
                    "count": 3, "storages": ["nfs-bk"]}}
    out = b.apply_task_evidence(seen, {"100": {"ts": NOW - 5 * HOUR, "ok": True,
                                               "storage": "backup", "upid": UPID_A}}, now=NOW)
    assert out["100"]["reason"] == "ok" and "source" not in out["100"]


def test_a_failure_on_the_offline_storage_does_not_undo_a_good_backup_elsewhere():
    seen = {"100": {"state": b.STATE_OK, "reason": "ok", "newest": NOW - 5 * HOUR,
                    "count": 3, "storages": ["nfs-bk"]}}
    out = b.apply_task_evidence(seen, {"100": {"ts": NOW - HOUR, "ok": False,
                                               "storage": "backup", "upid": UPID_A}}, now=NOW)
    assert out["100"]["state"] == b.STATE_OK


# --- collection ------------------------------------------------------------------

def _router(storages, tasks=None, logs=None, content=None, seen=None):
    def run(host, command, timeout=30, cache_ttl=0):
        if seen is not None:
            seen.append(command)
        if command == "hostname":
            return {"success": True, "stdout": "pve21\n", "stderr": ""}
        if "/storage --content backup" in command:
            return {"success": True, "stdout": json.dumps(storages), "stderr": ""}
        if "/content --content backup" in command:
            return {"success": True, "stdout": json.dumps(content or []), "stderr": ""}
        if "jobs.cfg" in command:
            return {"success": True, "stdout": "", "stderr": ""}
        if "/tasks --typefilter vzdump" in command:
            if tasks is None:
                return {"success": False, "stdout": "", "stderr": "500"}
            return {"success": True, "stdout": tasks, "stderr": ""}
        if command.startswith("for u in "):
            return {"success": True, "stdout": logs or "", "stderr": ""}
        return {"success": False, "stdout": "", "stderr": "unexpected: " + command}
    return run


DISABLED = [{"storage": "backup", "type": "pbs", "enabled": 0, "active": 0}]


def test_a_disabled_storage_is_answered_from_the_task_log(monkeypatch):
    now = __import__("time").time()
    seen = []
    monkeypatch.setattr(b, "run_command", _router(
        DISABLED, tasks=_tasks((UPID_A, int(now - HOUR), "job errors")),
        logs=f"{b._TASK_MARK}{UPID_A}\n{_log_json(LOG_ALL)}\n", seen=seen))
    res = b.host_backup_states({"address": "h"}, vmids=["100", "101", "102"])
    assert res["states"]["100"]["reason"] == "tasklog_ok"
    assert res["states"]["101"]["reason"] == "tasklog_failed"
    assert res["states"]["102"]["state"] == b.STATE_UNKNOWN
    assert res["tasklog"] == {"used": True, "known": True, "storages": ["backup"]}
    assert res["unreadable"] == [{"storage": "backup", "error": "disabled"}]
    loop = next(c for c in seen if c.startswith("for u in "))
    assert f"for u in {UPID_A};" in loop and "/nodes/pve21/tasks/" in loop


def test_a_token_user_in_the_upid_is_quoted_for_the_shell(monkeypatch):
    now = __import__("time").time()
    seen = []
    monkeypatch.setattr(b, "run_command", _router(
        DISABLED, tasks=_tasks((UPID_B, int(now - HOUR), "OK")), logs="", seen=seen))
    b.host_backup_states({"address": "h"}, vmids=["101"])
    loop = next(c for c in seen if c.startswith("for u in "))
    assert f"for u in '{UPID_B}';" in loop            # the "!" must not reach history expansion


def test_a_readable_storage_is_never_second_guessed(monkeypatch):
    seen = []
    monkeypatch.setattr(b, "run_command", _router(
        [{"storage": "backup", "type": "pbs", "enabled": 1, "active": 1}], seen=seen))
    res = b.host_backup_states({"address": "h"}, vmids=["100"])
    assert not any("/tasks" in c for c in seen)
    assert res["tasklog"] == {"used": False, "known": False, "storages": []}
    assert res["states"]["100"]["reason"] == "none"       # really no backup there


def test_a_run_to_another_storage_is_no_evidence(monkeypatch):
    now = __import__("time").time()
    other = [ln.replace("--storage backup", "--storage local") for ln in LOG_ALL]
    monkeypatch.setattr(b, "run_command", _router(
        DISABLED, tasks=_tasks((UPID_A, int(now - HOUR), "OK")),
        logs=f"{b._TASK_MARK}{UPID_A}\n{_log_json(other)}\n"))
    res = b.host_backup_states({"address": "h"}, vmids=["100"])
    assert res["states"]["100"]["state"] == b.STATE_UNKNOWN
    assert res["tasklog"]["used"] is False and res["tasklog"]["known"] is True


def test_an_unreadable_task_list_leaves_everything_unknown(monkeypatch):
    monkeypatch.setattr(b, "run_command", _router(DISABLED, tasks=None))
    res = b.host_backup_states({"address": "h"}, vmids=["100"])
    assert res["states"]["100"]["state"] == b.STATE_UNKNOWN
    assert res["tasklog"]["known"] is False


def test_tasks_older_than_the_critical_window_are_not_read(monkeypatch):
    now = __import__("time").time()
    seen = []
    monkeypatch.setattr(b, "run_command", _router(
        DISABLED, tasks=_tasks((UPID_A, int(now - 200 * HOUR), "OK")), seen=seen))
    res = b.host_backup_states({"address": "h"}, vmids=["100"])
    assert not any(c.startswith("for u in ") for c in seen)
    assert res["states"]["100"]["state"] == b.STATE_UNKNOWN


def test_the_newest_run_speaks_for_a_guest(monkeypatch):
    now = __import__("time").time()
    older = ["INFO: starting new backup job: vzdump 101 --storage backup",
             "INFO: Finished Backup of VM 101 (00:00:40)"]
    monkeypatch.setattr(b, "run_command", _router(
        DISABLED,
        tasks=_tasks((UPID_B, int(now - 26 * HOUR), "OK"), (UPID_A, int(now - HOUR), "job errors")),
        logs=(f"{b._TASK_MARK}{UPID_A}\n{_log_json(LOG_ALL)}\n"
              f"{b._TASK_MARK}{UPID_B}\n{_log_json(older)}\n")))
    res = b.host_backup_states({"address": "h"}, vmids=["101"])
    assert res["states"]["101"]["reason"] == "tasklog_failed"   # yesterday's success is older

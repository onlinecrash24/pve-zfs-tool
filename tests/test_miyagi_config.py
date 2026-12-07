"""The Miyagi(c) config file: written by the tool, executed by root.

``miyagi-backup.sh`` does ``source "$CONFIG_FILE"``. Whatever ends up in that
file runs as root on the backup host, so the expensive mistakes come first
here: a value that carries a quote, a ``$``, a backtick or a line break must
never be written, whatever key it claims to belong to. What the tool does not
understand it leaves exactly as it found it, and the PBS password never
travels back to the browser.
"""

import base64
import re

import pytest

from app import miyagi as mi

# config.example of miyagi-backup-v3, as published.
EXAMPLE = """#Edit all Variables for best Experience

UPDATES='yes'                # Proxmox VE und PBS Updates nach dem Lauf
SHUTDOWN='no'                # System nach Ausführung herunterfahren?
DYNROUTE='yes'             # DYNroute ja oder nein?
DDNS_GATEWAY='192.168.66.1' # DYNDNS Gateway
DDNS_SERVER='1.1.1.1'   #DNS Server extern
REBOOT='no'                  # Reboot nach Update?

# Quelle (Proxmox VE System, das gesichert wird)
SOURCEPORT='22'                  # SSH-Port, normalerweise 22
SOURCEHOST='192.168.50.200'      # IP des Quell-Proxmox-Servers
SOURCEUSER='root'                # SSH-User für SOURCEHOST

# Replikation (ZFS)
ZFSTRGT='rpool-ssd1/repl/pve200'          # Zielpfad für Replikation

# ZFS Zsync Replikation
ZSYNC='yes'                                # ZSYNC aktivieren (ja/nein)
ZPUSHTAG='bashclub:zsync-198-ssd'         # Benutzer-Tag für ZFS
ZPUSHMINKEEP='3'                          # Mindestens zu behaltende Snapshots
ZPUSHKEEP='14'                            # Snapshots mit dem Tag, die behalten werden
ZPUSHLABEL='zsync-rz'                     # Suffix für Snapshot-Autoengine
ZPUSHFILTER='hourly|daily|weekly|monthly' # Weitere Filter (leer lassen oder Muster wie daily| weekly etc.)

# Backup mit Proxmox Backup Server
BACKUPSERVER='no'                         # Backup via PBS aktivieren?
MAINTDAY='7'                              # Wartungstag (1=Mo, 7=So)
PBSHOST='192.168.50.199'                  # IP des Proxmox Backup Servers
PBSPORT='22'                              # SSH-Port PBS
PBSUSER='root'                            # SSH-User für PBSHOST
PBSBACKUP_STATUS='86400'                  # Warnung ab 24h (86400s)
PBS_REPO_USER='root@pam'                  # PBS-User oder API-Token-ID
PBS_PASSWORD='s3cret-token-value'         # Passwort oder API-Token-Secret zu PBS_REPO_USER
BACKUPSTORE='backup'                      # Datastore auf Quell-Proxmox
BACKUPSTOREPBS='backup'                   # Datastore auf PBS
BACKUPEXCLUDE='10,3252,3253,3254'         # VM/CT-IDs, die vom Backup ausgeschlossen sind
REPLEXCLUDE="$BACKUPEXCLUDE"              # Diese auch von Replikation ausschließen
#FLEECING_STORAGE=''                       # Optional: Storage-ID für vzdump --fleecing
#VZDUMP_BWLIMIT=''                         # Optional: vzdump --bwlimit in KiB/s
#VZDUMP_IONICE=''                          # Optional: vzdump --ionice Priorität

# External Piggyback Host
EPIGGYBACK='no'                     # Piggyback-Daten an Monitoring-Ziel senden?
EPIGGYBACK_HOST='192.168.66.10'    # Monitoring-Zielhost für Piggyback
"""

GOOD = {"SOURCEHOST": "192.168.168.21", "ZFSTRGT": "rpool/repl/pve21", "PBSHOST": "192.168.168.252",
        "BACKUPSERVER": "yes"}


# --- nothing dangerous gets through, whatever the key --------------------------------

EVIL = ["x'; rm -rf / #", "$(reboot)", "`id`", "a b", "a;b", "a\nb", "a\n", "$HOME",
        "a\\b", 'a"b', "a&b", "a>b", "a|b|", "ä", "\t"]


@pytest.mark.parametrize("key", list(mi.FIELDS))
@pytest.mark.parametrize("evil", EVIL)
def test_no_key_accepts_a_shell_character(key, evil):
    with pytest.raises(ValueError):
        mi.validate_values(dict(GOOD, **{key: evil}), keys=tuple(mi.FIELDS))


def test_every_validator_is_a_closed_character_set():
    # The proof that the parametrised test above is not luck: no pattern can
    # match a quote, a dollar, a backtick, a backslash or whitespace at all.
    for key, (validator, _d, _e) in mi.FIELDS.items():
        for ch in "'\"$`\\ \n\t;&<>(){}":
            assert not validator.fullmatch(ch), (key, ch)
            assert not validator.fullmatch("a" + ch + "a"), (key, ch)
            assert not validator.fullmatch("1" + ch), (key, ch)


def test_required_keys_and_ranges():
    with pytest.raises(ValueError, match="SOURCEHOST is required"):
        mi.validate_values(dict(GOOD, SOURCEHOST=""))
    with pytest.raises(ValueError, match="ZFSTRGT"):
        mi.validate_values(dict(GOOD, ZFSTRGT="rpool"))             # a bare pool is no target
    with pytest.raises(ValueError, match="SOURCEPORT"):
        mi.validate_values(dict(GOOD, SOURCEPORT="70000"))
    with pytest.raises(ValueError, match="MAINTDAY"):
        mi.validate_values(dict(GOOD, MAINTDAY="8"))
    with pytest.raises(ValueError, match="DDNS"):
        mi.validate_values(dict(GOOD, DYNROUTE="yes"))
    with pytest.raises(ValueError, match="do nothing"):
        mi.validate_values(dict(GOOD, ZSYNC="no", BACKUPSERVER="no"))


def test_defaults_fill_what_the_script_requires():
    clean = mi.validate_values(GOOD)
    # miyagi-backup.sh aborts when one of these is empty.
    for key in ("SOURCEPORT", "BACKUPSERVER", "ZSYNC", "MAINTDAY", "UPDATES", "SOURCEHOST",
                "ZFSTRGT", "ZPUSHTAG", "ZPUSHMINKEEP", "ZPUSHKEEP", "ZPUSHLABEL", "PBSHOST",
                "PBSPORT", "BACKUPSTORE", "BACKUPSTOREPBS", "BACKUPEXCLUDE", "REPLEXCLUDE",
                "DYNROUTE", "REBOOT"):
        assert clean[key] != "", key
    assert "SHUTDOWN" not in clean                         # belongs to the schedule


def test_the_config_also_satisfies_the_published_script():
    # bashclub/miyagi-backup lists these as required and aborts when one is
    # empty: ZFSROOT, ZFSSECOND and DDNS_GATEWAY even without DYNROUTE.
    clean = mi.validate_values(GOOD)
    for key in ("ZFSROOT", "ZFSSECOND", "DDNS_GATEWAY", "PBS_NAMESPACE"):
        assert clean[key] == "none", key
    with pytest.raises(ValueError, match="DDNS"):
        mi.validate_values(dict(GOOD, DYNROUTE="yes", DDNS_GATEWAY="none", DDNS_SERVER="1.1.1.1"))


def test_a_key_the_form_does_not_send_keeps_its_value(host_fs):
    host_fs["files"]["/etc/miyagi-backup/192.168.168.21.conf"] = (
        "ZFSROOT='rpool/data'\nZFSSECOND='rpool-hdd/data'\nMAINTDAY='3'\n")
    mi.write_config(BACKUP, "192.168.168.21", dict(GOOD))
    text = _written(host_fs["cmds"][-1])
    assert "ZFSROOT='rpool/data'" in text and "ZFSSECOND='rpool-hdd/data'" in text
    assert "MAINTDAY='3'" in text


def test_replication_only_gets_a_placeholder_pbs_host():
    clean = mi.validate_values({"SOURCEHOST": "10.0.0.21", "ZFSTRGT": "rpool/repl/a",
                                "BACKUPSERVER": "no"})
    assert clean["PBSHOST"] == "none"


# --- reading ----------------------------------------------------------------------------

def test_the_upstream_example_is_read_as_published():
    p = mi.parse_config(EXAMPLE)
    assert p["values"]["ZPUSHFILTER"] == "hourly|daily|weekly|monthly"
    assert p["values"]["ZPUSHTAG"] == "bashclub:zsync-198-ssd"
    assert p["values"]["REPLEXCLUDE"] == "10,3252,3253,3254"     # upstream's own reference
    assert p["foreign"] == []
    assert p["secret_set"] is True
    assert "PBS_PASSWORD" not in p["values"] and "PBS_PASSWORD" not in p["extra"]
    assert p["extra"] == ["PBSBACKUP_STATUS", "PBS_REPO_USER", "EPIGGYBACK", "EPIGGYBACK_HOST"]
    assert "FLEECING_STORAGE" not in p["values"]                 # only a commented template


@pytest.mark.parametrize("line", [
    'ZFSTRGT="$(cat /etc/target)"',
    "ZFSTRGT=`cat /etc/target`",
    'ZFSTRGT="rpool/$POOLNAME"',
    "ZFSTRGT='rpool/a''b'",
    "ZFSTRGT=rpool/a; reboot",
    'ZFSTRGT="rpool/a" "b"',
])
def test_anything_but_a_plain_literal_is_foreign_and_stays_as_written(line):
    p = mi.parse_config(line + "\n")
    assert p["foreign"] == ["ZFSTRGT"] and "ZFSTRGT" not in p["values"]
    text = mi.serialize_config(mi.validate_values(GOOD), p)
    assert line in text.splitlines()
    assert "ZFSTRGT='rpool/repl/pve21'" not in text            # not rewritten, not duplicated


def test_bare_and_double_quoted_literals_are_read():
    p = mi.parse_config('UPDATES=yes\nZSYNC="no"   # aus\nMAINTDAY=6\n')
    assert p["values"] == {"UPDATES": "yes", "ZSYNC": "no", "MAINTDAY": "6"}


def test_the_last_assignment_wins_as_in_the_shell():
    assert mi.parse_config("MAINTDAY='1'\nMAINTDAY='6'\n")["values"]["MAINTDAY"] == "6"


# --- writing --------------------------------------------------------------------------------

def test_a_new_file_holds_every_key_as_a_single_quoted_literal():
    clean = mi.validate_values(GOOD)
    clean["SHUTDOWN"] = "no"
    text = mi.serialize_config(clean)
    assert "sysops" in text.splitlines()[0]
    for line in text.splitlines():
        if not line.startswith("#"):
            assert re.fullmatch(r"[A-Z_]+='[^'$`\\\s]*'", line), line
    assert mi.parse_config(text)["values"] == clean            # round trip


def test_rewriting_keeps_comments_unknown_keys_and_the_secret():
    existing = mi.parse_config(EXAMPLE)
    clean = mi.validate_values(dict(GOOD, MAINTDAY="6", FLEECING_STORAGE="local-zfs"))
    text = mi.serialize_config(clean, existing)
    lines = text.splitlines()
    assert "PBS_PASSWORD='s3cret-token-value'         # Passwort oder API-Token-Secret zu PBS_REPO_USER" in lines
    assert "EPIGGYBACK_HOST='192.168.66.10'    # Monitoring-Zielhost für Piggyback" in lines
    assert "MAINTDAY='6'  # Wartungstag (1=Mo, 7=So)" in lines
    assert "FLEECING_STORAGE='local-zfs'" in lines               # took the template's place
    assert not any(ln.startswith("#FLEECING_STORAGE") for ln in lines)
    assert any(ln.startswith("#VZDUMP_BWLIMIT=") for ln in lines)   # still only a template
    assert lines[0] == "#Edit all Variables for best Experience"
    # nothing lost; added are only the three keys the published script wants
    assert len(lines) == len(EXAMPLE.splitlines()) + 3
    assert lines[-3:] == ["ZFSROOT='none'", "ZFSSECOND='none'", "PBS_NAMESPACE='none'"]
    assert "SHUTDOWN='no'                # System nach Ausführung herunterfahren?" in lines
    again = mi.parse_config(text)
    assert again["values"]["SOURCEHOST"] == "192.168.168.21" and again["secret_set"] is True


def test_what_leaves_the_server_has_no_raw_text_and_no_secret():
    pub = mi._public(mi.parse_config(EXAMPLE), True, "/etc/miyagi-backup/x.conf")
    assert set(pub) == {"exists", "config_path", "values", "foreign", "extra", "secret_set"}
    assert "s3cret" not in repr(pub)
    assert pub["values"]["FLEECING_STORAGE"] == ""               # default for an unset optional


# --- on the host -------------------------------------------------------------------------------

@pytest.fixture
def host_fs(monkeypatch):
    """A host with one readable file and a recorder for everything else."""
    fs = {"files": {}, "cmds": [], "write_out": "__MIYAGI_CONF_WRITTEN__\n"}

    def run(host, cmd, timeout=30, **k):
        fs["cmds"].append(cmd)
        if cmd.startswith("cat "):
            path = cmd.split()[1].strip("'")
            text = fs["files"].get(path)
            return {"success": text is not None, "stdout": text or "", "stderr": ""}
        if "base64 -d" in cmd:
            return {"success": "__MIYAGI_CONF_WRITTEN__" in fs["write_out"],
                    "stdout": fs["write_out"], "stderr": ""}
        return {"success": True, "stdout": "", "stderr": ""}
    monkeypatch.setattr(mi, "run_command", run)
    return fs


def _written(cmd):
    b64 = re.search(r"echo (\S+) \| base64 -d", cmd).group(1).strip("'")
    return base64.b64decode(b64).decode()


BACKUP = {"address": "192.168.168.250", "name": "miyagi"}


def test_the_file_is_named_after_the_source_and_checked_before_it_replaces_the_old_one(host_fs):
    res = mi.write_config(BACKUP, "192.168.168.21", dict(GOOD, SOURCEHOST="6.6.6.6"))
    assert res["success"] is True and res["config_path"] == "/etc/miyagi-backup/192.168.168.21.conf"
    write = host_fs["cmds"][-1]
    assert "bash -n \"$T\"" in write and write.index("bash -n") < write.index("mv \"$T\"")
    assert "umask 077" in write and "chmod 600" in write
    assert "cp -p /etc/miyagi-backup/192.168.168.21.conf /etc/miyagi-backup/192.168.168.21.conf.bak-" in write
    text = _written(write)
    assert "SOURCEHOST='192.168.168.21'" in text and "6.6.6.6" not in text   # the name decides
    assert "SHUTDOWN='no'" in text
    assert "values" in res and "raw" not in res


def test_a_refused_value_sends_no_write_command(host_fs):
    with pytest.raises(ValueError):
        mi.write_config(BACKUP, "192.168.168.21", dict(GOOD, ZPUSHLABEL="x'; reboot #"))
    assert host_fs["cmds"] == []


def test_a_file_that_fails_bash_n_is_reported_not_installed(host_fs):
    host_fs["write_out"] = "__MIYAGI_SYNTAX__\n"
    res = mi.write_config(BACKUP, "192.168.168.21", GOOD)
    assert res["success"] is False and "bash -n" in res["error"]


def test_shutdown_survives_a_save_from_the_form(host_fs):
    host_fs["files"]["/etc/miyagi-backup/192.168.168.21.conf"] = EXAMPLE.replace(
        "SHUTDOWN='no' ", "SHUTDOWN='yes'")
    mi.write_config(BACKUP, "192.168.168.21", dict(GOOD, SHUTDOWN="no"))
    assert "SHUTDOWN='yes'" in _written(host_fs["cmds"][-1])


def test_the_password_is_carried_over_and_never_returned(host_fs):
    host_fs["files"]["/etc/miyagi-backup/192.168.168.21.conf"] = EXAMPLE
    res = mi.write_config(BACKUP, "192.168.168.21", dict(GOOD, PBS_PASSWORD="overwritten"))
    assert "PBS_PASSWORD='s3cret-token-value'" in _written(host_fs["cmds"][-1])
    assert "overwritten" not in _written(host_fs["cmds"][-1])
    assert "s3cret" not in repr(res) and res["secret_set"] is True
    read = mi.read_config(BACKUP, "192.168.168.21")
    assert "s3cret" not in repr(read)


def test_backup_host_and_source_must_differ(host_fs):
    with pytest.raises(ValueError, match="same machine"):
        mi.write_config(BACKUP, "192.168.168.250", GOOD)
    assert host_fs["cmds"] == []


@pytest.mark.parametrize("addr", ["", "..", ".hidden", "a/b", "a b"])
def test_odd_source_addresses_do_not_become_file_names(addr):
    if addr in ("a/b", "a b"):
        assert "/" not in mi.config_name_for(addr) and " " not in mi.config_name_for(addr)
    else:
        with pytest.raises(ValueError):
            mi.config_name_for(addr)


def test_an_ipv6_source_gets_a_plain_file_name():
    assert mi.config_path_for("fd00::21") == "/etc/miyagi-backup/fd00__21.conf"

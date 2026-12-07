# Funktionen

Die vollständige Liste. Wofür das Werkzeug da ist, für wen es gedacht ist und
worauf es zugreift, steht in der [README](README_DE.md).

*[English](FEATURES.md) &middot; Deutsch*

## ZFS-Pool-Verwaltung
- **Pool-Übersicht** -- Status, IO-Statistiken, Health, Fragmentierung, Dedup-Ratio; Kapazität und Fragmentierung mit Ampel (grün/orange/rot)
- **Pool-Scrub** -- Scrubs direkt aus der UI starten mit automatischer Abschluss-Benachrichtigung
- **Pool-Trim** -- TRIM-Durchgang über die SSDs des Pools mit Abschluss-Benachrichtigung; das einmalige Gegenstück zur Eigenschaft `autotrim`, die Blöcke laufend freigibt
- **Aufbau- und Redundanzprüfung** -- Die vdev-Ebenen des Pools (Daten, SLOG, L2ARC, Special, Dedup, Reserve) aus `zpool status` geparst und als Tabelle gezeigt, mit Warnung dort, wo ein einzelner Geräteausfall alles kosten würde. Ein ungespiegelter **special**- oder **dedup**-vdev hält Metadaten, ohne die der Rest des Pools nicht lesbar ist: Fällt dieses eine Gerät aus, ist der ganze Pool verloren — und bis dahin meldet er ONLINE. Ein Stripe aus nackten Platten wird genauso markiert; ein einzelner SLOG warnt nur (der Pool übersteht ihn), L2ARC und Reserven werden gezeigt, aber nie moniert. Einmal beim Erstauftreten gemeldet, nicht in jedem Durchlauf — es ist eine strukturelle Tatsache, kein Ereignis
- **Pool-Upgrade** -- Erkennt automatisch, ob ein Feature-Upgrade verfügbar ist (grüner Button) inkl. Bestätigung vor dem Upgrade
- **Pool-History** -- Jüngste Pool-Aktivitäten einsehen
- **autotrim / autoexpand** -- Beide Pool-Properties direkt im Pool-Detail-Dialog umschalten (laufendes TRIM auf SSDs; automatisches Wachsen nach Tausch gegen ein größeres Gerät)

## Dataset-Verwaltung
- **Getrennte Ansichten** -- Filesysteme (LXC, Daten) und VM-Volumes in eigenen Bereichen mit typ-spezifischen Aktionen
- **Datasets anlegen** -- Neue Datasets mit optionalen Kompressions-Einstellungen
- **Properties** -- Alle ZFS-Dataset-Eigenschaften anzeigen und ändern

## Snapshot-Verwaltung
- **Interaktive Timeline** -- Visuelle Timeline nach Dataset gruppiert, neueste zuerst, farbkodierte Punkte (blau = neuester, auto vs. manuell unterschieden)
- **Tabellenansicht** -- Klassische Tabelle (Standard) mit Typ-Badges (zvol/filesystem), per Dropdown umschaltbar
- **Suche** -- Snapshots nach Dataset-Name filtern, in Timeline- und Tabellenansicht
- **Snapshots erstellen** -- Manuelle Snapshots mit eigenem Namen, rekursiv möglich
- **Rollback** -- Smart-Rollback erkennt VMs/LXC-Container automatisch, stoppt sie vor dem Rollback und startet sie danach neu
- **Klonen** -- Snapshots per Modal-Dialog klonen, mit Ziel-Datastore/Pool-Auswahl und editierbarem Klonnamen (Standard: `{name}_CLONE`); unterstützt Pool-übergreifendes Klonen via `zfs send | zfs recv`. Ein Clone wird als Arbeitskopie angelegt: von zfs-auto-snapshot ausgenommen und ohne Platzreservierung, so dass ein geklontes 2-TB-Volume keine 2 TB reserviert und die eigenen Snapshots des Clones nie den Ursprung festhalten
- **Gehalten-von-Badge** -- Ein Snapshot mit abhängigen Clones zeigt in Timeline und Tabelle, welches Dataset ihn hält: der Grund, warum er nicht gelöscht werden kann und zfs-auto-snapshot ihn nie ausdünnt, sichtbar vor der Verweigerung
- **Diff** -- Änderungen für Filesystem-Datasets (`zfs diff`) und zvol/VM-Snapshots (Inkrement-Send-Größen, Snapshot-Properties, Größenübersicht)
- **Löschen** -- Nur manuell angelegte Snapshots löschbar (Auto-Snapshots sind geschützt)

## Proxmox-VM/CT-Integration
- **Guest-Übersicht** -- Alle VMs und LXC-Container mit Status
- **Lifecycle-Steuerung** -- Start, sauberes Herunterfahren, Neustart und harter Stopp pro Gast (statusabhängige Buttons, Bestätigung bei eingreifenden Aktionen, im Audit-Log erfasst)
- **Per-Guest-Snapshots** -- ZFS-Snapshots zu einer bestimmten VM bzw. Container anzeigen
- **Snapshot-Klon (Linked Clone eines Gasts)** -- Eine ganze VM oder einen Container so hochbringen, wie er zu einem Zeitpunkt war: jede Disk wird zu einem Snapshot-Label nach `<pool>/clone` geklont (gleicher Pool, kein zusätzlicher Platz), der Storage registriert und ein neuer Gast mit der originalen Hardware geschrieben, aber ohne Netzwerkkarte, mit `onboot 0` und neuer UUID -- nicht gestartet. Ein Marker in der Config kennzeichnet ihn; **Klon entfernen** löscht Gast und Clones und meldet, ob die Ursprungs-Snapshots wieder frei sind. Jeder Gast ohne Marker oder mit einer Disk außerhalb des Recovery-Roots wird verweigert. Einträge, die auf den Host statt auf ein Volume zeigen (Bind-Mounts, durchgereichte Disks, PCI/USB-Geräte, serielle Host-Schnittstellen), zeigt der Dialog an und lässt sie im Klon weg; `<pool>/clone` bekommt jeden `bashclub:*`-Tag, den es erben würde, auf `exclude`, so dass keine Replikation die Klone mitnimmt; die vorgeschlagene VMID ist 9 + Original, wenn frei; ein Hold, der sich nicht lösen ließ, wird gemeldet, nie verschluckt
- **Smart-Rollback** -- Stoppt VM/LXC automatisch vor dem Rollback und startet sie danach neu
- **Replikations-Status** -- Anzeige pro Gast in der Liste: grün (alle Disks getaggt & kein Rückstand), gelb (nur manche Disks getaggt oder Quelle im Rückstand), rot (nicht repliziert); abgeleitet aus den `bashclub:zsync`-Tags plus dem Replikations-Monitor
- **LXC-Datei-Restore** -- Einzelne Dateien aus LXC-Container-Snapshots durchsuchen und wiederherstellen:
  - Mountet den Snapshot als readonly-Clone
  - Datei-Browser mit Breadcrumbs
  - Textdateien direkt im UI vorschauen
  - Einzelne Dateien oder ganze Verzeichnisse zurück in den laufenden Container restaurieren
  - Automatisches Cleanup: Restore-Clone wird beim Schließen des Browsers unmounted
- **VM-Datei-Restore** -- Dateien aus VM-Disk-Snapshots durchsuchen und herunterladen (Linux & Windows):
  - Automatisches `snapdev=visible`-Handling für zvol-Snapshot-Zugriff
  - Partitions-Erkennung via `kpartx` mit Dateisystem-Identifikation
  - Unterstützt ext4, xfs, btrfs (Linux), NTFS via ntfs-3g (Windows), vfat (EFI)
  - BitLocker/LUKS-verschlüsselte Partitionen werden erkannt und als nicht mountbar angezeigt
  - Automatisches Filtern nicht-mountbarer Typen (Swap, LVM, ZFS member, RAID, bcache, Ceph usw.)
  - Datei-Browser mit Vorschau und Download
  - Robustes Cleanup: kpartx-Mappings, dmsetup-Fallback, snapdev zurücksetzen
  - Cleanup beim Schließen des Modals, Tab-Schließen (sendBeacon) und über die Health-Seite

## Replikation (bashclub-zsync)
- **Setup-Wizard** -- Quell-/Ziel-Host-Paar → Setup → Datasets → Konfiguration → Log, mit progressiver Freischaltung
- **Grün/Rot-Vorabprüfung** -- Prüft vor dem Setup, was schon vorhanden ist (PVE, bashclub-Repo, `bashclub-zsync` installiert, SSH-Vertrauen), und führt nur die fehlenden Schritte aus
- **Ein-Klick-Einrichtung** -- Installiert `bashclub-zsync` auf **beiden** Hosts über das offizielle deb822-APT-Repo (`apt.bashclub.org/release/`, Suite aus dem Host abgeleitet: bookworm/trixie) und richtet passwortlosen SSH-Zugang vom Ziel zur Quelle ein (Key-Generierung, `ssh-keyscan` für `known_hosts`, `authorized_keys` ergänzen, BatchMode-Probe). Der Schlüssel wird mit `restrict,from="<Ziel>"` eingetragen -- kein PTY, kein Forwarding, gültig nur von der Adresse des Ziels -- und eine nackte Zeile aus einer früheren Einrichtung wird entfernt, sobald die eingeschränkte steht
- **PVE-Erkennung** -- Pro Host PVE-Versions-Badge (warnt, wenn ein Host kein Proxmox VE ist)
- **zsync-Versionskenntnis** -- Die installierte `bashclub-zsync`-Version (aus dem Paket) steht im Setup-Badge. Eine Config ohne `source` läuft in zsyncs lokalem Modus, den Upstream nach 1.0.19 entfernt hat: die Paar-Übersicht markiert sie als Warnung auf einem zsync, das ihn noch kennt, und als defekt auf einem, das ihn nicht mehr kennt, mit der Abhilfe im Tooltip. Neue Configs nutzen wie Upstream seit 1.0.19 den internen Snapshot-Motor, dessen `<label>-YYYY-MM-DD-HHMM`-Snapshots überall als automatisch gelten
- **Per-Source-Config-Dateien** -- Jedes Replikations-Paar lebt in einer eigenen `/etc/bashclub/<source-ip>.conf`, sodass mehrere Paare auf einem Ziel-Host nebeneinander existieren können (entspricht der Upstream-bashclub-Konvention)
- **Dataset-Tagging** -- Checkbox-Liste aller Quell-Datasets/Zvols; setzt bzw. entfernt die `bashclub:zsync`-User-Property (Wert `all`), damit der Upstream-Filter sie auch tatsächlich aufgreift
- **Ziel-Dataset-Helfer** -- Dropdown der vorhandenen Datasets auf dem Ziel plus „+ neu anlegen" (`zfs create -p -o com.sun:auto-snapshot=false`, Vorschlag: `rpool/repl`)
- **Vollständiges Konfigurations-Formular** -- 16 Felder analog zur Upstream-`/etc/bashclub/zsync.conf` (sshport, tag, snapshot_filter, min_keep, zfs_auto_snapshot_*, checkzfs_*); leere Felder werden beim Speichern automatisch durch Upstream-Defaults ersetzt, sodass die geschriebene Datei stets produktionsreif ist
- **Cron-Zeitplan-Verwaltung** -- Vorlagen-Dropdown (bashclub-Standard `20 0-22 * * *`, alle 15/30 Min, stündlich, 2h, 6h, täglich 03:00, frei konfigurierbar) mit Live-Preview, idempotentem Anlegen/Ersetzen/Entfernen, expliziter Reload für cron / cronie / systemd-cron
- **checkzfs-Statuspanel** -- Führt `checkzfs --source <ip>` auf dem Ziel aus und zeigt eine OK/WARN/CRIT-Übersicht plus gruppierte Tabelle; ANSI bereinigt, Filter „nur replizierte" standardmäßig aktiv. Die Replikatsuche ist auf das Ziel-Dataset des Paars begrenzt (`--replicafilter`), und beim Paar auf derselben Maschine bleibt der Zielbaum auch aus der Quellmenge heraus -- ohne das sah checkzfs jeden Datensatz doppelt (per SSH und lokal, identische Snapshot-GUIDs) und meldete jeden als kaputtes Replikat seiner selbst
- **Multi-Paar-Übersicht** -- Listet alle konfigurierten Paare des Bestands (scannt auf jedem registrierten Host `/etc/bashclub/*.conf`); pro Zeile lädt „Öffnen" das Paar in den Wizard
- **Import bestehender Configs** -- Eine Config, die außerhalb des Tools gewachsen ist -- Upstreams `zsync.conf` oder eine von Hand benannte Datei -- wird als importierbar gelistet statt ausgeblendet. Der Import zeigt zuerst, was er täte (alter Pfad, neuer `<quell-ip>.conf`-Pfad, Quelle, Ziel und jeder Cron-Eintrag aus der root-crontab **oder** `/etc/cron.d`), schreibt dann die neue Datei mit allen Werten und unbekannten Schlüsseln, übernimmt den Zeitplan und entfernt den alten Eintrag, und benennt die alte Datei mit dem Suffix `.imported-<Zeitstempel>` um. Ein bestehendes Paar wird nie überschrieben, und bei zwei Cron-Einträgen für eine Datei bleibt beides unangetastet
- **Replikations-Monitor** -- Pro Paar werden Status (OK / WARN / CRIT / wartet / kein Cron), letzter Sync und Lag direkt in der Übersicht angezeigt, abgeleitet aus dem neuesten Replikat-Snapshot gegenüber dem Cron-Intervall. Läuft alle 15 Min im bestehenden Sampler und feuert bei Statuswechsel eine `replication_lag`-Benachrichtigung. Ein Paar, dessen Quelle als „erwartet offline“ markiert ist, zeigt `standby`, statt in CRIT zu wachsen: sichtbar, nie gemeldet, und seine Rückkehr gilt nicht als Erholung
- **Replikation auf demselben Host** -- Quelle und Ziel dürfen dieselbe Maschine sein (Cross-Pool-Backup, z. B. `rpool` → `sata-pool/repl`); ein Ziel auf dem gleichen Pool wird abgelehnt (ein Replikat auf den gleichen vdevs ist kein Backup)
- **Sicheres Löschen** -- Entfernt Cron-Eintrag + Config (mit Zeitstempel-Backup); optionale Checkbox löscht zusätzlich alle `zfs-auto-snap_*`-Snapshots unterhalb des Replikat-Ziels -- Datasets und zsync-Basis-Snapshots bleiben erhalten, Top-Level-Pools werden abgelehnt

## Miyagi©

> Miyagi© ist eine geschützte Bezeichnung der [sysops GmbH](https://sysops.de). Konzept und Skript stammen von sysops — danke. Das Tool liefert das Skript nicht mit; es holt es auf dem Backup-Host aus dem Upstream-Repository und übernimmt die Handarbeit drumherum.
- **Was es ist** -- Ein Backup-Host, der die meiste Zeit aus ist: Er wacht auf, zieht die ZFS-Replikate mit bashclub-zsync, lässt die Quelle auf den Proxmox Backup Server sichern, erledigt einmal pro Woche Prune, Garbage Collection und Verify und fährt wieder herunter. Ein eigener Menüpunkt neben Replikation richtet ihn ein, betreibt und überwacht ihn
- **Einrichtung auf dem Backup-Host** -- Schritt für Schritt mit dem Zustand jedes Schritts: Skript klonen (der installierte Commit wird gezeigt), zsync und checkzfs installieren, SSH-Vertrauen zur Quelle (derselbe eingeschränkte Schlüssel wie bei der Replikation), Wake-on-LAN, „Erwartet offline“. Die Standard-Hooks von Upstream werden aufgelistet und einzeln angeboten, nie ungefragt aktiviert -- sie leeren Logs und schalten PVE-Benachrichtigungen ab. Ein Installationsverzeichnis, das jemand anders gefüllt hat, bleibt unangetastet
- **Einrichtung auf der Quelle** -- Das Ablageverzeichnis, in das der Lauf schreibt, wird angelegt (kein Checkmk-Agent nötig), der PBS-Storage wird gesucht, Datasets werden mit der Checkliste aus der Replikation markiert
- **Config als geprüfte Datei** -- `/etc/miyagi-backup/<quell-ip>.conf` wird von root per `source` ausgeführt; deshalb hat jeder Schlüssel einen eigenen Validator über einen geschlossenen Zeichenvorrat, Werte stehen als Literale in einfachen Anführungszeichen, und die Datei muss auf dem Host `bash -n` bestehen, bevor sie die alte ersetzt (die mit Zeitstempel erhalten bleibt). Zeilen, die das Tool nicht versteht -- ein mit `$(…)` gebauter Wert, unbekannte Schlüssel, Kommentare -- bleiben exakt wie geschrieben; ein PBS-Passwort in der Datei wird weder angezeigt noch geändert
- **Zeitplan** -- Ein Wrapper arbeitet alle Quellen in fester Reihenfolge ab, immer nur ein Lauf gleichzeitig, gestartet beim Hochfahren und wahlweise zu einer Sicherheitszeit. Nur die letzte Quelle trägt das Herunterfahren: Weiter vorn schnitte es alle folgenden Quellen ab
- **Laufstatus an Checkmks Stelle** -- Der Lauf hinterlegt sein Ergebnis als Local-Check-Dateien auf der Quelle; das Tool liest sie dort, der Backup-Host darf also schlafen und muss nicht einmal antworten: letzter Lauf, Backup gesamt und je Gast, Replikationsprüfung, wöchentliche Wartung, der Abschalt-Marker und die rohen Zeilen für alle, die sie sehen wollen. Eine Quelle, die nicht gefragt werden kann, bekommt kein Urteil; ein veralteter Lauf gilt als „ausgeblieben“, egal was er damals meldete
- **Überwachen und Wecken** -- Eine `backup_cycle`-Benachrichtigung, wenn ein Lauf fehlschlug, innerhalb der erwarteten Stunden ausblieb oder nach dem Wecken nichts meldete -- nur beim Wechsel, mit Entwarnung. Der Backup-Host wird nach Zeitplan geweckt (Wochentage, Uhrzeit), per eingetippter MAC oder der des eingetragenen Hosts, einmal gemessen, sobald er antwortet, damit auch ein kurzer Lauf Pool- und SMART-Zustand hinterlässt, und gemeldet, wenn er anbleibt, obwohl seine Config das Herunterfahren vorsieht
- **Betrieb** -- Eine Quelle oder alle jetzt als Hintergrund-Task ausführen (eine Verbindung, die mit dem Abschalten des Hosts endet, ist das erwartete Ende, kein Fehler), Skript-Log und Lauf-Log lesen, auf ein Update prüfen und es einspielen -- mit den Commits vorab und der alten Version zurück, falls das neue Skript nicht einmal parst
- **Was Handarbeit bleibt und was das Tool nie tut** -- Benutzer, Token und Datastore auf dem PBS brauchen dessen Zugangsdaten und werden von Hand nach einer Checkliste angelegt. Das Tool baut keine Verbindung zum Backup-Server auf: Ob der Backup-Host den PBS erreicht, wird den Backup-Host gefragt

## Disaster Recovery
- **Reverse-Sync** -- Sendet ein Replikat zurück an einen wiederhergestellten Quell-Host via `zfs send -R | ssh <quelle> zfs recv` und nutzt das beim Replikations-Setup eingerichtete SSH-Vertrauen weiter; gesendet werden nur Datasets unter den eigenen Replikationszielen des Hosts, und der neue SSH-Host-Key eines neu installierten Ziels wird zuerst angezeigt und erst übernommen, wenn du seinen Fingerprint an der Konsole des Ziels bestätigt hast
- **Host-Key bei neu installiertem Ziel** -- Ein neu aufgesetzter Ziel-Host hat einen neuen SSH-Host-Key, der die Übertragung bei strikter Prüfung abbrechen würde ("REMOTE HOST IDENTIFICATION HAS CHANGED"); eine standardmäßig aktive Option entfernt den veralteten `known_hosts`-Eintrag und liest den aktuellen Key neu ein (Fingerprint wird protokolliert). Bei einem Host-Key-Fehler weist eine gezielte Meldung auf genau diese Option hin
- **Guest-Konfiguration wiederherstellen** -- Der Reverse-Sync stellt nur die Disk wieder her; dieser Schritt spielt die VM/CT-Konfiguration (`/etc/pve/{qemu-server,lxc}/<vmid>.conf`) aus einem Host-Config-Backup zurück, damit Proxmox den Gast wieder anzeigt -- leitet VMID/Typ aus dem Replikat-Dataset ab, zeigt die Config zur Vorschau und überschreibt eine vorhandene nur nach Bestätigung
- **Replikat-Erkennung** -- Scannt jeden registrierten Host nach Replikat-Wurzeln und listet die replizierten Datasets samt ihren Snapshots
- **Flexibles Ziel** -- Registrierten Host wählen oder freie Adresse/Port/User angeben (ein neu aufgesetzter Host hat evtl. eine neue IP); das Ziel-Dataset ist mit dem Original-Quellpfad vorbelegt
- **Snapshot-Auswahl** -- Neuesten Replikat-Snapshot (Standard) oder einen älteren senden; `zfs send -R` nimmt alle Unterhierarchien und Properties mit
- **Abgesichertes Force** -- Optionales `zfs recv -F` (Rollback passend zum Stream) ist standardmäßig aus und verlangt ein Häkchen *und* eine Bestätigung, die das Dataset benennt. Was tatsächlich schützt, steht aber nicht im Browser: Der Server **verweigert** ein erzwungenes Receive, solange das Ziel noch eigene Snapshots hat — denn dann sieht die Quelle intakt aus, und Erzwingen würde Live-Daten zerstören. Diese Weigerung gilt auch für einen direkten API-Aufruf, der die Oberfläche nie berührt hat
- **Hintergrund-Task** -- Das (ggf. stundenlange) Zurücksenden läuft als Hintergrund-Job mit Live-Fortschritt, die Oberfläche bleibt bedienbar
- **Datei-Wiederherstellung** -- Einzelne Dateien werden über die bestehende Snapshots-Ansicht wiederhergestellt (beliebigen Replikat-Snapshot read-only mounten, durchsuchen, ansehen, wiederherstellen)

## Snapshot-Check
- **zfs-auto-snapshot installieren** -- Ein-Klick-Installation des Pakets (Standard-Debian, kein Extra-Repo) direkt aus der Retention-Karte, falls es auf einem Host fehlt
- **Retention-Policy-Editor** -- Konfigurierte `--keep=N`-Werte pro Ebene (frequent/hourly/daily/weekly/monthly) anzeigen **und bearbeiten**, einzelne Ebenen aktivieren/deaktivieren -- direkt in die zfs-auto-snapshot-Cron-Dateien geschrieben, mit Zeitstempel-Backup
- **Analyse pro Label** -- Snapshot-Gesamtzahl, Dataset-Anzahl, Durchschnitt pro Dataset, Alter des neuesten Snapshots
- **Gap-Erkennung** -- Identifiziert Lücken in Snapshot-Ketten, wenn diese `MAX_AGE * 1.5` übersteigen
- **Veraltete Datasets** -- Warnt, wenn Snapshots die Altersgrenzen überschreiten (frequent > 1 h, hourly > 2 h, daily > 25 h, weekly > 8 T, monthly > 32 T)
- **Count-Mismatches** -- Vergleicht tatsächliche Snapshot-Anzahl mit konfigurierter Retention (SOLL/IST); Replikat-Datasets (`com.sun:auto-snapshot=false`, z. B. zsync-Ziele) sind vom Vergleich ausgenommen, da deren Snapshot-Anzahl der Retention des *Quell*-Hosts folgt -- Stale-/Gap-Erkennung greift dort weiterhin
- **Fehlende Labels** -- Erkennt Labels, die in Cron konfiguriert sind, aber im Dataset fehlen
- **Manuelle Snapshots** -- Listet Nicht-Standard-Snapshots (die keinem bekannten Auto-Snapshot-Label entsprechen)

## Health & Monitoring
- **ARC-Statistiken** -- Cache-Effektivität mit der Trefferquote im Zentrum, inkl. Ampel (>=90 % grün, >=80 % orange, darunter rot); rohe Hits/Misses als Kontext
- **ARC-Limit-Editor** -- Laufzeit- + persistentes Limit (`/etc/modprobe.d/zfs.conf`), aktuelle Größe und Füllgrad anzeigen; neues Limit setzen mit Min-/Empfohlen-/Max-Richtwerten (Proxmox-Untergrenze `2 GiB + 1 GiB/TiB Pool`, ~25 % RAM, 50 % RAM). Schreibt die modprobe-Config mit Zeitstempel-Backup, baut die initramfs für **alle** Kernel neu (`update-initramfs -u -k all`) und setzt den Laufzeitwert sofort; `arc_max=0` setzt auf den ZFS-Standard zurück
- **Monitoring-State-Hygiene** -- Ein im DEGRADED-Zustand zerstörter/exportierter Pool wird einmal gemeldet und sein Monitoring-State bereinigt (keine ewigen Geister); die Bereinigung läuft nur bei verifizierter Pool-Liste, nie nach fehlgeschlagenem `zpool list`. Dashboard-Kacheln zählen Pools offliner Hosts ebenfalls nicht mit (Anzeige „veraltet" statt grünem ONLINE)
- **ZFS-Events** -- Aktuelle ZFS-Kernel-Events
- **SMART-Status** -- Festplattenzustand aller Laufwerke pro Pool (aufgelöst via `/dev/disk/by-id/`); Ein-Klick-Installation von `smartmontools`, falls es fehlt (Temperatur-/Verschleiß-Trends je Platte unter Metriken)
- **LXC-Restore-Clone-Cleanup** -- Übrig gebliebene Restore-Mount-Datasets mit einem Klick entfernen
- **VM-Zvol-Restore-Sessions** -- Übersicht aktiver Mounts, kpartx-Mappings und snapdev-Status mit Einzel-Unmount und Sammel-Cleanup
- **Scheduled-Tasks-Übersicht** -- Zeigt aktive AI-Report-Schedules (per Host und kombiniert) mit nächster/letzter Ausführung
- **ZDB-Tiefendiagnose** -- Automatische `zdb`-Analyse für DEGRADED/FAULTED-Pools (Block-Statistiken, Disk-Labels)

## Historische Metriken (Trends)
- **Background-Sampler** -- Erfasst alle 15 Minuten pro Host Pool-Kapazität, Fragmentierung, Allokation, Health und Dedup-Ratio
- **SMART je Platte** -- Temperatur (Ampel nach Medientyp -- HDD 45/55 °C, SSD/NVMe 60/70 °C), SMART-Gesundheit, Verschleiß/percentage-used, reallocated/pending Sektoren und Betriebsstunden für jede physische Platte, samt Temperatur-Trend-Chart; `smartmontools` bei Bedarf inline installierbar. Kacheln sind nach Seriennummer geschlüsselt, eine Ersatzplatte mit demselben Kernelnamen erbt also nicht die Kurve der alten; eine Platte, die im letzten Durchlauf fehlt, wird als solche markiert und ihre Historie lässt sich per Klick löschen -- nur ihre eigenen Zeilen, bis zur letzten Sichtung
- **SQLite-Speicherung** -- Konfigurierbare Retention (Standard 90 Tage für Metriken, 365 fürs Audit-Log -- `METRICS_RETENTION_DAYS` / `AUDIT_RETENTION_DAYS`) in `/app/data/pvezfs.db`; jeden Zyklus automatisch getrimmt mit WAL-Checkpoint-Truncate, damit das Volume beschränkt bleibt
- **Inline-Trend-Charts** -- Theme-fähiges Inline-SVG (Flächen-Gradient, kein externes JS): Kapazität %, Fragmentierung %, Allokiert GB und Platten-Temperatur je Platte
- **Einstellbarer Zeitbereich** -- 6 h / 24 h / 7 T / 30 T / 90 T
- **Sample Now** -- Sofortige Messung auslösen, z. B. nach Hinzufügen eines neuen Hosts

## Audit-Log
- **Zustandsändernde Aktionen protokolliert** -- Login Erfolg/Fehler, Host hinzufügen/entfernen, Pool Scrub/Upgrade, Dataset erstellen/löschen/setzen, Snapshot erstellen/löschen/rollback/klonen, Auto-Snapshot-Toggle, Datei- & Zvol-Restores, Cache-Invalidation, Speichern von Notification-/AI-Einstellungen
- **Erfasste Felder** -- Timestamp, User, IP, Host, Action-Code, Ziel, JSON-Details, Erfolgs-Flag
- **Filterbare UI** -- Nach Action, User, aktuellem Host oder nur Fehlern filtern
- **SQLite-basiert** -- Indiziert für schnelle Queries, persistent über Neustarts hinweg

## Performance
- **SSH-Verbindungs-Pool** -- Verbindungen werden pro (Thread, Host) wiederverwendet statt pro Kommando neu aufgebaut: Health-Check vor Reuse (120 s Idle-TTL), ein transparenter Reconnect bei gestorbener wiederverwendeter Verbindung, Kommando-Timeouts führen nie zur Doppel-Ausführung. SFTP-Downloads (Host-Backups) nutzen denselben Pool. Abschaltbar mit `SSH_POOL=0`
- **SSH-Command-Cache** -- TTL-basierter In-Memory-Cache (15–300 s) für lesende ZFS-Abfragen reduziert SSH-Round-Trips auf aktiven Seiten drastisch; Schreibvorgänge invalidieren den Cache für den betroffenen Host automatisch
- **Gebündelte Reads** -- Mehrwert-Abfragen (z. B. die sechs Werte des ARC-Editors) laufen in einem einzigen SSH-Round-Trip
- **Cache-Stats-API** -- `/api/cache/stats` zeigt Hit-Rate und Anzahl Einträge für Ops-Transparenz

## Benachrichtigungen
- **Telegram** -- Benachrichtigungen via Telegram-Bot, PDF-Reports als Dokumente
- **Gotify** -- Benachrichtigungen via selbst gehostetem Gotify-Server (nur Text)
- **Matrix** -- Benachrichtigungen via Matrix-Raum (Client-Server-API v3), PDF-Reports als `m.file`-Anhänge
- **Email (SMTP)** -- Benachrichtigungen und PDF-Reports an einen oder mehrere Empfänger; STARTTLS, SSL/TLS oder Klartext
- **Webhook** -- Je Ereignis ein JSON-Dokument an einen beliebigen HTTP-Endpunkt. Der Body ist eine editierbare Vorlage mit Platzhaltern (`{{title}}`, `{{severity}}`, `{{state_code}}`, `{{key}}`, …), die als JSON geparst und innerhalb der String-Werte gefüllt wird — ein Anführungszeichen in einer Nachricht kann sie nie zerbrechen, und ein Platzhalter, der den ganzen Wert bildet, behält seinen Typ. Ein generisches Dokument und eine Slack-Form liegen als Startvorlagen bei; Teams, Discord, n8n oder eine Monitoring-Brücke brauchen nur eine andere Vorlage. Ereignispaare (Host offline/online, Pool defekt/erholt) teilen sich einen Korrelationsschlüssel und tragen `new`/`resolved`, so dass ein Empfänger den Alarm schließen kann, den er geöffnet hat
- **Scrub-Monitor** -- Background-Thread erkennt Scrub-Abschluss und sendet automatisch eine Benachrichtigung
- **Live-Dashboard** -- Die Startseite zeigt Host-Status, Pool-Health, Kapazität, freien Platz und eine lineare-Regressions-Prognose „voll in X Tagen" auf Basis der 30-Tage-Messdaten
- **Kapazitäts-Prognose** -- `/api/forecast?host=...&pool=...` liefert die geschätzten Tage, bis der Pool zu 100 % belegt ist (Least-Squares auf `alloc_bytes`)
- **Prometheus-Exporter** -- `/metrics` im Prometheus-Text-Format (opt-in: Env-Variable `PROMETHEUS_TOKEN` setzen; Zugriff via `Authorization: Bearer <token>` oder `?token=`). Exponiert Host-Erreichbarkeit, Pool size/alloc/free/capacity/fragmentation, Pool-Health (one-hot), I/O-Fehlersummen, Kapazitäts-Prognose und Scrape-Timestamp
- **Proaktives Monitoring** -- Der Sampler prüft alle 15 Min pro Host auf Zustandsänderungen und feuert Benachrichtigungen (keine manuelle Aktion nötig):
  - `pool_error` -- Pool-Health wechselt ONLINE → DEGRADED/FAULTED/UNAVAIL und zurück
  - `health_warning` -- Kapazität überschreitet 90 % bzw. Read/Write/Checksum-Errors treten auf
  - `host_offline` -- SSH-Probe schlägt fehl, wo sie zuvor erfolgreich war, bestätigt durch eine zweite Probe nach `HOST_OFFLINE_CONFIRM_SEC` (45 s), so dass ein sshd-Neustart beim Paket-Update still bleibt; die Erholung wird nur gemeldet, wenn der Ausfall gemeldet wurde
  - `auto_snapshot` -- Neuester Auto-Snap pro Label (frequent/hourly/daily/weekly/monthly) älter als erwartet (pro Host/Label auf einmal täglich begrenzt); ein Label wird erst beurteilt, wenn der Host länger läuft als dessen Schwelle, so dass ein frisch gestarteter oder per WoL geweckter Host keine Snapshots meldet, die er noch gar nicht machen konnte
  - `replication_lag` -- Der letzte Sync eines Replikations-Paars überschreitet sein erwartetes Intervall (WARN/CRIT), und bei Recovery
- **Test-Benachrichtigungen** -- Testnachricht pro Kanal senden, um die Konfiguration zu prüfen
- **Konfigurierbare Events** -- Benachrichtigungen pro Event-Typ aktivieren/deaktivieren:
  - Scrub gestartet/abgeschlossen
  - Snapshot erstellt/gelöscht
  - Rollback durchgeführt
  - Pool-Fehler / Degraded-Status
  - Pool-Upgrade
  - Zustandswarnungen
  - Host offline
  - Datei-Restore-Aktionen
  - AI-Report generiert (mit PDF-Anhang)
  - Host-Config-Backup fehlgeschlagen (geplant)

## AI-Reports & Analyse

> **Opt-in und aus, bis du es einrichtest.** Ohne API-Schlüssel wird nichts gesendet — und mit Ollama bleibt die ganze Sache auf deiner eigenen Hardware. „Rohdaten exportieren“ zeigt exakt das JSON, das die Maschine verlassen würde, bevor du dich überhaupt dafür entscheidest.
- **Multi-Provider** -- OpenAI (GPT), Anthropic (Claude), Ollama (lokal) oder jede OpenAI-kompatible API
- **Ollama-Modell-Erkennung** -- Verfügbare Modelle automatisch aus der Ollama-Instanz abfragen und auswählen
- **Per-Host- und kombinierte Schedules** -- Unabhängige tägliche/wöchentliche Pläne pro Host plus ein optionaler „All-Hosts"-Report
- **Umfassende Analyse** -- Pool-Health, Speicherkapazität, Scrub-Status, Snapshot-Abdeckung, SMART-Health, Anomalien
- **Feste 7-Sektionen-Struktur** -- Jeder Bericht hat denselben Aufbau (Gesamtstatus, Kapazität, Scrub, Snapshots, SMART, Anomalien, Empfehlungen), sodass Berichte Lauf für Lauf vergleichbar sind
- **Farbige Status-Marker** -- Jede Sektions-Überschrift trägt einen grün/gelb/rot-Marker in PDF und Web-Ansicht, plus ein Status-Banner oben im PDF
- **Fakten-basiertes Verdict** -- Sektions-Status und Gesamt-Verdict werden aus den gesammelten Fakten berechnet (Pool-Health, Belegung %, Scrub-Alter, SMART, Retention), nicht aus der LLM-Prosa -- das E-Mail-Verdict kann einem grünen Bericht also nie widersprechen. Die Benachrichtigungs-Mail enthält ein Einzeiler-Verdict (✅ / ⚠️ / 🚨) und den vollständigen Bericht als PDF-Anhang
- **Snapshot-Retention-Analyse** -- Per-Dataset-per-Label Retention-Check, Gap-Erkennung, Warnungen für veraltete Snapshots
- **ZDB-Diagnose** -- Automatische Tiefenanalyse bei degraded/faulted Pools
- **Umsetzbare Empfehlungen** -- Priorisierte Vorschläge zu Scrubs, Cleanup, Kapazitätsplanung
- **Interaktiver Chat** -- Rückfragen zu deinen ZFS-Daten stellen
- **Umfang-Schalter & Versand-Feedback** -- Einzel-Host- oder kombinierten „Alle Hosts"-Bericht auf Knopfdruck erzeugen; „Jetzt testen"-Buttons pro Karte melden, welche Kanäle die Nachricht tatsächlich erhalten haben
- **Notification-Integration** -- Reports via Telegram, Gotify, Matrix oder Email; PDF-Anhang auf Email, Telegram und Matrix unterstützt
- **Zweisprachige Reports** -- Reports folgen der globalen UI-Sprache (Englisch/Deutsch)
- **Anpassbarer System-Prompt** -- AI-Prompt bearbeiten, um Fehlalarme in deiner Umgebung zu reduzieren
- **PDF-Export** -- Reports als PDF herunterladen oder automatisch zustellen lassen
- **Eigenes Bericht-Logo** -- Das Logo des Tools im PDF-Kopf durch ein eigenes ersetzen (PNG/JPEG/GIF/BMP/WEBP, bis 5 MB, automatisch skaliert). Es liegt außerhalb des Container-Images und überlebt damit ein Update. Die Fußzeile nennt unabhängig davon immer „Powered by PVE ZFS Tool“
- **Raw-Data-Export** -- JSON-Payload exportieren, das an das LLM gesendet würde

## Sicherheit
- **CSRF-Schutz** -- Token-basierter Schutz für alle zustandsändernden Requests
- **Input-Validation** -- Whitelist-basierte Prüfung aller Parameter vor Shell-Ausführung
- **Rate-Limiting** -- Brute-Force-Schutz am Login je Client-Adresse (5 Versuche, 5 Min Sperre) und je Kontoname (20 Versuche, 15 Min), damit auch über viele Adressen verteiltes Raten gestoppt wird
- **Sichere Sessions** -- HttpOnly-Cookies, SameSite=Lax, konfigurierbares Secure-Flag, 8 h Timeout; Sitzungen sind serverseitig registriert, ein Logout macht damit auch ein kopiertes Cookie ungültig
- **Security-Header** -- CSP ohne Inline-Skript (`script-src 'self'`), X-Frame-Options, X-Content-Type-Options, Referrer-Policy, HSTS mit `FORCE_HTTPS`
- **Path-Traversal-Schutz** -- Realpath-Validation inkl. Symlink-Attack-Absicherung
- **SSH-Host-Key-Verification** -- Trust On First Use (TOFU), Known-Hosts gespeichert und bei Folgeverbindungen verifiziert
- **SSH-Key-Rotation** -- Ein-Klick-Rotation von der Startseite; erzeugt neues Ed25519-Keypair, rollt es auf alle Hosts aus und entfernt den alten erst nach Verifikation (Aussperren ausgeschlossen); per-Host-Status für Deploy/Verify/Cleanup
- **Reverse-Proxy-ready** -- ProxyFix-Middleware für korrekte HTTPS-Erkennung hinter NPM, nginx, Caddy

## Authentifizierung & i18n
- **Login** -- Session-basierte Authentifizierung, Zugangsdaten über Umgebungsvariablen konfigurierbar
- **Sprachumschaltung** -- Englisch und Deutsch mit sofortigem UI-Re-Render, persistiert in localStorage
- **Session-Management** -- Automatische Weiterleitung zum Login bei Session-Ablauf (401-Handling)

## Multi-Host-SSH
- **Automatische SSH-Key-Erzeugung** -- Ed25519-Keypair beim ersten Start erzeugt
- **Public-Key-Anzeige** -- Auf der Startseite mit Copy-Button (funktioniert unter HTTP und HTTPS)
- **Mehrere Hosts** -- Mehrere Proxmox-VE-Nodes hinzufügen und verwalten
- **Produkterkennung** -- Jeder Host wird beim Hinzufügen abgefragt und muss ein **Proxmox-VE**-Node sein; die erkannte Version steht in einer Spalte „PVE“. Merkmale sind das Binary `pveversion` / `/etc/pve` / das Paket `pve-manager`, für den Backup-Server `proxmox-backup-manager` / `/etc/proxmox-backup` / das Paket `proxmox-backup-server` — bewusst **nicht** `proxmox-backup-client`, der auf gewöhnlichen PVE-Nodes liegt und fast alle falsch einordnen würde. Drei Ausgänge werden auseinandergehalten:
  - **PVE (mit oder ohne daneben installiertem PBS)** -- zugelassen. Ein Node, auf dem auch PBS läuft, bekommt einen einmaligen Hinweis: Ein Backup-Server, der sich die Maschine mit dem Node teilt, den er sichert, teilt auch dessen Schicksal — und genau das soll ein Backup überstehen
  - **Ein reiner Proxmox Backup Server** -- **abgelehnt**, und keine Bestätigung hebt das auf. Nichts hier liest von einem Backup-Server: Der Backup-Zustand der Gäste wird über die Storage-Schicht des PVE-Nodes gelesen (`pvesh`), die die PBS-Zugangsdaten ohnehin hält. Den PBS selbst einzutragen brächte keine einzige Funktion — nur root-SSH auf die eine Maschine, deren Wert darin liegt, *keine* Zugangsdaten mit den Systemen zu teilen, die sie sichert
  - **Gar kein Proxmox** -- ebenfalls abgelehnt; ein Fileserver in der Liste erzeugte nur fehlschlagende Kommandos und irreführende Übersichten
  
  Ein Host, den man nicht *fragen* konnte (SSH-Key noch nicht hinterlegt, Maschine aus), ist ein eigener Fall und lässt sich nach Bestätigung trotzdem hinzufügen — erkannt wird er bei der nächsten erfolgreichen Verbindung
- **Backup-Zustand je Gast** -- Eine Spalte „Backup“ neben „Replikation“ unter VMs & CTs und in der Backup-Übersicht: Gibt es ein Backup, wie alt ist das neueste, hat es die PBS-Verifikation bestanden, und deckt ein aktivierter Backup-Job den Gast überhaupt ab. Gelesen wird **über den PVE-Node** (`pvesh`), der die PBS-Zugangsdaten schon besitzt — dieses Tool fasst nie eine PBS-Zugangsinformation an und baut keine Verbindung zum Backup-Server auf. Erfasst jedes Storage mit `content=backup`: PBS, NFS, CIFS und einfache Verzeichnisse. Voreinstellung: Warnung nach 36 h, kritisch nach 7 Tagen, beides konfigurierbar. Ein Storage, das **nicht** gelistet werden konnte, ergibt ein graues „unbekannt“, nie Rot — ein ausgefallener PBS darf nicht jedem gesunden Gast einen Fehler anhängen. Ein Storage, das absichtlich abgeschaltet ist (zwischen den Läufen deaktiviert, oder sein Backup-Server schläft), wird stattdessen aus dem vzdump-Aufgabenprotokoll des Nodes beantwortet: Es zeigt, dass ein Backup lief und wann, ist als solches gekennzeichnet und sagt nichts über die Verifikation. Sichert ein Pull-Aufbau die Gäste von außen, steht sein letzter Lauf für den Backup-Job, den `jobs.cfg` nicht hat
- **Backup-Übersicht** (unter *Proxmox VE*) -- Jeder Gast des gewählten Hosts mit beiden Schutzarten nebeneinander: sein Backup und seine ZFS-Replikate, zugeordnet über die Snapshot-GUID (eine GUID überlebt `send`/`recv`, der Host mit den neuesten Snapshots ist damit *beweisbar* die Quelle). Das Urteil verbindet beides — ein Gast mit Backup, aber ohne Replikat ist abgesichert; einer mit Replikat, aber ohne Backup nur halb geschützt; einer ohne beides gefährdet. Die Seite listet Gäste unabhängig davon, ob der Host überhaupt repliziert — ein rein über Backups geschützter Host erscheint damit als das gesunde Setup, das er ist
- **Erklärte Ausnahmen** -- Gäste, die bewusst ohne Backup oder ohne Replikat laufen (ein Wegwerf-Container, eine VM, die ihre Sicherung selbst regelt), lassen sich als solche erklären und werden dann nicht mehr bei jedem Durchlauf als kritisch gemeldet — genau die Sorte Dauer-Fehlalarm, die Menschen dazu bringt, die ganze Spalte zu ignorieren. Die Erklärung liegt als **PVE-Gast-Tag** (`no-backup` / `no-replication`, konfigurierbar): sichtbar in der Proxmox-Oberfläche für jeden, der den Gast verwaltet, und sie wandert bei einer Migration mit. Grund, Wer und Wann stehen in diesem Tool, was ein bloßes Tag nicht tragen kann. **Das Tag entscheidet** — wird es in PVE entfernt, endet die Ausnahme sofort; ein Tag ohne hinterlegten Grund zählt weiterhin, wird aber als „in PVE erklärt, ohne Begründung“ geführt. Eine Erklärung, über die die Wirklichkeit hinweggegangen ist („braucht kein Backup“ erklärt, bekommt aber welche), wird als veraltet gemeldet. Der KI-Bericht lässt sie nicht weg, sondern gibt ihnen einen eigenen Abschnitt: Eine Ausnahme, die niemand mehr überprüft, wird selbst zur Lücke
- **Connection-Test** -- SSH-Konnektivität pro Host prüfen
- **Wake-on-LAN** -- Offline-Host aus der Hosts-Ansicht wecken: Die MAC des Management-NICs wird automatisch erfasst, solange der Host online ist; Magic Packets gehen aus dem Container **und** als Relay über jeden anderen erreichbaren Host raus (eine gebridgte Docker-Umgebung broadcastet meist nicht ins LAN — ein Nachbar-PVE schon)
- **Erwartet offline** -- Host als „erwartet offline“ markieren (z. B. ein Backup-Server, der meist ausgeschaltet ist und per WOL geweckt wird): keine Offline-Benachrichtigungen bei seinen An-/Aus-Zyklen, keine geplanten Host-Config-Backup-Versuche (und keine ihrer Fehlermails), solange die Markierung steht, von ihm gespeiste Replikationspaare zeigen `standby` statt CRIT, neutrales graues „Erwartet offline“-Badge statt rot, und die HOSTS-Dashboard-Kachel bleibt grün. Solange er wach ist, wird er ganz normal überwacht
- **Stummschaltung je Host** -- Jede Benachrichtigung zu einem Host auf jedem Kanal verwerfen, für 1 Tag, 1 Woche, 4 Wochen oder bis zum Abschalten, mit Badge in der Hostliste. Sonst ändert sich nichts: Überwachung, Host-Config-Backups und Replikationsprüfungen laufen weiter, nur ihre Meldungen bleiben aus -- auch die eines Replikationspaars, dessen Quelle der stummgeschaltete Host ist. Eine abgelaufene Stummschaltung endet von selbst
- **Sauberes Entfernen** -- Beim Löschen eines Hosts wird auch sein kompletter Monitoring-Zustand bereinigt (Offline-Flag, Pool-Health, Stale-Snapshot-Zähler, Replikations-Lag), damit keine Geister-Einträge im Dashboard zurückbleiben

## Host-Config-Backup
- **Config-Snapshot** -- Ein-Klick-Backup der Proxmox-Host-Konfiguration (NICHT der VM-Disks): das `/etc/pve`-Cluster-Dateisystem, Netzwerk-Config (`interfaces`, `hosts`, `resolv.conf`), **APT-Repos + Signing-Keys** (`/etc/apt` ohne `auth.conf`, **plus `/usr/share/keyrings/*.gpg`** -- der deb822-Keyring-Ort außerhalb von `/etc`, den z. B. bashclub nutzt), **`/root/.ssh/authorized_keys`** (öffentliche Keys), **`/etc/fstab`**, **`/etc/vzdump.conf`**, die **zfs-auto-snapshot-Retention-Cron**, **bashclub-zsync-Replikations-Config** (`/etc/bashclub`) das **ARC-Limit** (`/etc/modprobe.d/zfs.conf`) und die **ZFS-Pool-/Dataset-Eigenschaften** (`zpool get`/`zfs get` mit Quelle, für die Eigenschafts-Wiederherstellung) plus Befehlsausgaben (`pveversion -v`, `dpkg --get-selections`, `apt-mark showmanual`, `ip`/`route`, `zpool`/`zfs`-Status) -- alles, um einen neu aufgesetzten Host wieder voll funktionsfähig zu machen
- **NIC-Naming-Artefakte** -- Persistente Namensregeln (`udev *net*.rules`, systemd-`.link`-Dateien) und eine Identitäts-Erfassung pro NIC (MAC, Treiber via `ethtool -i`, `udevadm`-Pfad) — ein PVE-Major-Upgrade kann Interfaces umbenennen, und genau damit rekonstruiert man das Mapping
- **Ins Tool geholt** -- Das Archiv wird per SFTP ins Daten-Volume geladen und kann jederzeit für den Worst-Case heruntergeladen werden
- **Geplant** -- Pro-Host-Zeitplan täglich/wöchentlich/monatlich mit „behalte N"-Retention; ein fehlgeschlagenes geplantes Backup löst eine `host_backup_failed`-Benachrichtigung aus
- **Geheimnisse opt-in** -- `/etc/pve/priv` (Cluster-CA-Private-Key etc.) ist **standardmäßig ausgeschlossen**; ein expliziter Schalter schließt es ein, mit Warnung im UI, dass solche Archive hochsensibel sind. Alle Downloads sind login-geschützt
- **Unter Hosts** -- Eine „Backup"-Aktion pro Host öffnet Jetzt-erstellen, Zeitplan und die Liste gespeicherter Backups (Download / Löschen)

## PVE Config Restore
Ein **frisch installiertes PVE** aus einem Host-Config-Backup auf den Konfig-Stand eines früheren Hosts bringen — ohne Bare-Metal-/OS-Restore (unter **Proxmox → PVE Config Restore**).
- **Backup-Browser + selektiver Restore** -- Dateien eines Backups kategorisiert durchsuchen (Gäste, Netzwerk, Storage, Paketquellen (APT), User, SSH-Zugang, Firewall, Jobs & Cron, sonstiges `/etc/pve`, System-Infos nur lesend); jede Datei vorschauen und einzeln zurückspielen. `/etc/pve/nodes/<alter-Node>/…` wird auf den lokalen Node umgemappt, und das Executable-Bit bleibt erhalten (cron-run-parts-Skripte bleiben ausführbar)
- **Vier Haupt-Aktionen, in dieser Reihenfolge** -- (1) **Pakete nachinstallieren**, (2) **Alle Configs wiederherstellen**, (3) **Reboot**, (4) **Alle Gast-Configs wiederherstellen** — der empfohlene Ablauf, direkt ganz oben
- **Reboot + Übergabe** -- Die wiederhergestellte Konfiguration wird erst nach einem Neustart wirksam. Der Reboot läuft verzögert im Hintergrund (damit der Aufruf sauber zurückkommt), und da mit den Configs auch `authorized_keys` + Netzwerk zurückkamen, stellt die Ziel-Auswahl anschließend selbst von der Ad-hoc-IP/Passwort-Eingabe auf den passenden **registrierten Host** um und wartet, bis er wieder online ist — die Gast-Configs laufen dann über den SSH-Key des Tools
- **Pakete nachinstallieren (in sich abgeschlossen)** -- Stellt **zuerst** die APT-Quellen + Signing-Keys aus dem Backup wieder her (damit Drittanbieter-Pakete auflösbar sind), **dann** installiert es das gesicherte Paket-Set per `apt-get install` (der manuell installierte Satz aus `apt-mark showmanual`, sonst die volle install-Liste; unbekannte Namen werden gegen `apt-cache pkgnames` gefiltert, damit ein veralteter Name nicht den ganzen Lauf abbricht), als Hintergrund-Task mit Live-Fortschritt. Meldet **ehrlich**, welche angeforderten Pakete danach noch nicht installiert sind — die Liste der noch fehlenden Pakete und das apt-Log werden angezeigt
- **Alle Configs wiederherstellen** -- Ein Klick spielt alle Konfigurationsdateien zurück außer den Gast-Configs (eigener Button) und den reinen Info-Ausgaben: Netzwerk, Storage/fstab, APT-Quellen, Firewall, Jobs/Cron, User, SSH-Zugang, sonstiges `/etc/pve`
- **ZFS-Eigenschaften wiederherstellen** -- Spielt die lokal gesetzten Pool-/Dataset-Eigenschaften aus dem Backup zurück (`zpool set` / `zfs set`): Pool-Level `autotrim`/`autoexpand` und Dataset-Eigenschaften wie Kompression, Quotas und `com.sun:auto-snapshot`-Labels (samt Vererbung). `zfs send -R` bringt Dataset-Eigenschaften der replizierten Datasets mit, aber **keine Pool-Eigenschaften und keine nicht-replizierten Datasets** — diese Lücke wird hier geschlossen. Angewendet werden nur lokal gesetzte Eigenschaften (vererbte/Read-only ausgelassen), nur auf bereits vorhandene Objekte
- **Alle Gast-Configs** -- Jede VM/CT-`<vmid>.conf` auf einmal zurückspielen
- **Bulk-Restore je Kategorie** -- Jede Kategorie-Überschrift (auf-/zuklappbar, standardmäßig zu) hat zusätzlich ihr eigenes „Alle wiederherstellen" für feinere Kontrolle
- **Bulk überschreibt** -- Die Bulk-Aktionen ersetzen vorhandene Dateien grundsätzlich (ein vollständiger Restore bringt die alte Config zurück); ist „Überschreiben" nicht angehakt, sagt der Bestätigungsdialog das ausdrücklich, damit vorhandene Stock-Dateien eines frischen Hosts nicht still übersprungen werden. Der Einzeldatei-Restore behält die Skip-ohne-Überschreiben-Sicherheit
- **Ad-hoc-Ziel** -- Einen **noch nicht registrierten** Host per IP + Benutzer + Passwort ansprechen (transient, nie gespeichert, nie geloggt); der neue SSH-Host-Key eines neu installierten Hosts wird automatisch akzeptiert. Kein Vorab-Registrieren nötig
- **Host wieder online** -- `authorized_keys` zurückspielen (oder Ein-Klick „Tool-Key einrichten"), damit der ursprünglich registrierte Host (gleiche Adresse) danach wieder per Key erreichbar ist
- **Sicherheitsnetze** -- Vorschau + Einzel-Bestätigung, kein Blind-Overwrite über pmxcfs, Einzeldatei-Restore behält vorhandene Dateien ohne „Überschreiben", Warnung bei Netzwerk-Config

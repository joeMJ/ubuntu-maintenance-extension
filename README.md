# Ubuntu Maintenance Indicator - GNOME Shell Extension

> [!WARNING]
> **Privates Hobbyprojekt – nicht gepflegt / unmaintained.**
> Dieses Repository ist für meinen eigenen Gebrauch gedacht und wird nur aus Bequemlichkeit öffentlich bereitgestellt.
>
> * **Keine Unterstützung:** Issues und Pull Requests werden nicht bearbeitet, Feature-Wünsche nicht umgesetzt. Bitte keine Issues eröffnen.
> * **Keine Garantie:** Bereitstellung „wie besehen“, ohne jede Gewährleistung und Haftung. Nutzung auf eigenes Risiko.
> * **Eigene Umgebung:** Entwickelt und getestet nur auf meinen eigenen Ubuntu-Rechnern (24.04 / 26.04). Auf anderen Systemen kann es fehlschlagen.
> * **Erhöhte Rechte:** Die Extension läuft mit den Rechten deiner GNOME-Sitzung und startet auf Knopfdruck Befehle mit `pkexec`/`sudo` (z. B. UFW, `rkhunter --propupd`) und optional den Installer eines Drittprojekts (AM). **Lies den Code, bevor du ihn installierst.**
> * **Keine Updates zugesichert:** Es kann jederzeit ohne Ankündigung Änderungen, Brüche oder die Löschung des Repos geben. Gern selbst forken und anpassen.
>
> *Private hobby project, unmaintained, provided as-is. No support, no issues, no warranty. Fork it if you like.*

Native GNOME Shell Extension für Ubuntu 24.04+ (kompatibel mit GNOME 45, 46, 47, 48, 49, 50).

Überwacht den System- und Sicherheitszustand direkt in der GNOME Top-Bar und bietet eine moderne, modulare Kachel-Ansicht (Card-Look) nach dem Vorbild des *snmpbar* Design-Templates.

![Dropdown-Menü mit Kacheln für Sicherheit und System-Updates sowie Flyover-Sidecar](gnomeextension/screenshots/menu.webp)

---

## 🌟 Features

* **GNOME Top-Bar Integration (Zero-Jitter)**:
  * Minimalistisches, monochromes Vektor-Symbolic-Icon (`security-high-symbolic`).
  * Tabular Numbers (`font-feature-settings: "tnum"`) verhindern jedes Wackeln der Leiste bei Zahlenwechseln.
  * Status-Badges: `{OK}` (Grün), `{3 Updates}` (Orange), `{ALARM}` (Rot).
* **Modulare Dropdown-Kacheln (Card-Look)**:
  * **Sicherheitswächter**:
    * UFW Firewall Status mit 1-Klick-Aktivierung (`pkexec ufw enable`).
    * Offene Netzwerk-Ports (autorisiert vs. unbekannt) mit detaillierter Protokoll-/Dienstauflistung.
    * Rootkit-Hunter (RKHunter) Status mit 1-Klick "Warnungen für KI in Zwischenablage kopieren" und `rkhunter --propupd` im Terminal.
    * Lynis System-Audit Timer.
    * **Kernel-Wächter** (rein lesend): meldet, wenn ein Kernel-Typ läuft oder installiert ist, der nicht erlaubt ist (Standard: nur `generic`; pro Rechner erweiterbar über `allowed_kernel_flavours` in `~/.config/ubuntu-maintenance-indicator/maintenance.json`), und wenn für eine vorhandene NVIDIA-Karte das Treibermodul nicht geladen ist. CLI: `maintenance_backend.py --kernel-text`.
    * System-Logs (Journal des aktuellen Boots, rein lesend): Kategorien USB, Datenträger, Speicher/OOM, Hardware/Thermik, Abstürze, fehlgeschlagene Dienste sowie AppArmor-`DENIED` und Prio-err-Meldungen (gruppiert). Prinzip: **bekannt von neu unterscheiden, nicht wegfiltern.**
      * Ignore-Einträge tragen eine Begründung und optional eine Obergrenze pro Boot (`max_per_boot`); überschreitet ein bekannter Eintrag sie, wird er wieder auffällig.
      * Unterdrücktes bleibt sichtbar: je Kategorie steht „unterdrückt (bekannt): 20× Grund“.
      * Neue Meldungstypen werden 3 Tage lang als **NEU** markiert (Basislinie beim ersten Lauf; `log_new_days` in `maintenance.json` ändert das Fenster).
      * Pflege per CLI (immer mit Vorschau): `maintenance_backend.py --ignore-preview MUSTER`, `--ignore-add MUSTER --reason TEXT [--max N]`, `--ignore-list`, `--ignore-remove NR|MUSTER`, `--seen-reset`. Dateien pro Rechner: `~/.config/ubuntu-maintenance-indicator/log_ignore.json`, `~/.local/state/ubuntu-maintenance-indicator/log_seen.json`.
      * Eingebautes Grundrauschen steht mit Begründung in `LOG_BUILTIN_IGNORE` im Backend. Hauptmenü: „Diagnose für KI kopieren“ und „Bekannte Log-Meldungen (Ignoreliste)“.
  * **System-Updates**:
    * APT-Updates (Aufschlüsselung nach Sicherheits- und regulären Updates).
    * Erkennung von Phased / Holdback-Updates.
    * Snap-Updates mit Konflikterkennung (z. B. laufendes Spotify/CUPS mit Beenden-Button).
    * Flatpak-Updates.
    * GNOME-Extensions-Updates über `gext` (Dry-Run `gext update -n`, nur sichtbar wenn `gext` vorhanden ist); bei defektem `gext` (z. B. pipx nach Python-Sprung) bietet das Aktualisieren-Fenster die Reparatur an (`pipx reinstall gnome-extensions-cli`).
    * AppImage-Updates über AM (nur sichtbar, wenn `am` installiert ist): Versionsvergleich `/opt/<app>/version` gegen die aktuelle Quelle, Aktualisierung im Aktualisieren-Fenster (`am -u`). Das Ergebnis wird zwischengespeichert (Standard: 1× täglich, einstellbar stündlich bis wöchentlich; ein Klick auf die Zeile „AppImages (AM)“ im Menü fragt neu ab).
    * Statistik der installierten APT-Updates (letzte 7 Tage, letzte 6 Monate mit Durchschnitt pro Tag) samt Sicherheitsanteil, aus `/var/log/apt/history.log*`. Den Sicherheitsanteil belegen Paketquelle, ESM-Version oder das installierte Changelog; er ist eine Untergrenze (Kernel und Fremdquellen kennzeichnen das dort meist nicht). CLI: `maintenance_backend.py --update-stats`.
    * Hinweis auf anstehenden Kernel-/Systemneustart (`/var/run/reboot-required`).
    * Hinweis auf ein neues Ubuntu-Release (`do-release-upgrade -c`, Einstellung in `/etc/update-manager/release-upgrades`, höchstens einmal am Tag abgefragt): Zeile „Ubuntu“ im Kopfbereich, nur wenn ein Upgrade angeboten wird. Das Upgrade selbst startet die Extension nicht. CLI: `maintenance_backend.py --release [--force]`.
  * **Wartungsaktionen**:
    * „System aktualisieren …“ öffnet das Aktualisieren-Fenster (Auswahl, eine Anmeldung, Ablauf im Fenster). Das frühere Wartungsskript `ubuntumaintenance.sh` gibt es seit Version 24 nicht mehr; `install.sh` legt eine alte installierte Kopie in den Papierkorb.
    * 🔄 Sofortige Neuprüfung im Hintergrund (asynchron).
* **Ruhiger Start nach Anmeldung/Entsperren**: GNOME Shell aktiviert die Extension bei jeder Anmeldung und jedem Entsperren neu. Das Menü baut deshalb sofort aus dem Ergebnis der letzten Prüfung auf (`~/.local/state/ubuntu-maintenance-indicator/last_check.json`), die erste neue Prüfung startet frühestens nach einer einstellbaren Wartezeit (Standard 240 s) und erst, wenn der Rechner ruhig ist (Linux-PSI: CPU- und I/O-Druck unter 10 %, sonst bis zu 5 Wiederholungen im Minutentakt). Manuelle Aktionen („Alles neu prüfen“, Klick auf „System-Updates“ oder eine einzelne Update-Zeile) laufen sofort.
* **Native Libadwaita Preferences (`prefs.js`)**:
  * Konfigurierbares Prüfintervall, Terminal-Befehl und Panel-Position (Rechts, Mitte, Links).
  * Benachrichtigungs-Schalter für Updates und Sicherheitsalarme.
  * Integrierter Git-Versionsabgleich (GitHub / Gitea) mit Update-Prüfung per Klick.
* **Integrierter Updater (`updater.js` & `update.sh`)**:
  * Asynchrone Versionsprüfung via Soup 3.0 gegen die Remote-`metadata.json`.
  * Update-Banner bei neueren Releases.

---

## 🚀 Installation & Update

### Installation aus dem Release (empfohlen)
```bash
curl -fsSLO https://raw.githubusercontent.com/joeMJ/ubuntu-maintenance-extension/main/install-remote.sh
less install-remote.sh   # erst lesen, dann ausführen
bash install-remote.sh
```
Lädt das neueste Release, prüft die SHA256-Summe und führt `gnomeextension/install.sh` mit Benutzerrechten aus. Die Prüfsumme erkennt Übertragungsfehler, schützt aber nicht vor einem kompromittierten GitHub-Konto.

### Installation aus einem Klon
```bash
cd gnomeextension
./install.sh
```
Das Installationsskript kompiliert die GSettings-Schemas, kopiert alle Dateien nach `~/.local/share/gnome-shell/extensions/ubuntu-maintenance@johnlose.de` und aktiviert die Extension.

### Aktualisierung
Im Menü erscheint bei einer neueren Version ein Update-Eintrag. Er öffnet ein Terminal und startet `selfupdate.py`: Release laden, SHA256 prüfen, sicher entpacken, nach Rückfrage installieren. Manuell: `python3 ~/.local/share/gnome-shell/extensions/ubuntu-maintenance@johnlose.de/selfupdate.py [--check]`. Aus einem Klon: `./update.sh` (`git pull` + Installation).

### Deinstallation
```bash
cd gnomeextension
./uninstall.sh           # behält Einstellungen, Ignoreliste und Log-Basislinie
./uninstall.sh --purge   # entfernt auch Einstellungen und Benutzerdaten (mit Rückfrage)
```

### Aktualisieren-Fenster
Der Menüeintrag „System aktualisieren …“ öffnet ein eigenes Fenster (GTK4/libadwaita, `update-window.js`, ohne Terminal). Es zeigt, was tatsächlich ansteht: APT, Kernel (je Version/Typ), Phasen-Updates, Snap, Firmware, Aufräumkandidaten, Flatpak, GNOME-Extensions und AppImages. Die Daten liefert das Backend rein lesend (`maintenance_backend.py --update-plan`).

Nach „Aktualisieren“ prüft das Backend die Auswahl (`--update-script`): frischer Plan, Trockenlauf des exakten Installationsbefehls und **Kernel-Schutz** (nicht erlaubte Kernel-Typen oder ein Kernel ohne passendes NVIDIA-Modul werden abgelehnt; zusätzlich Prüfung im Skript direkt vor der Installation). Nach einer Bestätigung mit vollständig sichtbarem Skript läuft es mit **einem** `pkexec` (eine Anmeldung); der Fortschritt erscheint im Fenster. Es ist kein Root-Code installiert, das Skript entsteht pro Lauf. Die Installation läuft mit `--no-install-recommends`; Phasen-Updates nur, wenn angehakt. Flatpak, GNOME-Extensions und AppImages laufen danach als normaler Benutzer; bei GNOME-Extensions fragt die GNOME Shell je Extension einmal nach.

Installiert wird erst, wenn alle Pakete geladen sind. Schlägt das Laden fehl (z. B. weil ein Ubuntu-Server noch nicht auf dem neuesten Stand ist, Fehler 404), folgen bis zu zwei weitere Versuche im Abstand von 20 Sekunden. Fehlt danach noch etwas, installiert das Fenster die vollständig geladenen Pakete und lässt den Rest offen; zusammengehörige Pakete (gleiche Quelle, Kernel und NVIDIA-Module) bleiben dabei zusammen.

Nach einem Lauf prüft die Extension alle Update-Bereiche von selbst neu, auch bei noch offenem Fenster oder wenn der Bildschirm währenddessen gesperrt war. Auslöser ist die Markierungsdatei `~/.local/state/ubuntu-maintenance-indicator/last_update_run`.

### AppImages (AM): suchen, installieren, umziehen
Die Einstellungsseite „AppImages (AM)“ (`am-page.js`, `am_tool.py`) arbeitet im Benutzerordner, ohne Administratorrechte:
- **Suchen und installieren:** Suche in der AM-Datenbank (`am -q`), Installation per `am -i --user` mit anschließender Prüfung (Programmdatei, Updater, Link, Start).
- **Externes GitHub-AppImage:** Für Programme außerhalb der Datenbank (`am -e --user nutzer/projekt name [Schlüsselwort]`), z. B. Thorium mit Variante AVX2. Bestehende Systeminstallationen, die so installiert wurden, werden als Vorschlag angeboten (Repository und Schlüsselwort stehen im `AM-updater`).
- **Umzug** der systemweiten AppImages aus `/opt` in den Benutzerordner. Das Entfernen der Systemversionen braucht eine Anmeldung (Skript vorher einsehbar).
- **Benachrichtigungen von AM:** Ein Schalter blendet die Meldungen („… is updated!“) bei AppImage-Updates aus oder ein (`am --disable-notifications` / `--enable-notifications`, läuft als normaler Benutzer). Angezeigt wird, wie viele Updater noch melden; nicht beschreibbare Updater werden benannt.

### Akku, Aufräumen und Firmware-Hinweise
- **Akku:** Im Kopfbereich zeigt die Zeile „Akku“ die heutige Kapazität gegenüber der Nennkapazität und die Ladezyklen (aus `/sys/class/power_supply`). Unter 90 % ist sie orange (Hinweis, kein Defekt). Das Ausklapp-Fenster nennt Ladestand, Ladegrenzen und das Modell.
- **Konfigurationsreste:** Pakete mit dpkg-Status `rc` (entfernt, Konfiguration noch da) erscheinen im Aktualisieren-Fenster unter „Aufräumen“ und werden mit `apt-get purge` entfernt (mit Trockenlauf wie das übrige Aufräumen).
- **Clevis/TPM2:** Ist Clevis installiert, Secure Boot an und ein LUKS-Laufwerk vorhanden, warnen Bestätigung und Protokoll bei Firmware-Updates: Das automatische Entsperren kann danach scheitern, das Binding ist mit `clevis luks regen` zu erneuern. Ob wirklich ein TPM-Binding besteht, lässt sich ohne root nicht lesen; der Hinweis ist deshalb vorsorglich.

### Workarounds überwachen
Wer Behelfe gegen Hardware- oder Kernelfehler eingebaut hat, kann sie in `~/.config/ubuntu-maintenance-indicator/workarounds.json` eintragen. Die Zeile „Workarounds“ im Bereich System-Updates zeigt dann, ob das Problem gerade auftritt und ob die eigentliche Lösung erschienen ist. Ohne diese Datei erscheint die Zeile nicht. Die Datei beschreibt nur, *was* geprüft wird. Befehle werden aus ihr nicht ausgeführt.

| Prüfart (`type`) | prüft | Angaben |
|---|---|---|
| `file` | Behelf vorhanden (und ausführbar) | `path`, `executable` |
| `journal` | Meldung im aktuellen Boot | `pattern`, `kernel`, `level` (`info`/`warn`/`alert`) |
| `suspend` | Scheitert der Standby an einem Treiber? | `device_pattern`, `reset_pattern` (Zeile nach dem Neuladen des Treibers) |
| `kernel_changelog` | neue passende Einträge im Changelog des neuesten installierten Kernels | `pattern`, `flavour`, `baseline_kernel` |
| `apt_index` | Paket in einem Paketarchiv (alle Zweige mit Präfix) | `base`, `branch_prefix`, `package` |
| `github_release` | neues Release eines Projekts | `repo`, `baseline_tag` |
| `process` | Programm läuft mit Option (genau einmal) | `name`, `arg` |
| `package_version` | installierte Paketversion geändert | `package`, `baseline_version` |

Die Farben bedeuten: Grau = wartet, Blau = „Lösung prüfen“, Orange = Warnung (z. B. der Behelf fehlt), Rot = Problem aktiv. „Lösung prüfen“ ist nur ein Hinweis, kein Beweis. Den Behelf erst nach einem eigenen Test entfernen. Netzabfragen (`apt_index`, `github_release`) laufen höchstens einmal am Tag, ein Klick auf die Zeile prüft sofort. Kommandozeile: `python3 maintenance_backend.py --workarounds-text [--force]`.

```json
{ "workarounds": [ {
  "id": "bt-standby",
  "title": "Bluetooth blockiert den Standby (btintel_pcie)",
  "workaround": "Schlaf-Hook entlädt den Treiber vor dem Standby",
  "waiting_for": "Kernel mit den PM-Korrekturen für btintel_pcie",
  "when_fixed": "Hook entfernen und Standby testen",
  "checks": [
    { "type": "file", "label": "Schlaf-Hook", "path": "/usr/lib/systemd/system-sleep/btintel-pcie", "executable": true },
    { "type": "suspend", "label": "Standby", "device_pattern": "btintel_pcie", "reset_pattern": "Bluetooth: hci0: Device booted in" },
    { "type": "kernel_changelog", "label": "Korrektur im Kernel", "baseline_kernel": "7.0.0-44",
      "pattern": "btintel_pcie.*(suspend|resume|power)" }
  ] } ] }
```

### Kernel-Schutz im Aktualisieren-Fenster
Das Fenster simuliert die gewählte Installation (`apt-get -s install …`) und prüft das Ergebnis erneut direkt vor dem Lauf. Würde ein Kernel-Paket mit nicht erlaubtem Typ (z. B. `-gke`, `-oem`) installiert oder fehlt das NVIDIA-Modulpaket zu einem neuen Kernel, wird nichts installiert. Erlaubte Typen: `allowed_kernel_flavours` (Standard `generic`). Dauerhaft lassen sich fremde Kernel-Typen mit einer APT-Sperre (`/etc/apt/preferences.d/`, Priorität -1) ausschließen; die legt die Extension nicht selbst an.

### Konfiguration (`maintenance.json`)
Die mitgelieferte `maintenance.json` im Extension-Ordner enthält die Standard-Freigaben für Ports und Prozesse. Eine Rechner-Konfiguration in `~/.config/ubuntu-maintenance-indicator/maintenance.json` hat Vorrang und ersetzt sie vollständig (nicht zusammengeführt): am besten als Kopie der mitgelieferten Datei anlegen und dort ergänzen.

### Release veröffentlichen (Maintainer)
`version` in `gnomeextension/metadata.json` erhöhen, committen, dann `git tag vN && git push origin vN`. Der Workflow `.github/workflows/release.yml` baut Archiv und Prüfsumme und legt das Release an.

---

### GitHub-Anfragelimit der AppImage-Prüfung

Für Apps mit GitHub-Quelle fragt AM die GitHub-API ab. Ohne Anmeldung erlaubt GitHub nur 60 Anfragen pro Stunde und IP-Adresse (geteilt mit allen Rechnern und Containern hinter derselben IP). Betroffene Apps erscheinen dann als „nicht prüfbar“; der Zwischenspeicher und das einstellbare Prüfintervall verringern die Zahl der Anfragen. Zusätzlich kann AM einen kostenlosen GitHub-Token nutzen (5000 Anfragen pro Stunde):

1. Auf GitHub einen *Fine-grained personal access token* erzeugen: Ablaufdatum wählen, „Repository access“ = „Public repositories (read-only)“, keine weiteren Berechtigungen.
2. Im Terminal eintragen: `am apikey github_pat_…`.

AM speichert den Token im Klartext (`~/.local/share/AM/ghapikey.txt` und in den AM-Updater-Dateien unter `/opt`). Die Extension selbst speichert keinen Token. Er läuft ab und muss dann erneuert werden. Den Token nie weitergeben oder in ein Repository legen.

### Optional: AM (AppImage-Manager)

`install.sh` (und damit auch `update.sh`) bietet am Ende an, [AM](https://github.com/ivan-hc/AM) zu installieren. AM verwaltet AppImages unter `/opt` und ist Grundlage für die AppImage-Aktualisierung.

* Die Frage erscheint nur interaktiv und nur, wenn `am` fehlt. Eine Ablehnung wird in `~/.local/state/ubuntu-maintenance-indicator/am-declined` gemerkt; Datei löschen, um erneut gefragt zu werden.
* AM ist ein Drittprojekt. Der Installer wird von GitHub geladen und läuft mit `sudo`.
* AM arbeitet **nicht** mit dem AppImageLauncher-DEB zusammen. Ist es installiert, warnt `install.sh` und überspringt AM (`sudo apt remove appimagelauncher`, danach neu starten).

---

## ⚙️ Technische Details & UUID

* **UUID**: `ubuntu-maintenance@johnlose.de`
* **Shell-Versionen**: `45`, `46`, `47`, `48`, `49`, `50`
* **GSettings-Schema**: `org.gnome.shell.extensions.ubuntu-maintenance`
* **Backend**: `maintenance_backend.py` (passives Python 3 Modul, greift auf `maintenance.json` zu)

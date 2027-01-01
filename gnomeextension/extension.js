/**
 * extension.js - Ubuntu Maintenance Indicator GNOME Shell Extension
 * Kompatibel mit GNOME Shell 45, 46, 47, 48, 49, 50
 * Exakte Umsetzung des snmpbar Design-Templates mit 3 Kacheln & Flyover-Sidecar
 */

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import { UpdateChecker } from './updater.js';
import { firstCheckDelay, isCalm, readTextFile, cachePath, loadCache, saveCache, markerPath, updatedSince, CALM_RETRY_SECONDS, CALM_MAX_RETRIES } from './startup.js';

// ==============================================================================
// Indicator Button Klasse (Zero-Jitter Top-Bar)
// ==============================================================================
const MaintenanceButton = GObject.registerClass(
class MaintenanceButton extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Ubuntu Maintenance Indicator', false);
        this._ext = extension;

        this._panelBox = new St.BoxLayout({
            style_class: 'maint-panel-box',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._icon = new St.Icon({
            icon_name: 'security-high-symbolic',
            style_class: 'system-status-icon',
        });
        this._panelBox.add_child(this._icon);

        this._label = new St.Label({
            text: '',
            style_class: 'maint-bar-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._panelBox.add_child(this._label);

        this.add_child(this._panelBox);

        if (this.menu && this.menu.box) {
            this.menu.box.add_style_class_name('maint-menu-box');
        }
    }

    updatePanel(state, updatesCount, alertCount, isChecking = false) {
        if (isChecking) {
            this._icon.icon_name = 'view-refresh-symbolic';
            this._label.text = '';
            return;
        }

        if (state === 'CRITICAL') {
            this._icon.icon_name = 'dialog-warning-symbolic';
            this._label.text = alertCount > 0 ? ` ${alertCount}` : ' !';
            this._label.set_style('color: #e01b24; font-weight: 700;');
        } else if (state === 'UPDATES') {
            this._icon.icon_name = 'software-update-available-symbolic';
            this._label.text = updatesCount > 0 ? ` ${updatesCount}` : '';
            this._label.set_style('color: #f57900; font-weight: 600;');
        } else {
            // Im Normalzustand (OK): Dezent & minimalistisch nur das Icon
            this._icon.icon_name = 'security-high-symbolic';
            this._label.text = '';
            this._label.set_style('');
        }
    }
});

// ==============================================================================
// Haupt-Extension Klasse
// ==============================================================================
export default class UbuntuMaintenanceExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._currentVersion = this.metadata.version || 1;
        this._updateChecker = new UpdateChecker(this._currentVersion);
        this._backendScript = GLib.build_filenamev([this.path, 'maintenance_backend.py']);

        this._timeoutId = null;
        this._gitUpdateTimeoutId = null;
        this._startupTimeoutId = null;
        this._startupDone = false;
        this._cacheFile = cachePath();
        this._sidecarHideTimeout = null;
        this._hoverSidecar = null;
        this._isChecking = false;
        this._checkingCats = new Set();  // Update-Bereiche, die gerade einzeln geprüft werden
        this._lastData = null;
        this._lastState = null;
        this._remoteUpdateInfo = null;

        // Dark-Mode Überwachung
        try {
            this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
            this._interfaceChangedId = this._interfaceSettings.connect('changed::color-scheme', () => {
                if (this._lastData) this._rebuildMenu(this._lastData);
            });
        } catch (e) {
            this._interfaceSettings = null;
            this._interfaceChangedId = null;
        }

        // Indicator instanziieren und zum Panel hinzufügen
        this._buildIndicator();

        // Einstellungen überwachen
        this._settingsChangedId = this._settings.connect('changed', (s, key) => {
            if (key === 'panel-position') {
                this._repositionIndicator();
            } else if (key === 'refresh-interval-minutes') {
                if (this._startupDone) this._rescheduleTimer();
            }
        });

        // enable() läuft bei jeder Anmeldung und jedem Entsperren. Deshalb: Menü sofort aus dem Zwischenspeicher der
        // letzten Prüfung aufbauen und die erste Prüfung verzögert und erst bei Ruhe starten (siehe startup.js).
        const cached = loadCache(this._cacheFile);
        if (cached) {
            try {
                this._applyCachedResults(cached.data);
            } catch (e) {
                console.warn(`[ubuntu-maintenance] Zwischenspeicher nicht angezeigt: ${e.message}`);
            }
        }
        const intervalSec = Math.max(300, this._settings.get_int('refresh-interval-minutes') * 60);
        const startupDelay = this._settings.get_int('startup-delay-seconds');
        this._scheduleStartupCheck(firstCheckDelay(cached ? cached.ageSec : null, intervalSec, startupDelay));

        this._watchUpdateMarker();
        if (cached && updatedSince(cached.ageSec)) this._scheduleRecheck(20);

        console.log(`[ubuntu-maintenance] Extension ${this.uuid} aktiviert (v${this._currentVersion}).`);
    }

    disable() {
        if (this._markerMonitor) {
            this._markerMonitor.cancel();
            this._markerMonitor = null;
        }
        if (this._recheckTimeoutId) {
            GLib.source_remove(this._recheckTimeoutId);
            this._recheckTimeoutId = null;
        }
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = null;
        }
        if (this._startupTimeoutId) {
            GLib.source_remove(this._startupTimeoutId);
            this._startupTimeoutId = null;
        }
        if (this._gitUpdateTimeoutId) {
            GLib.source_remove(this._gitUpdateTimeoutId);
            this._gitUpdateTimeoutId = null;
        }
        if (this._sidecarHideTimeout) {
            GLib.source_remove(this._sidecarHideTimeout);
            this._sidecarHideTimeout = null;
        }
        if (this._hoverSidecar) {
            if (this._hoverSidecar.get_parent()) {
                this._hoverSidecar.get_parent().remove_child(this._hoverSidecar);
            }
            this._hoverSidecar.destroy();
            this._hoverSidecar = null;
        }
        if (this._settings && this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = null;
        }
        if (this._interfaceSettings && this._interfaceChangedId) {
            this._interfaceSettings.disconnect(this._interfaceChangedId);
            this._interfaceChangedId = null;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._settings = null;
        this._interfaceSettings = null;
        console.log(`[ubuntu-maintenance] Extension ${this.uuid} deaktiviert.`);
    }

    _buildIndicator() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._indicator = new MaintenanceButton(this);
        const pos = this._settings ? this._settings.get_string('panel-position') : 'right';

        if (pos === 'center') {
            Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'center');
        } else if (pos === 'left') {
            Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'left');
        } else {
            Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'right');
        }

        this._indicator.menu.connect('open-state-changed', (m, isOpen) => {
            if (!isOpen) {
                this._hideHoverSidecar(true);
            }
        });

        if (this._lastData) {
            const state = this._lastData.overall_state || 'OK';
            const totalUpdates = this._lastData.updates?.total || 0;
            const alertsCount = this._lastData.security_alerts ? this._lastData.security_alerts.length : 0;
            this._indicator.updatePanel(state, totalUpdates, alertsCount, false);
            this._rebuildMenu(this._lastData);
        } else {
            this._initPlaceholderMenu();
        }
    }

    _repositionIndicator() {
        this._buildIndicator();
    }

    // Zeigt die zuletzt gespeicherte Prüfung an, ohne Benachrichtigungen und ohne erneut zu speichern.
    _applyCachedResults(data) {
        this._lastData = data;
        const state = data.overall_state || 'OK';
        const totalUpdates = data.updates?.total || 0;
        const alertsCount = data.security_alerts ? data.security_alerts.length : 0;
        if (this._indicator) {
            this._indicator.updatePanel(state, totalUpdates, alertsCount, false);
        }
        this._lastState = state;
        this._rebuildMenu(data);
    }

    // Erste Prüfung nach Anmeldung/Entsperren: nach der Wartezeit, aber erst wenn der Rechner ruhig ist
    // (CPU-/I/O-Druck niedrig); sonst im Minutentakt erneut versuchen, höchstens CALM_MAX_RETRIES-mal.
    _scheduleStartupCheck(delaySec, attempt = 0) {
        if (this._startupTimeoutId) {
            GLib.source_remove(this._startupTimeoutId);
            this._startupTimeoutId = null;
        }
        this._startupTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(delaySec)), () => {
            this._startupTimeoutId = null;
            if (!this._settings) return GLib.SOURCE_REMOVE;
            const calm = isCalm(readTextFile('/proc/pressure/cpu'), readTextFile('/proc/pressure/io'));
            if (!calm && attempt < CALM_MAX_RETRIES) {
                this._scheduleStartupCheck(CALM_RETRY_SECONDS, attempt + 1);
                return GLib.SOURCE_REMOVE;
            }
            this._runStartupCheck();
            return GLib.SOURCE_REMOVE;
        });
    }

    _runStartupCheck() {
        this._startupDone = true;
        this._triggerCheck();
        this._rescheduleTimer();

        // Update-Prüfung der Extension (Netzwerk) ebenfalls erst jetzt, nicht beim Anmelden/Entsperren
        if (this._settings.get_boolean('update-check-enabled')) {
            this._checkExtensionUpdate();
            if (this._gitUpdateTimeoutId) GLib.source_remove(this._gitUpdateTimeoutId);
            this._gitUpdateTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 21600, () => {
                this._checkExtensionUpdate();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _rescheduleTimer() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = null;
        }
        const mins = this._settings ? this._settings.get_int('refresh-interval-minutes') : 30;
        const secs = Math.max(300, mins * 60);

        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._triggerCheck();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _initPlaceholderMenu() {
        const item = new PopupMenu.PopupMenuItem('Initialisiere Systemprüfung …');
        item.reactive = false;
        this._indicator.menu.addMenuItem(item);
    }

    async _checkExtensionUpdate() {
        try {
            const rawUrl = this._settings.get_string('git-raw-metadata-url');
            const res = await this._updateChecker.checkForUpdates(rawUrl);
            const was = !!(this._remoteUpdateInfo && this._remoteUpdateInfo.updateAvailable);
            this._remoteUpdateInfo = (res && res.updateAvailable) ? res : null;
            if (was !== !!this._remoteUpdateInfo && this._lastData) this._rebuildMenu(this._lastData);
        } catch (e) {
            console.warn(`[ubuntu-maintenance] Git update check failed: ${e.message}`);
        }
    }

    _triggerCheck(forceAppimages = false) {
        if (this._isChecking) return;
        this._isChecking = true;

        if (this._indicator) {
            this._indicator.updatePanel('OK', 0, 0, true);
        }

        try {
            // Intervall und Force-Flag der AppImage-Prüfung (Cache im Backend) per Umgebung übergeben
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            const aiHours = this._settings ? this._settings.get_int('appimage-check-interval-hours') : 24;
            launcher.setenv('UM_APPIMAGE_INTERVAL_HOURS', String(aiHours), true);
            launcher.setenv('UM_APPIMAGE_FORCE', forceAppimages ? '1' : '0', true);
            const proc = launcher.spawnv(['/usr/bin/python3', this._backendScript]);

            proc.communicate_utf8_async(null, null, (source, res) => {
                this._isChecking = false;
                try {
                    const [, stdout, stderr] = source.communicate_utf8_finish(res);
                    if (stdout) {
                        const data = JSON.parse(stdout);
                        this._applyCheckResults(data);
                    } else {
                        console.error(`[ubuntu-maintenance] Backend error: ${stderr}`);
                        this._applyCheckResults({
                            overall_state: 'CRITICAL',
                            security_alerts: ['Hintergrundprüfung fehlgeschlagen'],
                            updates: { total: 0, apt: {}, snap: {}, flatpak: {}, appimages: {}, gext: {}, firmware: {}, reboot: {} },
                            security: { ufw: {}, ports: {}, rkhunter: {}, lynis: {} },
                        });
                    }
                } catch (e) {
                    console.error(`[ubuntu-maintenance] Parse error: ${e.message}`);
                }
            });
        } catch (e) {
            this._isChecking = false;
            console.error(`[ubuntu-maintenance] Subprocess launch error: ${e.message}`);
        }
    }

    // Teilprüfung einzelner Update-Bereiche (Klick auf 'System-Updates' oder eine Zeile darunter).
    // Das Menü bleibt offen; die betroffenen Zeilen zeigen während der Prüfung das Aktualisieren-Symbol.
    _checkUpdateCategories(cats, forceAppimages = true) {
        const todo = cats.filter(c => !this._checkingCats.has(c));
        if (todo.length === 0 || this._isChecking) return;
        todo.forEach(c => this._checkingCats.add(c));
        if (this._lastData) this._rebuildMenu(this._lastData);
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            const aiHours = this._settings ? this._settings.get_int('appimage-check-interval-hours') : 24;
            launcher.setenv('UM_APPIMAGE_INTERVAL_HOURS', String(aiHours), true);
            // Ein ausdrücklicher Klick fragt die AppImages neu ab (ersetzt den früheren Eintrag 'AppImages jetzt prüfen')
            launcher.setenv('UM_APPIMAGE_FORCE', todo.includes('appimages') && forceAppimages ? '1' : '0', true);
            // ebenso die Netzabfragen der Workarounds (sonst höchstens alle 24 h)
            launcher.setenv('UM_WORKAROUNDS_FORCE', todo.includes('workarounds') && forceAppimages ? '1' : '0', true);
            const proc = launcher.spawnv(['/usr/bin/python3', this._backendScript, '--check-updates', ...todo]);
            proc.communicate_utf8_async(null, null, (source, res) => {
                todo.forEach(c => this._checkingCats.delete(c));
                try {
                    const [, stdout, stderr] = source.communicate_utf8_finish(res);
                    if (!stdout) throw new Error(stderr || 'keine Ausgabe');
                    this._applyPartialResults(JSON.parse(stdout));
                } catch (e) {
                    console.error(`[ubuntu-maintenance] Teilprüfung fehlgeschlagen: ${e.message}`);
                    if (this._lastData) this._rebuildMenu(this._lastData);
                }
            });
        } catch (e) {
            todo.forEach(c => this._checkingCats.delete(c));
            console.error(`[ubuntu-maintenance] Teilprüfung nicht gestartet: ${e.message}`);
            if (this._lastData) this._rebuildMenu(this._lastData);
        }
    }

    // Ergebnis einer Teilprüfung in den letzten Gesamtstand einarbeiten (Summe und Gesamtstatus neu berechnen)
    _applyPartialResults(part) {
        const data = this._lastData ? JSON.parse(JSON.stringify(this._lastData)) : { security_alerts: [], security: {}, updates: {} };
        data.updates = data.updates || {};
        for (const c of part.checked || [])
            data.updates[c] = part[c];
        if (part.reboot) data.updates.reboot = part.reboot;
        if (part.stats) data.updates.stats = part.stats;
        // Zeitpunkt je Bereich merken (Fußzeile 'Zuletzt geprüft' im Ausklapp-Fenster)
        data.checked_at = { ...(data.checked_at || {}) };
        if (part.timestamp) {
            for (const c of part.checked || [])
                data.checked_at[c] = part.timestamp;
            if (part.reboot) data.checked_at.reboot = part.timestamp;
            if (part.stats) data.checked_at.stats = part.timestamp;
        }
        if (part.blocked_snaps) data.blocked_snaps = part.blocked_snaps;
        const u = data.updates;
        u.total = (u.apt?.total || 0) + (u.snap?.count || 0) + (u.flatpak?.count || 0) +
            (u.appimages?.count || 0) + (u.gext?.count || 0) + (u.firmware?.count || 0);
        const alerts = data.security_alerts || [];
        data.overall_state = alerts.length ? 'CRITICAL' : ((u.total > 0 || u.reboot?.required) ? 'UPDATES' : 'OK');
        this._applyCheckResults(data);
    }

    // Symbol einer Update-Zeile: während einer Teilprüfung das Aktualisieren-Symbol
    _rowIcon(type, iconName) {
        return this._checkingCats.has(type) ? 'view-refresh-symbolic' : iconName;
    }

    _applyCheckResults(data) {
        this._lastData = data;
        if (data && data.timestamp) saveCache(this._cacheFile, data);
        const state = data.overall_state || 'OK';
        const totalUpdates = data.updates?.total || 0;
        const alertsCount = data.security_alerts ? data.security_alerts.length : 0;

        if (this._indicator) {
            this._indicator.updatePanel(state, totalUpdates, alertsCount, false);
        }

        if (this._settings) {
            if (state === 'CRITICAL' && this._settings.get_boolean('notify-on-alert') && this._lastState !== 'CRITICAL') {
                const msg = data.security_alerts ? data.security_alerts.join('\n') : 'Sicherheitsproblem erkannt!';
                Main.notify('Sicherheitswarnung', msg);
            } else if (state === 'UPDATES' && this._settings.get_boolean('notify-on-updates') && this._lastState !== 'UPDATES' && totalUpdates > 0) {
                Main.notify('System-Updates verfügbar', `${totalUpdates} Aktualisierung(en) stehen bereit.`);
            }
        }
        this._lastState = state;

        this._rebuildMenu(data);
    }

    _isDarkMode() {
        if (!this._interfaceSettings) return true;
        const scheme = this._interfaceSettings.get_string('color-scheme');
        return scheme === 'prefer-dark';
    }

    // ==============================================================================
    // Flyover-Sidecar (Popout Fenster rechts neben dem Hauptdropdown)
    // ==============================================================================
    _getHoverSidecar() {
        if (!this._hoverSidecar) {
            this._hoverSidecar = new St.BoxLayout({
                vertical: true,
                style_class: 'maint-sidecar',
                reactive: false,
                can_focus: false,
            });
            Main.uiGroup.add_child(this._hoverSidecar);
            this._hoverSidecar.hide();
        }
        return this._hoverSidecar;
    }

    _hideHoverSidecar(immediate = false) {
        if (this._sidecarHideTimeout) {
            GLib.source_remove(this._sidecarHideTimeout);
            this._sidecarHideTimeout = null;
        }

        if (immediate) {
            if (this._hoverSidecar) {
                this._hoverSidecar.hide();
            }
            return;
        }

        this._sidecarHideTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            if (this._hoverSidecar) {
                this._hoverSidecar.hide();
            }
            this._sidecarHideTimeout = null;
            return GLib.SOURCE_REMOVE;
        });
    }

    _showHoverSidecar(type, targetActor, isDark) {
        if (!this._indicator || !this._indicator.menu || !this._indicator.menu.isOpen) return;

        if (this._sidecarHideTimeout) {
            GLib.source_remove(this._sidecarHideTimeout);
            this._sidecarHideTimeout = null;
        }

        const sidecar = this._getHoverSidecar();
        sidecar.destroy_all_children();

        this._populateSidecar(sidecar, type, isDark);
        sidecar.show();

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._hoverSidecar || !this._indicator || !this._indicator.menu || !this._indicator.menu.isOpen) {
                return GLib.SOURCE_REMOVE;
            }

            try {
                if (!targetActor || !targetActor.get_stage || !targetActor.get_stage()) {
                    return GLib.SOURCE_REMOVE;
                }
                const [menuX, menuY] = this._indicator.menu.actor.get_transformed_position();
                const [menuW, menuH] = this._indicator.menu.actor.get_transformed_size();
                const [targetX, targetY] = targetActor.get_transformed_position();

                const monitor = Main.layoutManager.findMonitorForActor(this._indicator.menu.actor) || Main.layoutManager.primaryMonitor;
                const monitorRight = monitor.x + monitor.width;
                const monitorBottom = monitor.y + monitor.height;

                const sidecarW = sidecar.width > 0 ? sidecar.width : 420;
                const sidecarH = sidecar.height > 0 ? sidecar.height : 240;

                let posX = menuX + menuW + 8;
                if (posX + sidecarW > monitorRight - 10) {
                    posX = menuX - sidecarW - 8;
                }
                if (posX < monitor.x + 8) {
                    posX = monitor.x + 8;
                }

                const panelH = Main.panel ? Main.panel.height : 32;
                const minY = monitor.y + panelH + 8;
                const maxY = monitorBottom - sidecarH - 12;

                let posY = targetY - 14;
                if (posY < minY) posY = minY;
                if (posY > maxY) posY = Math.max(minY, maxY);

                sidecar.set_position(Math.round(posX), Math.round(posY));
                Main.uiGroup.set_child_above_sibling(sidecar, null);
            } catch (e) {
                console.error(`[ubuntu-maintenance] Fehler bei Sidecar-Positionierung: ${e}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _populateSidecar(sidecar, type, isDark) {
        const sidecarBg = isDark ? '#242424' : '#ffffff';
        const sidecarBorder = isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.14)';
        const textColor = isDark ? '#f6f6f6' : '#1a1a1a';
        const dimmedColor = isDark ? '#9a9a9a' : '#666666';
        const statusGreen = isDark ? '#33d17a' : '#26a269';
        const statusOrange = isDark ? '#ff7800' : '#e66100';
        const statusRed = isDark ? '#f66151' : '#c01c28';

        sidecar.style = `background-color: ${sidecarBg}; border: 1px solid ${sidecarBorder}; border-radius: 12px; padding: 14px 16px; min-width: 400px; max-width: 460px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.22);`;

        const data = this._lastData || {};
        const sec = data.security || {};
        const up = data.updates || {};
        const reboot = up.reboot || {};

        if (type === 'ports') {
            const ports = sec.ports || {};
            const all = ports.all_external || [];

            this._addSidecarHeader(sidecar, 'network-wired-symbolic', 'Offene Netzwerk-Ports', `${all.length} extern lauschend`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (all.length === 0) {
                listContainer.add_child(new St.Label({ text: 'Keine extern lauschenden Ports aktiv.', style: `color: ${dimmedColor}; font-size: 11px;` }));
            } else {
                all.forEach(p => {
                    const row = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-top: 3px; margin-bottom: 3px;' });
                    const icon = new St.Icon({
                        icon_name: p.allowed ? 'emblem-ok-symbolic' : 'dialog-warning-symbolic',
                        icon_size: 12,
                        style: `margin-right: 6px; color: ${p.allowed ? statusGreen : statusRed};`,
                    });
                    const portLbl = new St.Label({
                        text: `${p.proto.toUpperCase()} ${p.port} `,
                        style: `color: ${textColor}; font-weight: bold; font-size: 11px; font-feature-settings: "tnum"; min-width: 68px;`,
                    });
                    const srvName = p.service || p.process || 'Dienst';
                    const srvLbl = new St.Label({
                        text: `${srvName} `,
                        style: `color: ${textColor}; font-size: 11px; font-weight: 500;`,
                        x_expand: true,
                    });
                    const ipLbl = new St.Label({
                        text: p.allowed ? '{Autorisiert}' : '{UNBEKANNT}',
                        style: `color: ${p.allowed ? statusGreen : statusRed}; font-size: 11px; font-weight: bold;`,
                    });
                    row.add_child(icon);
                    row.add_child(portLbl);
                    row.add_child(srvLbl);
                    row.add_child(ipLbl);
                    listContainer.add_child(row);
                });
            }
            sidecar.add_child(listContainer);

        } else if (type === 'apt') {
            const apt = up.apt || {};
            const pkgs = apt.package_details || [];
            const phased = apt.phased_details || [];
            const held = apt.held_details || [];

            this._addSidecarHeader(sidecar, 'package-x-generic-symbolic', 'APT Paketverwaltung', `${apt.total || 0} Aktualisierungen`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (pkgs.length === 0 && phased.length === 0 && held.length === 0) {
                listContainer.add_child(new St.Label({ text: '✓ Alle Systempakete sind auf dem neuesten Stand.', style: `color: ${statusGreen}; font-size: 11px; font-weight: 500;` }));
            } else {
                const renderPackageList = (items, headerTitle, titleColor) => {
                    listContainer.add_child(new St.Label({
                        text: headerTitle,
                        style: `color: ${titleColor}; font-size: 11px; font-weight: bold; margin-top: 6px; margin-bottom: 3px;`
                    }));

                    items.slice(0, 12).forEach(it => {
                        const row = new St.BoxLayout({
                            vertical: false,
                            y_align: Clutter.ActorAlign.CENTER,
                            style: 'margin-top: 2px; margin-bottom: 2px;'
                        });

                        const icon = new St.Icon({
                            icon_name: it.is_kernel ? 'computer-symbolic' : 'package-x-generic-symbolic',
                            icon_size: 12,
                            style: `margin-right: 6px; color: ${it.is_kernel ? statusOrange : textColor};`
                        });

                        const nameLbl = new St.Label({
                            text: it.name,
                            style: `color: ${it.is_kernel ? statusOrange : textColor}; font-weight: ${it.is_kernel ? 'bold' : '600'}; font-size: 11px; min-width: 130px;`
                        });

                        const descText = it.is_kernel && !it.desc ? 'Linux-Kernel Update' : (it.desc || '');
                        const descLbl = new St.Label({
                            text: descText ? ` ${descText}` : '',
                            style: `color: ${dimmedColor}; font-size: 11px;`,
                            x_expand: true,
                        });
                        descLbl.clutter_text.set_line_wrap(true);

                        row.add_child(icon);
                        row.add_child(nameLbl);
                        row.add_child(descLbl);

                        if (it.is_kernel) {
                            const badge = new St.Label({
                                text: '{Kernel}',
                                style: `color: ${statusOrange}; font-size: 10px; font-weight: bold; margin-left: 4px;`
                            });
                            row.add_child(badge);
                        }

                        listContainer.add_child(row);
                    });

                    if (items.length > 12) {
                        listContainer.add_child(new St.Label({
                            text: `… und ${items.length - 12} weitere Pakete`,
                            style: `color: ${dimmedColor}; font-size: 10px; margin-top: 2px;`
                        }));
                    }
                };

                if (pkgs.length > 0) {
                    renderPackageList(pkgs, 'Verfügbare Aktualisierungen:', textColor);
                }
                if (phased.length > 0) {
                    renderPackageList(phased, 'Phased/Holdback zurückgehalten:', dimmedColor);
                }
                if (held.length > 0) {
                    renderPackageList(held, 'Gepinnte Pakete (Hold):', dimmedColor);
                }
            }
            sidecar.add_child(listContainer);

        } else if (type === 'snap') {
            const snap = up.snap || {};
            const pkgs = snap.packages || [];
            const blocked = data.blocked_snaps || [];

            this._addSidecarHeader(sidecar, 'system-software-install-symbolic', 'Snap Anwendungs-Updates', `${snap.count || 0} ausstehend`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (pkgs.length === 0) {
                listContainer.add_child(new St.Label({ text: '✓ Alle installierten Snaps sind aktuell.', style: `color: ${statusGreen}; font-size: 11px; font-weight: 500;` }));
            } else {
                listContainer.add_child(new St.Label({ text: `Ausstehend: ${pkgs.join(', ')}`, style: `color: ${textColor}; font-size: 11px;` }));
            }
            if (blocked.length > 0) {
                listContainer.add_child(new St.Label({
                    text: `⚠️ Blockiert durch laufende Prozesse: ${blocked.join(', ')}`,
                    style: `color: ${statusOrange}; font-size: 11px; margin-top: 6px; font-weight: 500;`,
                }));
            }
            sidecar.add_child(listContainer);

        } else if (type === 'flatpak') {
            const flatpak = up.flatpak || {};
            const pkgs = flatpak.packages || [];

            this._addSidecarHeader(sidecar, 'application-x-executable-symbolic', 'Flatpak Apps & Runtimes', `${flatpak.count || 0} ausstehend`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            const fpErrors = flatpak.errors || [];
            if (pkgs.length === 0 && fpErrors.length === 0) {
                listContainer.add_child(new St.Label({ text: '✓ Alle Flatpak-Laufzeitumgebungen und Apps sind aktuell.', style: `color: ${statusGreen}; font-size: 11px; font-weight: 500;` }));
            } else if (pkgs.length > 0) {
                listContainer.add_child(new St.Label({ text: pkgs.join(', '), style: `color: ${textColor}; font-size: 11px;` }));
            }
            fpErrors.forEach(e => listContainer.add_child(new St.Label({
                text: `${e.installation === 'user' ? 'Benutzer' : 'System'}: nicht prüfbar (${e.error})`,
                style: `color: ${statusOrange}; font-size: 11px;` })));
            sidecar.add_child(listContainer);

        } else if (type === 'appimages') {
            const ai = up.appimages || {};
            const apps = ai.apps || [];

            this._addSidecarHeader(sidecar, 'package-x-generic-symbolic', 'AppImages (AM)', `${ai.count || 0} ausstehend`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (apps.length === 0) {
                listContainer.add_child(new St.Label({ text: 'Keine AM-verwalteten AppImages gefunden.', style: `color: ${dimmedColor}; font-size: 11px;` }));
            } else {
                apps.forEach(a => {
                    let mark, color, detail;
                    if (a.state === 'update') {
                        mark = '↑'; color = statusOrange; detail = `${a.installed} → ${a.latest}`;
                    } else if (a.state === 'ok') {
                        mark = '✓'; color = statusGreen; detail = a.installed;
                    } else {
                        mark = '?'; color = dimmedColor;
                        detail = a.hint === 'github-api'
                            ? 'nicht prüfbar (GitHub-Anfragelimit; wird nach 1 h erneut versucht, Abhilfe: GitHub-Token per „am apikey“, siehe Einstellungen)'
                            : (a.hint === 'no-version' ? 'nicht prüfbar (der Updater lieferte keine Version)' : 'Prüfung fehlgeschlagen');
                    }
                    const rowBox = new St.BoxLayout({ vertical: false, style: 'margin-bottom: 3px;' });
                    rowBox.add_child(new St.Label({ text: `${mark} ${a.name}`, style: `color: ${color}; font-size: 11px; font-weight: 600; min-width: 150px;` }));
                    const d = new St.Label({ text: detail, style: `color: ${dimmedColor}; font-size: 10px;`, x_expand: true });
                    d.clutter_text.set_line_wrap(true);
                    rowBox.add_child(d);
                    listContainer.add_child(rowBox);
                });
                if (ai.checked_at) {
                    const when = GLib.DateTime.new_from_unix_local(ai.checked_at).format('%d.%m. %H:%M');
                    listContainer.add_child(new St.Label({ text: `Stand: ${when} (Prüfintervall ${ai.interval_hours} h, Klick auf die Zeile „AppImages (AM)“ fragt neu ab)`, style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;` }));
                }
                if ((ai.count || 0) > 0) {
                    listContainer.add_child(new St.Label({ text: 'Aktualisieren: „System aktualisieren …“ im Hauptmenü.', style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;` }));
                }
            }
            sidecar.add_child(listContainer);

        } else if (type === 'gext') {
            const gx = up.gext || {};
            const exts = gx.extensions || [];

            this._addSidecarHeader(sidecar, 'application-x-addon-symbolic', 'GNOME Shell Extensions (gext)', gx.broken ? 'defekt' : `${gx.count || 0} ausstehend`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (gx.broken) {
                listContainer.add_child(new St.Label({ text: '⚠️ gext lässt sich nicht starten (' + (gx.error || 'unbekannter Fehler') + ').', style: `color: ${statusOrange}; font-size: 11px; font-weight: 500;` }));
                const hint = new St.Label({ text: 'Typische Ursache: pipx-Umgebung nach einem Python-Sprung (z. B. Ubuntu 24.04 → 26.04).', style: `color: ${dimmedColor}; font-size: 10px; margin-top: 4px;` });
                hint.clutter_text.set_line_wrap(true);
                listContainer.add_child(hint);
                listContainer.add_child(new St.Label({ text: 'Reparieren: „System aktualisieren …“ im Hauptmenü.', style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;` }));
            } else if (exts.length === 0) {
                listContainer.add_child(new St.Label({ text: 'Keine Extensions von extensions.gnome.org gefunden.', style: `color: ${dimmedColor}; font-size: 11px;` }));
            } else {
                exts.forEach(e => {
                    const upd = e.state === 'update';
                    const rowBox = new St.BoxLayout({ vertical: false, style: 'margin-bottom: 3px;' });
                    rowBox.add_child(new St.Label({ text: `${upd ? '↑' : '✓'} ${e.name}`, style: `color: ${upd ? statusOrange : statusGreen}; font-size: 11px; font-weight: 600; min-width: 150px;` }));
                    const d = new St.Label({ text: upd ? (e.detail || 'Update verfügbar') : (e.version || 'aktuell'), style: `color: ${dimmedColor}; font-size: 10px;`, x_expand: true });
                    d.clutter_text.set_line_wrap(true);
                    rowBox.add_child(d);
                    listContainer.add_child(rowBox);
                });
                if ((gx.count || 0) > 0) {
                    listContainer.add_child(new St.Label({ text: 'Aktualisieren: „System aktualisieren …“ im Hauptmenü.', style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;` }));
                }
            }
            sidecar.add_child(listContainer);

        } else if (type === 'firmware') {
            const fw = up.firmware || {};
            const devs = fw.devices || [];

            this._addSidecarHeader(sidecar, 'computer-symbolic', 'Geräte-Firmware (fwupd)', `${fw.count || 0} verfügbar`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (devs.length === 0) {
                listContainer.add_child(new St.Label({ text: '✓ Alle Geräte-Firmwares (UEFI, Controller, Peripherie) sind aktuell.', style: `color: ${statusGreen}; font-size: 11px; font-weight: 500;` }));
            } else {
                listContainer.add_child(new St.Label({ text: `Aktualisierungen verfügbar für:\n${devs.join('\n')}`, style: `color: ${statusOrange}; font-size: 11px;` }));
            }
            sidecar.add_child(listContainer);

        } else if (type === 'release') {
            const rel = data.release || {};
            const wa = (data.updates || {}).workarounds || {};
            const waiting = rel.state === 'available' ? (wa.entries || []).length : 0;
            let lines;
            if (rel.state === 'available') {
                this._addSidecarHeader(sidecar, 'software-update-available-symbolic', 'Neues Ubuntu-Release',
                    `${rel.release || '?'} wird angeboten (läuft: ${rel.running_name || '?'})`, textColor, dimmedColor);
                lines = [
                    'Laut „do-release-upgrade -c“ steht ein Upgrade bereit',
                    '(Einstellung in /etc/update-manager/release-upgrades).',
                    'Die Extension startet kein Release-Upgrade. Vorher sichern,',
                    'dann von Hand: sudo do-release-upgrade',
                    'Abfrage höchstens einmal am Tag.',
                ];
            } else if (rel.state === 'none') {
                this._addSidecarHeader(sidecar, 'distributor-logo-symbolic', 'Ubuntu-Release',
                    `${rel.running_name || '?'} ist aktuell`, textColor, dimmedColor);
                lines = [
                    'Laut „do-release-upgrade -c“ gibt es kein neueres Release',
                    '(Einstellung in /etc/update-manager/release-upgrades;',
                    'Standard bei LTS: nur das nächste LTS, ab dessen .1).',
                    'Abfrage höchstens einmal am Tag, nach einem Release-',
                    'Upgrade sofort neu.',
                ];
            } else {
                this._addSidecarHeader(sidecar, 'distributor-logo-symbolic', 'Ubuntu-Release',
                    `${rel.running_name || '?'}, Prüfung nicht möglich`, textColor, dimmedColor);
                lines = [
                    `Die Abfrage „do-release-upgrade -c“ ist gescheitert:`,
                    String(rel.error || 'unbekannter Fehler').slice(0, 60),
                    'Neuer Versuch frühestens nach einer Stunde.',
                ];
            }
            if (waiting) lines.push(`Achtung: ${waiting} Workaround(s) eingetragen,`, 'vor dem Upgrade die Zeile „Workarounds“ prüfen.');
            for (const t of lines) {
                const l = new St.Label({ text: t, style: `color: ${t.startsWith('Achtung') || t.startsWith('vor dem') ? statusOrange : dimmedColor}; font-size: 11px; margin-top: 2px;` });
                l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                sidecar.add_child(l);
            }

        } else if (type === 'battery') {
            const bat = data.battery || {};
            const fmt = v => (v == null ? '?' : String(v).replace('.', ','));
            this._addSidecarHeader(sidecar, 'battery-good-symbolic', 'Akkuzustand',
                bat.soh == null ? 'Kapazität unbekannt' : `${fmt(bat.soh)} % der Nennkapazität`, textColor, dimmedColor);
            const box = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            const row = (k, v, color = textColor) => {
                const r = new St.BoxLayout({ vertical: false, style: 'margin-bottom: 2px;' });
                r.add_child(new St.Label({ text: k, style: `color: ${dimmedColor}; font-size: 11px; width: 150px;` }));
                r.add_child(new St.Label({ text: v, style: `color: ${color}; font-size: 11px; font-weight: 600; font-feature-settings: "tnum";` }));
                box.add_child(r);
            };
            for (const b of bat.batteries || []) {
                if ((bat.batteries || []).length > 1)
                    box.add_child(new St.Label({ text: b.name, style: `color: ${textColor}; font-size: 11px; font-weight: 700; margin-top: 6px;` }));
                const warn = b.soh != null && b.soh < (bat.warn_below || 90);
                row('Kapazität', b.soh == null ? 'unbekannt' : `${fmt(b.soh)} %  (${fmt(b.full)} von ${fmt(b.design)} ${b.unit})`,
                    b.soh == null ? dimmedColor : (warn ? statusOrange : statusGreen));
                if (b.cycles != null) row('Ladezyklen', String(b.cycles));
                const st = { Charging: 'lädt', Discharging: 'entlädt', Full: 'voll', 'Not charging': 'lädt nicht' }[b.status] || b.status || '?';
                if (b.capacity != null) row('Ladestand', `${b.capacity} % (${st})`);
                if (b.end_threshold != null)
                    row('Ladegrenzen', `${b.start_threshold != null ? b.start_threshold + ' % bis ' : 'bis '}${b.end_threshold} %`);
                if (b.manufacturer || b.model) row('Hersteller/Modell', `${b.manufacturer} ${b.model}`.trim());
            }
            const note = new St.Label({
                text: `Kapazität = heute speicherbare Energie gegenüber dem Neuzustand.\n` +
                    `Unter ${bat.warn_below || 90} % gilt der Akku hier als gealtert (orange); das ist ein Hinweis, kein Defekt.\n` +
                    'Ladegrenzen schonen den Akku, wenn das Gerät meist am Netz hängt.',
                style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;`,
            });
            note.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            box.add_child(note);
            sidecar.add_child(box);

        } else if (type === 'workarounds') {
            this._populateWorkaroundsSidecar(sidecar, up.workarounds || {}, isDark, textColor, dimmedColor);

        } else if (type === 'stats') {
            this._populateStatsSidecar(sidecar, up.stats || {}, isDark, textColor, dimmedColor);

        } else if (type === 'rkhunter') {
            const rk = sec.rkhunter || {};
            const warns = rk.warnings || [];

            this._addSidecarHeader(sidecar, 'system-search-symbolic', 'Rootkit-Hunter Status', `${rk.warnings_count || 0} Funde`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (warns.length === 0) {
                listContainer.add_child(new St.Label({ text: '✓ Keine Rootkits, Trojaner oder Hook-Muster erkannt.', style: `color: ${statusGreen}; font-size: 11px; font-weight: 500;` }));
            } else {
                listContainer.add_child(new St.Label({ text: 'Gefundene Warnungen im Audit-Log:', style: `color: ${statusRed}; font-size: 11px; font-weight: bold; margin-bottom: 4px;` }));
                warns.slice(0, 8).forEach(w => {
                    const wl = new St.Label({ text: `• ${w}`, style: `color: ${textColor}; font-size: 10px; margin-bottom: 2px;` });
                    wl.clutter_text.set_line_wrap(true);
                    listContainer.add_child(wl);
                });
            }
            listContainer.add_child(new St.Label({ text: 'KI-Übergabe: Menüeintrag „Diagnose für KI kopieren“ unten im Hauptmenü.', style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;` }));
            sidecar.add_child(listContainer);

        } else if (type === 'logs') {
            const lg = sec.logs || {};
            const cats = lg.categories || [];

            this._addSidecarHeader(sidecar, 'dialog-information-symbolic', 'System-Logs (aktueller Boot)', `${lg.flagged || 0} auffällig`, textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            cats.forEach(c => {
                let mark, color;
                if (c.alert) { mark = '!'; color = statusOrange; }
                else if (c.count === 0) { mark = '✓'; color = statusGreen; }
                else { mark = 'i'; color = dimmedColor; }

                const head = new St.BoxLayout({ vertical: false, style: 'margin-top: 4px;' });
                head.add_child(new St.Label({ text: `${mark} ${c.label}`, style: `color: ${color}; font-size: 11px; font-weight: 600; min-width: 190px;` }));
                head.add_child(new St.Label({ text: `${c.count}${c.new ? `  (NEU: ${c.new})` : ''}`, style: `color: ${c.new ? statusOrange : textColor}; font-size: 11px;`, x_expand: true }));
                listContainer.add_child(head);

                (c.top || []).slice(0, 2).forEach(t => {
                    const tl = new St.Label({ text: `${t.count}× ${t.new ? 'NEU ' : ''}${t.text}`, style: `color: ${t.new || t.exceeded ? statusOrange : dimmedColor}; font-size: 10px; margin-left: 14px;` });
                    tl.clutter_text.set_line_wrap(true);
                    listContainer.add_child(tl);
                });

                // Unterdrücktes bleibt sichtbar (bekannte Meldungen samt Begründung)
                const shown = ((c.suppressed || {}).items || []).filter(s => !s.exceeded);
                if (shown.length > 0) {
                    const st = new St.Label({ text: `unterdrückt (bekannt): ${shown.map(s => `${s.count}× ${s.reason}`).join('; ')}`, style: `color: ${dimmedColor}; font-size: 10px; font-style: italic; margin-left: 14px;` });
                    st.clutter_text.set_line_wrap(true);
                    listContainer.add_child(st);
                }
            });
            listContainer.add_child(new St.Label({ text: 'KI-Übergabe: Menüeintrag „Diagnose für KI kopieren“ unten im Hauptmenü.', style: `color: ${dimmedColor}; font-size: 10px; margin-top: 8px;` }));
            sidecar.add_child(listContainer);

        } else if (type === 'kernel') {
            const kn = sec.kernel || {};
            const nvk = kn.nvidia || {};
            this._addSidecarHeader(sidecar, 'applications-system-symbolic', 'Kernel', (kn.flagged || 0) > 0 ? `{${kn.flagged} Hinweis}` : '{OK}', textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            const addLine = (ok, text) => {
                const l = new St.Label({ text: `${ok ? '✓' : '!'} ${text}`, style: `color: ${ok ? statusGreen : statusOrange}; font-size: 11px; margin-top: 3px;` });
                l.clutter_text.set_line_wrap(true);
                listContainer.add_child(l);
            };
            addLine(!!kn.running_ok, `Läuft: ${kn.running || '?'} (Typ ${kn.flavour || '?'}, erlaubt: ${(kn.allowed || []).join(', ')})`);
            const fi = kn.foreign_installed || [];
            addLine(fi.length === 0, fi.length ? `Fremd-Kernel installiert: ${fi.slice(0, 3).join(', ')}${fi.length > 3 ? ' …' : ''}` : 'Kein Fremd-Kernel installiert');
            if (nvk.hardware) {
                const bad = nvk.driver_installed && !nvk.module_loaded;
                addLine(!bad, nvk.module_loaded ? 'NVIDIA-Modul geladen' : (nvk.driver_installed ? 'NVIDIA-Treiber installiert, Modul NICHT geladen' : 'Kein NVIDIA-Treiber installiert'));
            }
            sidecar.add_child(listContainer);

        } else if (type === 'ufw') {
            const ufw = sec.ufw || {};

            this._addSidecarHeader(sidecar, 'security-high-symbolic', 'Firewall (UFW) Status', ufw.active ? '{Aktiv}' : '{INAKTIV}', textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            listContainer.add_child(new St.Label({
                text: ufw.active
                    ? '✓ Eingehende Verbindungen sind standardmäßig blockiert.\n✓ Nur autorisierte Dienste und Ports werden akzeptiert.'
                    : '⚠️ Firewall ist abgeschaltet! Eingehender Datenverkehr ist ungeschützt.',
                style: `color: ${ufw.active ? statusGreen : statusRed}; font-size: 11px;`,
            }));
            sidecar.add_child(listContainer);

        } else if (type === 'lynis') {
            const lynis = sec.lynis || {};

            this._addSidecarHeader(sidecar, 'view-list-symbolic', 'Lynis System-Audit', lynis.timer_active ? '{Timer Aktiv}' : '{Timer Inaktiv}', textColor, dimmedColor);

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            listContainer.add_child(new St.Label({
                text: lynis.timer_active
                    ? '✓ Der systemd-Timer (lynis.timer) führt regelmäßige nächtliche System-Audits durch.'
                    : 'Der automatische Audit-Timer ist nicht aktiv.',
                style: `color: ${lynis.timer_active ? textColor : dimmedColor}; font-size: 11px;`,
            }));
            sidecar.add_child(listContainer);

        } else if (type === 'reboot') {
            const pkgs = reboot.packages || [];

            this._addSidecarHeader(
                sidecar,
                'system-reboot-symbolic',
                'Systemneustart-Status',
                reboot.required ? '{Neustart erforderlich}' : '{Kein Neustart erforderlich}',
                textColor,
                dimmedColor
            );

            const listContainer = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
            if (reboot.required) {
                listContainer.add_child(new St.Label({
                    text: '⚠️ Ein Systemneustart ist erforderlich, um Aktualisierungen (z. B. Kernel) abzuschließen.',
                    style: `color: ${statusRed}; font-size: 11px; font-weight: bold; margin-bottom: 4px;`,
                }));
                if (pkgs.length > 0) {
                    listContainer.add_child(new St.Label({
                        text: `Auslöser:\n• ${pkgs.join('\n• ')}`,
                        style: `color: ${textColor}; font-size: 11px;`,
                    }));
                }
            } else {
                listContainer.add_child(new St.Label({
                    text: '✓ Kein Neustart erforderlich.\nAlle Systemdienste und Kernel-Module laufen aktuell.',
                    style: `color: ${statusGreen}; font-size: 11px; font-weight: 500;`,
                }));
            }
            sidecar.add_child(listContainer);
        }

        // Fußzeile: wann dieser Bereich zuletzt geprüft wurde (AppImages hat eine eigene 'Stand'-Zeile)
        if (type !== 'appimages') {
            const when = this._checkedAtText(type);
            if (when) {
                sidecar.add_child(new St.Label({
                    text: `Zuletzt geprüft: ${when}`,
                    style: `color: ${dimmedColor}; font-size: 10px; margin-top: 10px;`,
                }));
            }
        }
    }

    // Workarounds: je Eintrag Behelf, worauf gewartet wird, Ergebnis jeder Prüfung und was nach der Lösung zu tun ist
    _populateWorkaroundsSidecar(sidecar, wa, isDark, textColor, dimmedColor) {
        const col = {
            alert: isDark ? '#f66151' : '#c01c28',
            warn: isDark ? '#ff7800' : '#e66100',
            hint: isDark ? '#78aeed' : '#1c71d8',
            error: dimmedColor,
            ok: dimmedColor,
        };
        const word = { alert: '{Problem aktiv}', warn: '{Warnung}', hint: '{Lösung prüfen}', error: '{nicht prüfbar}', ok: '{wartet}' };
        const mark = { alert: '!', warn: '!', hint: '?', error: '×', ok: '·' };
        const entries = wa.entries || [];
        this._addSidecarHeader(sidecar, 'applications-engineering-symbolic', 'Workarounds',
            `${entries.length} eingetragen, Prüfung auf Lösung und Symptom`, textColor, dimmedColor);
        // Automatischer Umbruch lässt die Höhe des Sidecars falsch berechnen (Text läuft über den Rand);
        // deshalb wortweise selbst umbrechen (Zeichenzahl passend zur Schriftgröße) wie bei der Statistik.
        const wrap = (text, style, maxChars = 76) => {
            const lines = [];
            for (const para of String(text).split('\n')) {
                let cur = '';
                for (let word of para.split(/\s+/).filter(Boolean)) {
                    while (word.length > maxChars) {
                        if (cur) { lines.push(cur); cur = ''; }
                        lines.push(word.slice(0, maxChars));
                        word = word.slice(maxChars);
                    }
                    if (cur && cur.length + 1 + word.length > maxChars) { lines.push(cur); cur = word; }
                    else cur = cur ? `${cur} ${word}` : word;
                }
                lines.push(cur);
            }
            const l = new St.Label({ text: lines.join('\n'), style });
            l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            return l;
        };
        const box = new St.BoxLayout({ vertical: true, style: 'margin-top: 8px;' });
        if (wa.error)
            box.add_child(wrap(wa.error, `color: ${col.warn}; font-size: 11px; margin-bottom: 6px;`));
        entries.forEach((e, idx) => {
            const head = new St.BoxLayout({ vertical: false, style: `margin-top: ${idx ? 12 : 2}px;` });
            const t = wrap(e.title || e.id, `color: ${textColor}; font-size: 11px; font-weight: 700;`, 52);
            t.x_expand = true;
            head.add_child(t);
            head.add_child(new St.Label({ text: word[e.state] || '', style: `color: ${col[e.state]}; font-size: 11px; font-weight: 700; margin-left: 8px;` }));
            box.add_child(head);
            if (e.workaround)
                box.add_child(wrap(`Behelf: ${e.workaround}`, `color: ${dimmedColor}; font-size: 10px; margin-top: 2px;`, 84));
            if (e.waiting_for)
                box.add_child(wrap(`Wartet auf: ${e.waiting_for}`, `color: ${dimmedColor}; font-size: 10px; margin-top: 2px;`, 84));
            (e.checks || []).forEach(c => {
                box.add_child(wrap(`${mark[c.state] || '·'} ${c.label}: ${c.text}`,
                    `color: ${c.state === 'ok' ? textColor : col[c.state]}; font-size: 11px; margin-top: 3px; margin-left: 4px;`, 68));
                (c.detail || []).slice(0, 5).forEach(d =>
                    box.add_child(wrap(d, `color: ${dimmedColor}; font-size: 10px; margin-left: 14px;`, 80)));
            });
            if (e.when_fixed && e.state !== 'ok')
                box.add_child(wrap(`Danach: ${e.when_fixed}`, `color: ${dimmedColor}; font-size: 10px; margin-top: 3px;`, 84));
        });
        box.add_child(wrap('Einträge pro Rechner in ~/.config/ubuntu-maintenance-indicator/workarounds.json. ' +
            'Netzabfragen höchstens einmal am Tag, Klick auf die Zeile prüft sofort. ' +
            '„Lösung prüfen“ ist ein Hinweis, kein Beweis: erst nach eigenem Test den Behelf entfernen.',
        `color: ${dimmedColor}; font-size: 10px; margin-top: 10px;`, 84));
        sidecar.add_child(box);
    }

    // Balken: Sicherheitsanteil (blau) und übrige Updates (grau), je Block auf den größten Wert skaliert
    _populateStatsSidecar(sidecar, stats, isDark, textColor, dimmedColor) {
        const secColor = isDark ? '#78aeed' : '#1c71d8';
        const restColor = isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(0, 0, 0, 0.22)';
        const BAR = 150;
        this._addSidecarHeader(sidecar, 'x-office-calendar-symbolic', 'Installierte APT-Updates', 'Pakete, davon Sicherheitsupdates', textColor, dimmedColor);

        const label = (text, color, width, right = false, bold = false) => new St.Label({
            text, y_align: Clutter.ActorAlign.CENTER,
            style: `color: ${color}; font-size: 11px; font-weight: ${bold ? 700 : 500}; font-feature-settings: "tnum"; width: ${width}px;${right ? ' text-align: right;' : ''}`,
        });
        const block = (title, lastTitle, rows) => {
            const head = new St.BoxLayout({ vertical: false, style: 'margin-top: 10px; margin-bottom: 2px;' });
            head.add_child(label(title, textColor, 62 + BAR + 8, false, true));
            head.add_child(label('Gesamt', dimmedColor, 48, true));
            head.add_child(label('Sicherh.', dimmedColor, 54, true));
            if (lastTitle) head.add_child(label(lastTitle, dimmedColor, 44, true));
            sidecar.add_child(head);
            const max = Math.max(1, ...rows.map(r => r.total));
            for (const r of rows) {
                const row = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-top: 2px; margin-bottom: 2px;' });
                row.add_child(label(r.name, textColor, 62));
                const bar = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: `width: ${BAR}px; margin-right: 8px;` });
                const full = r.total > 0 ? Math.max(2, Math.round(BAR * r.total / max)) : 0;
                const secW = r.total > 0 ? Math.round(full * r.security / r.total) : 0;
                for (const [w, c] of [[secW, secColor], [full - secW, restColor]])
                    if (w > 0) bar.add_child(new St.Widget({ style: `background-color: ${c}; width: ${w}px; height: 8px;` }));
                row.add_child(bar);
                row.add_child(label(String(r.total), r.total ? textColor : dimmedColor, 48, true));
                row.add_child(label(String(r.security), r.security ? secColor : dimmedColor, 54, true));
                if (lastTitle) row.add_child(label(r.extra, textColor, 44, true));
                sidecar.add_child(row);
            }
        };
        const WD = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
        const MON = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
        block('Letzte 7 Tage', '', (stats.days || []).map(d => {
            const [y, m, t] = d.date.split('-').map(Number);
            return { ...d, name: `${WD[new Date(y, m - 1, t).getDay()]} ${d.date.slice(8)}.${d.date.slice(5, 7)}.` };
        }));
        block('Letzte 6 Monate', 'Ø/Tag', (stats.months || []).map(m => ({
            ...m, name: `${MON[Number(m.month.slice(5)) - 1]} ${m.month.slice(0, 4)}`, extra: m.per_day.toFixed(1).replace('.', ',') })));

        const note = new St.Label({
            text: 'Blau: Sicherheitsupdates, belegt durch Paketquelle oder Changelog.\n' +
                'Der Anteil ist eine Untergrenze: Kernel und Fremdquellen (z. B. Browser)\n' +
                'kennzeichnen Sicherheit dort meist nicht.',
            style: `color: ${dimmedColor}; font-size: 10px; margin-top: 10px;`,
        });
        note.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        sidecar.add_child(note);
    }

    // Zeitpunkt der letzten Prüfung eines Bereichs als 'TT.MM. HH:MM' (Teilprüfung, sonst Vollprüfung)
    _checkedAtText(type) {
        const data = this._lastData || {};
        // Die Release-Abfrage hat einen eigenen Zwischenspeicher (24 h), deshalb deren Zeitpunkt.
        const own = type === 'release' && data.release ? data.release.checked_at : null;
        const iso = own || (data.checked_at && data.checked_at[type]) || data.timestamp;
        if (!iso) return '';
        const dt = new Date(iso);
        if (isNaN(dt.getTime())) return '';
        const p = n => String(n).padStart(2, '0');
        return `${p(dt.getDate())}.${p(dt.getMonth() + 1)}. ${p(dt.getHours())}:${p(dt.getMinutes())}`;
    }

    _addSidecarHeader(sidecar, iconName, title, subtitle, textColor, dimmedColor) {
        const hRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 16,
            style: `margin-right: 8px; color: ${textColor};`,
        });
        const tLabel = new St.Label({
            text: title,
            style: `color: ${textColor}; font-weight: 800; font-size: 13px;`,
        });
        hRow.add_child(icon);
        hRow.add_child(tLabel);
        sidecar.add_child(hRow);

        if (subtitle) {
            const subLabel = new St.Label({
                text: subtitle,
                style: `color: ${dimmedColor}; font-size: 11px; margin-left: 24px; margin-top: 1px;`,
            });
            sidecar.add_child(subLabel);
        }
    }

    // ==============================================================================
    // Haupt-Dropdown Menü Aufbau (3 Kacheln & Flyover Hover Bindings)
    // ==============================================================================
    _rebuildMenu(data) {
        if (!this._indicator || !this._indicator.menu) return;
        const menu = this._indicator.menu;
        menu.removeAll();

        const isDark = this._isDarkMode();
        const textColor = isDark ? '#f6f6f6' : '#1a1a1a';
        const cardBorderColor = isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.16)';
        const cardBgColor = isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.035)';
        const statusGreen = isDark ? '#33d17a' : '#26a269';
        const statusOrange = isDark ? '#ff7800' : '#e66100';
        const statusRed = isDark ? '#f66151' : '#c01c28';
        const statusBlue = isDark ? '#78aeed' : '#1c71d8';
        const dimmedColor = isDark ? '#9a9996' : '#77767b';

        const styleTitle = `color: ${textColor}; font-weight: 800; font-size: 13px;`;
        const cardStyle = `border: 1px solid ${cardBorderColor}; background-color: ${cardBgColor}; border-radius: 8px; padding: 10px 14px; margin: 4px 6px; min-width: 380px;`;

        const state = data.overall_state || 'OK';
        const up = data.updates || {};
        const sec = data.security || {};
        const apt = up.apt || {};
        const snap = up.snap || {};
        const flatpak = up.flatpak || {};
        const appimages = up.appimages || {};
        const gext = up.gext || {};
        const fw = up.firmware || {};
        const wa = up.workarounds || {};
        const reboot = up.reboot || {};
        const ufw = sec.ufw || {};
        const ports = sec.ports || {};
        const rk = sec.rkhunter || {};
        const lynis = sec.lynis || {};
        const logs = sec.logs || {};
        const totalUpdates = up.total || 0;

        const hostName = GLib.get_host_name() || 'Ubuntu Host';

        // ======================================================================
        // Optionaler Extension-Update Banner (falls im Git eine neuere Version)
        // ======================================================================
        if (this._remoteUpdateInfo && this._remoteUpdateInfo.updateAvailable) {
            const bannerItem = new PopupMenu.PopupImageMenuItem(
                `Extension Update v${this._remoteUpdateInfo.remoteVersion} verfügbar!`,
                'software-update-available-symbolic'
            );
            bannerItem.connect('activate', () => {
                this._launchTerminal(`python3 '${GLib.build_filenamev([this.path, 'selfupdate.py'])}'`);
            });
            menu.addMenuItem(bannerItem);
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        // ======================================================================
        // RAHMEN 1: Kopf (PC Name, Letzte Prüfung, Reboot-Status, Gesamtstatus)
        // ======================================================================
        const card1Item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'maint-card-item',
        });
        const card1Box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'maint-card-box',
            style: cardStyle,
        });

        const title1Row = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
        const hostIcon = new St.Icon({
            icon_name: 'computer-symbolic',
            icon_size: 16,
            style: `margin-right: 8px; color: ${textColor};`,
        });
        const header1Label = new St.Label({
            text: hostName,
            style: styleTitle,
        });

        let statusText = '{System geschützt & aktuell}';
        let statusCol = statusGreen;
        if (state === 'CRITICAL') {
            statusText = '{Sicherheitswarnung!}';
            statusCol = statusRed;
        } else if (state === 'UPDATES') {
            statusText = `{${totalUpdates} Update${totalUpdates === 1 ? '' : 's'} verfügbar}`;
            statusCol = statusOrange;
        }

        const header1Status = new St.Label({
            text: `  ${statusText}`,
            style: `font-size: 11px; font-weight: bold; color: ${statusCol}; margin-left: 6px;`,
        });

        title1Row.add_child(hostIcon);
        title1Row.add_child(header1Label);
        title1Row.add_child(header1Status);
        card1Box.add_child(title1Row);

        let tsStr = 'gerade eben';
        if (data.timestamp) {
            try {
                const dt = new Date(data.timestamp);
                tsStr = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            } catch (e) {
                tsStr = data.timestamp;
            }
        }
        const timeRow = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'margin-left: 24px; margin-top: 2px;',
        });
        const timeIcon = new St.Icon({
            icon_name: 'preferences-system-time-symbolic',
            icon_size: 12,
            style: `margin-right: 5px; color: ${dimmedColor};`,
        });
        const timeLabel = new St.Label({
            text: `Letzte Prüfung: ${tsStr}`,
            style: `color: ${dimmedColor}; font-size: 11px;`,
        });
        timeRow.add_child(timeIcon);
        timeRow.add_child(timeLabel);
        card1Box.add_child(timeRow);

        // Zeile 3: Info ob Neustart erforderlich direkt unter der letzten Prüfung
        const rebootRow = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            can_focus: true,
            track_hover: true,
            style_class: 'maint-interactive-row',
            style: 'margin-left: 18px; margin-top: 2px;',
        });
        const rebootIcon = new St.Icon({
            icon_name: 'system-reboot-symbolic',
            icon_size: 12,
            style: `margin-right: 5px; color: ${reboot.required ? statusRed : statusGreen};`,
        });
        const rebootTextLabel = new St.Label({
            text: 'Neustart: ',
            style: `color: ${dimmedColor}; font-size: 11px;`,
        });
        const rebootStatusLabel = new St.Label({
            text: reboot.required ? '{Erforderlich}' : '{Nicht erforderlich}',
            style: `font-size: 11px; font-weight: bold; color: ${reboot.required ? statusRed : statusGreen}; font-feature-settings: "tnum";`,
        });
        rebootRow.add_child(rebootIcon);
        rebootRow.add_child(rebootTextLabel);
        rebootRow.add_child(rebootStatusLabel);

        rebootRow.connect('enter-event', () => {
            this._showHoverSidecar('reboot', rebootRow, isDark);
            return Clutter.EVENT_PROPAGATE;
        });
        rebootRow.connect('leave-event', () => {
            this._hideHoverSidecar();
            return Clutter.EVENT_PROPAGATE;
        });
        card1Box.add_child(rebootRow);

        // Zeile 4: Akkuzustand (nur mit Akku), Details im Sidecar
        const bat = data.battery || {};
        if (bat.available) {
            const batWarn = bat.state === 'warning';
            const batCol = bat.soh == null ? dimmedColor : (batWarn ? statusOrange : statusGreen);
            const b0 = (bat.batteries || [])[0] || {};
            const batRow = new St.BoxLayout({
                vertical: false, y_align: Clutter.ActorAlign.CENTER, reactive: true, can_focus: true, track_hover: true,
                style_class: 'maint-interactive-row', style: 'margin-left: 18px; margin-top: 2px;',
            });
            batRow.add_child(new St.Icon({ icon_name: batWarn ? 'battery-caution-symbolic' : 'battery-good-symbolic', icon_size: 12,
                style: `margin-right: 5px; color: ${batCol};` }));
            batRow.add_child(new St.Label({ text: 'Akku: ', style: `color: ${dimmedColor}; font-size: 11px;` }));
            batRow.add_child(new St.Label({
                text: bat.soh == null ? '{unbekannt}' : `{${Math.round(bat.soh)} % Kapazität}`,
                style: `font-size: 11px; font-weight: bold; color: ${batCol}; font-feature-settings: "tnum";`,
            }));
            if (b0.cycles != null)
                batRow.add_child(new St.Label({ text: `  ${b0.cycles} Ladezyklen`, style: `color: ${dimmedColor}; font-size: 11px; font-feature-settings: "tnum";` }));
            batRow.connect('enter-event', () => { this._showHoverSidecar('battery', batRow, isDark); return Clutter.EVENT_PROPAGATE; });
            batRow.connect('leave-event', () => { this._hideHoverSidecar(); return Clutter.EVENT_PROPAGATE; });
            card1Box.add_child(batRow);
        }

        // Zeile 5: Ubuntu-Release (laufende Version, neues Release laut do-release-upgrade -c)
        const rel = data.release || {};
        if (rel.state === 'available' || rel.running_name) {
            const relRow = new St.BoxLayout({
                vertical: false, y_align: Clutter.ActorAlign.CENTER, reactive: true, can_focus: true, track_hover: true,
                style_class: 'maint-interactive-row', style: 'margin-left: 18px; margin-top: 2px;',
            });
            let icon = 'distributor-logo-symbolic', color = dimmedColor, text = `{${rel.running_name}}`, extra = '  Release-Prüfung nicht möglich';
            if (rel.state === 'available') {
                icon = 'software-update-available-symbolic'; color = statusBlue; text = `{${rel.release} verfügbar}`; extra = '';
            } else if (rel.state === 'none') {
                color = statusGreen; text = `{${rel.running_name} aktuell}`; extra = '';
            }
            relRow.add_child(new St.Icon({ icon_name: icon, icon_size: 12, style: `margin-right: 5px; color: ${color};` }));
            relRow.add_child(new St.Label({ text: 'Ubuntu: ', style: `color: ${dimmedColor}; font-size: 11px;` }));
            relRow.add_child(new St.Label({ text, style: `font-size: 11px; font-weight: bold; color: ${color};` }));
            if (extra)
                relRow.add_child(new St.Label({ text: extra, style: `color: ${dimmedColor}; font-size: 11px;` }));
            relRow.connect('enter-event', () => { this._showHoverSidecar('release', relRow, isDark); return Clutter.EVENT_PROPAGATE; });
            relRow.connect('leave-event', () => { this._hideHoverSidecar(); return Clutter.EVENT_PROPAGATE; });
            card1Box.add_child(relRow);
        }

        card1Item.add_child(card1Box);
        menu.addMenuItem(card1Item);

        // ======================================================================
        // RAHMEN 2: Sicherheit (Großes Schild-Icon, Topic: Sicherheit)
        // ======================================================================
        const card2Item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'maint-card-item',
        });
        const card2Box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'maint-card-box',
            style: cardStyle,
        });

        // Topic Header
        const secHeaderRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 6px;' });
        const secShieldIcon = new St.Icon({
            icon_name: 'security-high-symbolic',
            icon_size: 18,
            style: `margin-right: 8px; color: ${textColor};`,
        });
        const secHeaderLabel = new St.Label({
            text: 'Sicherheit',
            style: styleTitle,
        });
        const secHeaderStatus = new St.Label({
            text: state === 'CRITICAL' ? '  {Alarm}' : '  {Sicher}',
            style: `font-size: 11px; font-weight: bold; color: ${state === 'CRITICAL' ? statusRed : statusGreen}; margin-left: 6px;`,
        });
        secHeaderRow.add_child(secShieldIcon);
        secHeaderRow.add_child(secHeaderLabel);
        secHeaderRow.add_child(secHeaderStatus);
        card2Box.add_child(secHeaderRow);

        // Zeile 1: UFW Firewall
        const ufwRow = this._createInteractiveRow(
            'security-high-symbolic',
            'Firewall (UFW)',
            ufw.active ? '{Aktiv}' : '{INAKTIV!}',
            ufw.active ? statusGreen : statusRed,
            textColor,
            'ufw',
            isDark
        );
        card2Box.add_child(ufwRow);

        // Zeile 2: Offene Ports (Flyover zeigt vollständige Tabelle!)
        const unkCount = ports.unknown_count || 0;
        const totExt = ports.total_external || 0;
        const portsRow = this._createInteractiveRow(
            'network-wired-symbolic',
            'Offene Ports',
            unkCount > 0 ? `{${unkCount} UNBEKANNT!}` : `{${totExt} autorisiert}`,
            unkCount > 0 ? statusRed : statusGreen,
            textColor,
            'ports',
            isDark,
            unkCount === 0 ? '(alle verifiziert)' : ''
        );
        card2Box.add_child(portsRow);

        // Zeile 3: Rootkit-Hunter
        const rkWarns = rk.warnings_count || 0;
        const rkRow = this._createInteractiveRow(
            'system-search-symbolic',
            'Rootkit-Hunter',
            rkWarns === 0 ? '{0 Funde}' : `{${rkWarns} Warnung(en)!}`,
            rkWarns === 0 ? statusGreen : statusRed,
            textColor,
            'rkhunter',
            isDark
        );
        card2Box.add_child(rkRow);

        // Zeile 4: Lynis Audit
        const lynisRow = this._createInteractiveRow(
            'view-list-symbolic',
            'Lynis Audit',
            lynis.timer_active ? '{Aktiv}' : '{Timer inaktiv}',
            lynis.timer_active ? statusGreen : dimmedColor,
            textColor,
            'lynis',
            isDark
        );
        card2Box.add_child(lynisRow);

        // Zeile 5: System-Logs (Auffälligkeiten im Journal)
        if (logs.available) {
            const logFlags = logs.flagged || 0;
            const logRow = this._createInteractiveRow(
                'dialog-information-symbolic',
                'System-Logs',
                logFlags > 0 ? `{${logFlags} Auffällig}` : '{Unauffällig}',
                logFlags > 0 ? statusOrange : statusGreen,
                textColor,
                'logs',
                isDark
            );
            card2Box.add_child(logRow);
        }

        // Zeile 6: Kernel (Typ, Fremd-Kernel, NVIDIA-Modul)
        if (sec.kernel) {
            const kFlags = sec.kernel.flagged || 0;
            const kernelRow = this._createInteractiveRow(
                'applications-system-symbolic',
                'Kernel',
                kFlags > 0 ? `{${kFlags} Hinweis}` : '{OK}',
                kFlags > 0 ? statusOrange : statusGreen,
                textColor,
                'kernel',
                isDark
            );
            card2Box.add_child(kernelRow);
        }

        card2Item.add_child(card2Box);
        menu.addMenuItem(card2Item);

        // ======================================================================
        // RAHMEN 3: Updates (APT, Snap, Flatpak, Firmware)
        // ======================================================================
        const card3Item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'maint-card-item',
        });
        const card3Box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'maint-card-box',
            style: cardStyle,
        });

        // Topic Header
        const upHeaderRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 6px;',
            reactive: true, can_focus: true, track_hover: true, style_class: 'maint-interactive-row' });
        // Klick auf die Überschrift prüft alle angezeigten Update-Bereiche
        const allCats = ['apt', 'snap', 'flatpak', ...(appimages.available ? ['appimages'] : []), ...(gext.available ? ['gext'] : []), 'firmware',
            ...(wa.available ? ['workarounds'] : [])];
        this._connectRowClick(upHeaderRow, () => this._checkUpdateCategories(allCats));
        const upIcon = new St.Icon({
            icon_name: 'software-update-available-symbolic',
            icon_size: 18,
            style: `margin-right: 8px; color: ${textColor};`,
        });
        const upHeaderLabel = new St.Label({
            text: 'System-Updates',
            style: styleTitle,
        });
        const upHeaderStatus = new St.Label({
            text: totalUpdates > 0 ? `  {${totalUpdates} Ausstehend}` : '  {Alles aktuell}',
            style: `font-size: 11px; font-weight: bold; color: ${totalUpdates > 0 ? statusOrange : statusGreen}; margin-left: 6px;`,
        });
        upHeaderRow.add_child(upIcon);
        upHeaderRow.add_child(upHeaderLabel);
        upHeaderRow.add_child(upHeaderStatus);
        card3Box.add_child(upHeaderRow);

        // Zeile 1: APT Pakete
        const aptSec = apt.security || 0;
        const aptTotal = apt.total || 0;
        const aptNorm = Math.max(0, aptTotal - aptSec);
        let aptText = '{Alles aktuell}';
        let aptCol = statusGreen;
        if (aptTotal > 0) {
            aptCol = aptSec > 0 ? statusRed : statusOrange;
            aptText = aptSec > 0 ? (aptNorm > 0 ? `{${aptSec} Sicherheit, ${aptNorm} Regulär}` : `{${aptSec} Sicherheit}`) : `{${aptTotal} Updates}`;
        }
        const aptRow = this._createInteractiveRow(this._rowIcon('apt', 'package-x-generic-symbolic'), 'APT Pakete', aptText, aptCol, textColor, 'apt', isDark, '', () => this._checkUpdateCategories(['apt']));
        card3Box.add_child(aptRow);

        // Zeile 2: Snap Pakete
        const snapCount = snap.count || 0;
        const snapRow = this._createInteractiveRow(
            this._rowIcon('snap', 'system-software-install-symbolic'),
            'Snap Pakete',
            snapCount > 0 ? `{${snapCount} Ausstehend}` : '{Alles aktuell}',
            snapCount > 0 ? statusOrange : statusGreen,
            textColor,
            'snap',
            isDark,
            '',
            () => this._checkUpdateCategories(['snap'])
        );
        card3Box.add_child(snapRow);

        // Blockierte Snaps (z.B. cups, spotify) falls aktiv
        if (data.blocked_snaps && data.blocked_snaps.length > 0) {
            for (const pkg of data.blocked_snaps) {
                const blockRow = new St.BoxLayout({
                    vertical: false,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'margin-left: 20px; margin-top: 2px; margin-bottom: 3px;',
                });
                const warnIco = new St.Icon({
                    icon_name: 'dialog-warning-symbolic',
                    icon_size: 12,
                    style: `margin-right: 5px; color: ${statusOrange};`,
                });
                const blockLbl = new St.Label({
                    text: `Läuft aktiv: ${pkg} `,
                    style: `color: ${dimmedColor}; font-size: 11px;`,
                    x_expand: true,
                });
                const killBtn = new St.Button({
                    label: 'Beenden',
                    style_class: 'maint-action-btn',
                });
                killBtn.connect('clicked', () => {
                    this._killSnap(pkg);
                });
                blockRow.add_child(warnIco);
                blockRow.add_child(blockLbl);
                blockRow.add_child(killBtn);
                card3Box.add_child(blockRow);
            }
        }

        // Zeile 3: Flatpak Apps
        const flatpakCount = flatpak.count || 0;
        const flatpakRow = this._createInteractiveRow(
            this._rowIcon('flatpak', 'application-x-executable-symbolic'),
            'Flatpak Apps',
            flatpakCount > 0 ? `{${flatpakCount} Ausstehend}` : '{Alles aktuell}',
            flatpakCount > 0 ? statusOrange : statusGreen,
            textColor,
            'flatpak',
            isDark,
            '',
            () => this._checkUpdateCategories(['flatpak'])
        );
        card3Box.add_child(flatpakRow);

        // Zeile 3b: AppImages (nur sichtbar, wenn AM installiert ist)
        if (appimages.available) {
            const aiCount = appimages.count || 0;
            const aiRow = this._createInteractiveRow(
                this._rowIcon('appimages', 'package-x-generic-symbolic'),
                'AppImages (AM)',
                aiCount > 0 ? `{${aiCount} Ausstehend}` : ((appimages.unknown || 0) > 0 ? `{${appimages.unknown} nicht prüfbar}` : '{Alles aktuell}'),
                aiCount > 0 ? statusOrange : ((appimages.unknown || 0) > 0 ? dimmedColor : statusGreen),
                textColor,
                'appimages',
                isDark,
                '',
                () => this._checkUpdateCategories(['appimages'])
            );
            card3Box.add_child(aiRow);
        }

        // Zeile 3c: GNOME Shell Extensions (nur sichtbar, wenn gext vorhanden ist)
        if (gext.available) {
            const gxCount = gext.count || 0;
            const gxBroken = !!gext.broken;
            const gxRow = this._createInteractiveRow(
                this._rowIcon('gext', 'application-x-addon-symbolic'),
                'GNOME Extensions (gext)',
                gxBroken ? '{Defekt}' : (gxCount > 0 ? `{${gxCount} Ausstehend}` : '{Alles aktuell}'),
                (gxBroken || gxCount > 0) ? statusOrange : statusGreen,
                textColor,
                'gext',
                isDark,
                '',
                () => this._checkUpdateCategories(['gext'])
            );
            card3Box.add_child(gxRow);
        }

        // Zeile 4: Firmware Updates (fwupd)
        const fwCount = fw.count || 0;
        const fwRow = this._createInteractiveRow(
            this._rowIcon('firmware', 'computer-symbolic'),
            'Firmware (fwupd)',
            fwCount > 0 ? `{${fwCount} Ausstehend}` : '{Alles aktuell}',
            fwCount > 0 ? statusOrange : statusGreen,
            textColor,
            'firmware',
            isDark,
            '',
            () => this._checkUpdateCategories(['firmware'])
        );
        card3Box.add_child(fwRow);

        // Zeile 4b: Workarounds (nur sichtbar, wenn ~/.config/ubuntu-maintenance-indicator/workarounds.json existiert)
        if (wa.available) {
            const statusBlue = isDark ? '#78aeed' : '#1c71d8';
            const waN = (wa.entries || []).length;
            let waText = `{${waN} ${waN === 1 ? 'wartet' : 'warten'}}`;
            let waCol = dimmedColor;
            if (wa.error && waN === 0) { waText = '{Datei fehlerhaft}'; waCol = statusOrange; }
            else if (wa.alerts > 0) { waText = `{${wa.alerts} Problem aktiv}`; waCol = statusRed; }
            else if (wa.warnings > 0) { waText = `{${wa.warnings} Warnung}`; waCol = statusOrange; }
            else if (wa.hints > 0) { waText = `{${wa.hints} Lösung prüfen}`; waCol = statusBlue; }
            card3Box.add_child(this._createInteractiveRow(
                this._rowIcon('workarounds', 'applications-engineering-symbolic'),
                'Workarounds',
                waText,
                waCol,
                textColor,
                'workarounds',
                isDark,
                '',
                () => this._checkUpdateCategories(['workarounds'])
            ));
        }

        // Zeile 5: Statistik der installierten APT-Updates (Details im Sidecar)
        const stats = up.stats || {};
        if (stats.available) {
            card3Box.add_child(this._createInteractiveRow('x-office-calendar-symbolic', 'Installiert (7 Tage)',
                `{${stats.week_total}, davon ${stats.week_security} Sicherheit}`, dimmedColor, textColor, 'stats', isDark));
        }

        card3Item.add_child(card3Box);
        menu.addMenuItem(card3Item);

        // ======================================================================
        // Aktionen als native GNOME PopupMenu-Items (exakt nach snmpbar-Vorbild)
        // ======================================================================
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Aktionen nur hier, nicht im Sidecar: es liegt außerhalb des modalen Menü-Grabs und ist nicht klickbar.
        const diagMenu = new PopupMenu.PopupSubMenuMenuItem('Diagnose für KI kopieren', true);
        diagMenu.icon.icon_name = 'edit-copy-symbolic';
        diagMenu.menu.addAction('RKHunter-Diagnose', () => this._copyRkhunterToClipboard());
        if (logs.available) {
            diagMenu.menu.addAction('System-Log-Diagnose', () => this._copyBackendToClipboard('--copy-logs', 'Log-Diagnose in Zwischenablage kopiert'));
        }
        menu.addMenuItem(diagMenu);

        if (logs.available) {
            const ignItem = new PopupMenu.PopupImageMenuItem(
                'Bekannte Log-Meldungen (Ignoreliste)',
                'view-list-symbolic'
            );
            ignItem.connect('activate', () => this._launchTerminal(`python3 '${this._backendScript}' --ignore-list`));
            menu.addMenuItem(ignItem);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const updateItem = new PopupMenu.PopupImageMenuItem(
            'System aktualisieren …',
            'software-update-available-symbolic'
        );
        updateItem.connect('activate', () => this._openUpdateWindow());
        menu.addMenuItem(updateItem);

        const refreshItem = new PopupMenu.PopupImageMenuItem(
            'Alles neu prüfen',
            'view-refresh-symbolic'
        );
        refreshItem.connect('activate', () => {
            this._triggerCheck();
            if (this._settings && this._settings.get_boolean('update-check-enabled'))
                this._checkExtensionUpdate();
        });
        menu.addMenuItem(refreshItem);

        const prefsItem = new PopupMenu.PopupImageMenuItem(
            'Einstellungen...',
            'preferences-system-symbolic'
        );
        prefsItem.connect('activate', () => this.openPreferences());
        menu.addMenuItem(prefsItem);
    }

    // Klick (linke Maustaste, Enter/Leertaste) auf eine Zeile im Menü, ohne das Menü zu schließen
    _connectRowClick(actor, onClick) {
        actor.connect('button-release-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
            onClick();
            return Clutter.EVENT_STOP;
        });
        actor.connect('key-press-event', (_a, event) => {
            const k = event.get_key_symbol();
            if (k !== Clutter.KEY_Return && k !== Clutter.KEY_KP_Enter && k !== Clutter.KEY_space) return Clutter.EVENT_PROPAGATE;
            onClick();
            return Clutter.EVENT_STOP;
        });
    }

    _createInteractiveRow(iconName, labelText, statusText, statusColor, textColor, flyoverType = null, isDark = true, suffixText = '', onClick = null) {
        const row = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            can_focus: true,
            track_hover: true,
            style_class: 'maint-interactive-row',
        });

        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 14,
            style: `margin-right: 6px; color: ${textColor};`,
        });
        const nameLabel = new St.Label({
            text: `${labelText} `,
            style: `font-weight: 600; color: ${textColor}; font-size: 12px;`,
        });
        const statusLabel = new St.Label({
            text: statusText,
            style: `font-weight: bold; color: ${statusColor}; font-size: 11px; font-feature-settings: "tnum";`,
        });

        row.add_child(icon);
        row.add_child(nameLabel);
        row.add_child(statusLabel);

        if (suffixText) {
            const suffixLabel = new St.Label({
                text: ` ${suffixText}`,
                style: `color: ${textColor}; font-size: 11px; opacity: 0.7; margin-left: 4px;`,
            });
            row.add_child(suffixLabel);
        }

        if (onClick) this._connectRowClick(row, onClick);

        // Flyover-Sidecar Anbindung
        if (flyoverType) {
            row.connect('enter-event', () => {
                this._showHoverSidecar(flyoverType, row, isDark);
                return Clutter.EVENT_PROPAGATE;
            });
            row.connect('leave-event', () => {
                this._hideHoverSidecar();
                return Clutter.EVENT_PROPAGATE;
            });
        }

        return row;
    }

    _killSnap(pkg) {
        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/python3', this._backendScript, '--kill-snap', pkg],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, () => {
                Main.notify('Snap beendet', `Prozess ${pkg} wurde beendet. Starte snap refresh ...`);
                GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                    this._triggerCheck();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            console.error(`[ubuntu-maintenance] Kill snap error: ${e.message}`);
        }
    }

    _copyRkhunterToClipboard() {
        this._copyBackendToClipboard('--copy-rkhunter', 'RKHunter-Diagnose in Zwischenablage kopiert');
    }

    _copyBackendToClipboard(flag, message) {
        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/python3', this._backendScript, flag],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, (source, res) => {
                try {
                    const [, stdout] = source.communicate_utf8_finish(res);
                    if (stdout) {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, stdout);
                        Main.osdWindowManager.show(-1, Gio.Icon.new_for_string('edit-copy-symbolic'), message);
                    }
                } catch (e) {
                    console.error(`[ubuntu-maintenance] Copy error: ${e.message}`);
                }
            });
        } catch (e) {
            console.error(`[ubuntu-maintenance] Copy launch error: ${e.message}`);
        }
    }

    // Liest den Terminal-Befehl abgesichert: get_string() auf einen Schluessel, der im geladenen
    // Schema fehlt, bricht die ganze Shell ab (GLib-Fatal). Darum vorher has_key() pruefen.
    _terminalCommand() {
        const fallback = 'gnome-terminal --';
        try {
            const schema = this._settings?.settings_schema;
            if (!schema || !schema.has_key('terminal-command'))
                return fallback;
            return this._settings.get_string('terminal-command') || fallback;
        } catch (e) {
            return fallback;
        }
    }

    /** Aktualisieren-Fenster: eigene App (GTK4/libadwaita), getrennt von der Shell gestartet. */
    _openUpdateWindow() {
        const script = GLib.build_filenamev([this.path, 'update-window.js']);
        try {
            if (!GLib.file_test(script, GLib.FileTest.EXISTS))
                throw new Error('update-window.js fehlt (bitte die Extension neu installieren)');
            // Nach einem Lauf setzt das Fenster die Markierungsdatei, siehe _watchUpdateMarker().
            Gio.Subprocess.new(['/usr/bin/gjs', '-m', script], Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.error(`[ubuntu-maintenance] Aktualisieren-Fenster nicht startbar: ${e.message}`);
            Main.notify('Aktualisieren', `Das Fenster konnte nicht gestartet werden: ${e.message}`);
        }
    }

    // Markierungsdatei 'es wurde aktualisiert' beobachten (Aktualisieren-Fenster, Wartungsskript). Eine Datei statt des
    // Prozessendes: wirkt schon bei offenem Fenster und übersteht eine Bildschirmsperre (dann ist die Extension aus).
    _watchUpdateMarker() {
        const path = markerPath();
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            this._markerMonitor = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._markerMonitor.connect('changed', (_m, _f, _o, ev) => {
                if (ev !== Gio.FileMonitorEvent.DELETED) this._scheduleRecheck(2);
            });
        } catch (e) {
            console.error(`[ubuntu-maintenance] Markierungsdatei nicht beobachtbar: ${e.message}`);
        }
    }

    // Alle Update-Bereiche neu prüfen; läuft gerade eine andere Prüfung, im 5-Sekunden-Takt erneut versuchen.
    _scheduleRecheck(delaySec, retries = 24) {
        if (this._recheckTimeoutId) GLib.source_remove(this._recheckTimeoutId);
        this._recheckTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delaySec, () => {
            this._recheckTimeoutId = null;
            if (this._isChecking || this._checkingCats.size > 0) {
                if (retries > 0) this._scheduleRecheck(5, retries - 1);
                return GLib.SOURCE_REMOVE;
            }
            const u = this._lastData?.updates ?? {};
            // ohne erzwungene AppImage-Abfrage: das Fenster hat den Zwischenspeicher gerade erneuert
            this._checkUpdateCategories(['apt', 'snap', 'flatpak', 'firmware',
                ...(u.appimages?.available ? ['appimages'] : []), ...(u.gext?.available ? ['gext'] : []),
                ...(u.workarounds?.available ? ['workarounds'] : [])], false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _launchTerminal(command) {
        const terminalCmd = this._terminalCommand();
        const fullCmd = `${terminalCmd} bash -c "${command}; echo; read -r -p 'Fertig - Enter zum Schliessen ' _"`;
        try {
            GLib.spawn_command_line_async(fullCmd);
        } catch (e) {
            console.error(`[ubuntu-maintenance] Launch command failed: ${e.message}`);
        }
    }
}

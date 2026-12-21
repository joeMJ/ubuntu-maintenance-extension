#!/usr/bin/env python3
"""
Workaround-Wächter: prüft regelmäßig, ob für eingebaute Behelfe (Workarounds) die eigentliche Lösung da ist
und ob das Problem gerade auftritt.

Die Einträge stehen pro Rechner in ~/.config/ubuntu-maintenance-indicator/workarounds.json (nicht im Repo).
Die Datei beschreibt nur, WAS geprüft wird; es werden keine Befehle aus ihr ausgeführt.

Prüfarten (Feld "type"):
  file              Behelf vorhanden?            path, executable (bool)
  journal           Meldung im aktuellen Boot     pattern, kernel (bool), level ("info"|"warn"|"alert")
  suspend           Standby scheitert?            device_pattern (Treiber/Gerät in den Fehlversuchen),
                                                  reset_pattern (Zeile nach dem Neuladen des Treibers)
  kernel_changelog  neue Kernel-Einträge?         pattern, flavour (Standard "generic"), baseline_kernel ("7.0.0-44")
  apt_index         Paket in einem Archiv?        base (http/https), branch_prefix, package
  github_release    neues Release?                repo ("nutzer/projekt"), baseline_tag
  process           Programm läuft mit Option?    name (Programmname), arg (Option, genau einmal erwartet)
  package_version   Paket geändert?               package, baseline_version (sonst Stand beim ersten Lauf)

Zustände je Prüfung: ok (wartet/unauffällig), hint (Lösung vielleicht da), warn, alert (Problem aktiv), error (nicht prüfbar).
Netzabfragen (apt_index, github_release) höchstens alle 24 h, erzwingbar mit UM_WORKAROUNDS_FORCE=1.
"""

import gzip
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta

CONFIG_FILE = os.path.expanduser("~/.config/ubuntu-maintenance-indicator/workarounds.json")
STATE_FILE = os.path.expanduser("~/.local/state/ubuntu-maintenance-indicator/workarounds_state.json")
NET_INTERVAL = timedelta(hours=24)
NET_RETRY = timedelta(hours=1)
NET_TIMEOUT = 10
DOC_DIR = "/usr/share/doc"

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,40}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
PKG_RE = re.compile(r"^[a-z0-9][a-z0-9+.-]*$")
BRANCH_RE = re.compile(r"^[a-z0-9][a-z0-9.-]*$")
KVER_RE = re.compile(r"(\d+)\.(\d+)\.(\d+)-(\d+)")
STATE_ORDER = {"alert": 4, "warn": 3, "hint": 2, "error": 1, "ok": 0}
TYPES = ("file", "journal", "suspend", "kernel_changelog", "apt_index", "github_release", "process", "package_version")
USER_AGENT = "ubuntu-maintenance-extension"


# ---------------------------------------------------------------------------
# Hilfen
# ---------------------------------------------------------------------------
def _now():
    return datetime.now()


def _load_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _save_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _kver(text):
    m = KVER_RE.search(text or "")
    return tuple(int(x) for x in m.groups()) if m else None


def _kver_str(t):
    return f"{t[0]}.{t[1]}.{t[2]}-{t[3]}" if t else "?"


def _regex(pattern):
    if not isinstance(pattern, str) or not pattern or len(pattern) > 300:
        raise ValueError("Muster fehlt oder ist zu lang")
    return re.compile(pattern, re.I)


def _res(state, text, detail=None):
    return {"state": state, "text": text, "detail": detail or []}


def _journal(kernel=True, timeout=25):
    args = ["journalctl", "-b", "--no-pager", "-q", "-o", "short-iso"]
    if kernel:
        args.append("-k")
    r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    return r.stdout.splitlines()


def _line_time(line):
    # short-iso: 2026-12-21T17:49:44+0100 host kernel: ...
    m = re.match(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)", line)
    if not m:
        return None
    try:
        return datetime.fromisoformat(m.group(1))
    except ValueError:
        return None


def _fmt_time(dt):
    if not dt:
        return "?"
    return dt.strftime("%H:%M") if dt.date() == _now().date() else dt.strftime("%d.%m. %H:%M")


def _http_get(url, max_bytes=8 * 1024 * 1024):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=NET_TIMEOUT) as r:
        return r.read(max_bytes + 1)[:max_bytes]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# ---------------------------------------------------------------------------
# Prüfarten
# ---------------------------------------------------------------------------
def check_file(c, ctx):
    path = c.get("path")
    if not isinstance(path, str) or not path.startswith("/"):
        return _res("error", "Pfad fehlt oder ist nicht absolut")
    if not os.path.exists(path):
        return _res("warn", f"fehlt: {path}")
    if c.get("executable") and not os.access(path, os.X_OK):
        return _res("warn", f"nicht ausführbar: {path}")
    return _res("ok", f"vorhanden: {path}")


def check_journal(c, ctx):
    rx = _regex(c.get("pattern"))
    level = c.get("level", "info")
    if level not in ("info", "warn", "alert"):
        level = "info"
    lines = ctx.journal(bool(c.get("kernel", True)))
    hits = [l for l in lines if rx.search(l)]
    if not hits:
        return _res("ok", "im aktuellen Boot nicht aufgetreten")
    last = _line_time(hits[-1])
    state = "ok" if level == "info" else level
    return _res(state, f"{len(hits)}× im aktuellen Boot, zuletzt {_fmt_time(last)}",
                [hits[-1].split(": ", 1)[-1][:160]])


def check_suspend(c, ctx):
    dev = _regex(c.get("device_pattern")) if c.get("device_pattern") else None
    reset = _regex(c.get("reset_pattern")) if c.get("reset_pattern") else None
    attempts = []  # je Standby-Versuch: [Zeit, gescheitert, Gerät beteiligt, Zeit des Neuladens danach]
    for l in ctx.journal(True):
        if "PM: suspend entry" in l:
            attempts.append([_line_time(l), False, False, None])
        elif attempts:
            if "Some devices failed to suspend" in l:
                attempts[-1][1] = True
            elif reset and attempts[-1][1] and reset.search(l):
                attempts[-1][3] = _line_time(l)
            elif dev and dev.search(l):
                attempts[-1][2] = True
    if not attempts:
        return _res("ok", "kein Standby im aktuellen Boot")
    failed = [a for a in attempts if a[1] and (a[2] or not dev)]
    last = attempts[-1]
    if last[1] and (last[2] or not dev) and last[3]:
        return _res("ok", f"letzter Versuch {_fmt_time(last[0])} gescheitert, Treiber danach neu geladen "
                          f"({_fmt_time(last[3])}); {len(failed)} Fehlversuche im aktuellen Boot")
    if last[1] and (last[2] or not dev):
        return _res("alert", f"Standby blockiert: letzter Versuch {_fmt_time(last[0])} gescheitert, "
                             f"{len(failed)} Fehlversuche im aktuellen Boot")
    if failed:
        return _res("ok", f"letzter Standby gelungen ({_fmt_time(last[0])}), vorher im Boot "
                          f"{len(failed)} Fehlversuche (zuletzt {_fmt_time(failed[-1][0])})")
    other = sum(1 for a in attempts if a[1])
    if other:
        return _res("ok", f"{len(attempts)} Standby im aktuellen Boot, {other} davon gescheitert, "
                          f"aber ohne Beteiligung von '{c.get('device_pattern')}'")
    return _res("ok", f"{len(attempts)} Standby im aktuellen Boot, alle gelungen")


def _newest_kernel_changelog(flavour):
    best = None
    try:
        names = os.listdir(DOC_DIR)
    except OSError:
        return None, None
    for n in names:
        if not (n.startswith("linux-modules-") and n.endswith("-" + flavour)):
            continue
        v = _kver(n)
        f = os.path.join(DOC_DIR, n, "changelog.Debian.gz")
        if v and os.path.isfile(f) and (best is None or v > best[0]):
            best = (v, f)
    return best if best else (None, None)


def check_kernel_changelog(c, ctx):
    rx = _regex(c.get("pattern"))
    flavour = c.get("flavour", "generic")
    if not BRANCH_RE.match(flavour or ""):
        return _res("error", "ungültiger Kernel-Typ")
    newest, path = _newest_kernel_changelog(flavour)
    if not newest:
        return _res("error", f"kein Changelog eines {flavour}-Kernels gefunden")
    base = _kver(c.get("baseline_kernel", ""))
    if not base:
        # ohne feste Angabe: Kernel beim ersten Lauf merken
        key = ctx.key + ":baseline_kernel"
        stored = ctx.state.setdefault("baselines", {}).get(key)
        base = tuple(stored) if stored else newest
        ctx.state["baselines"][key] = list(base)
    new_lines, cur = [], None
    with gzip.open(path, "rt", encoding="utf-8", errors="replace") as f:
        for line in f:
            if line and not line[0].isspace():
                cur = _kver(line.split("(", 1)[-1])  # Kopfzeile: paket (7.0.0-44.44~24.04.1) noble; ...
                continue
            if cur and cur > base and rx.search(line):
                new_lines.append(line.strip().lstrip("-* ").strip())
    running = _kver(os.uname().release)
    boot = "" if running == newest else f", Neustart in {_kver_str(newest)} nötig"
    if new_lines:
        uniq = list(dict.fromkeys(new_lines))
        return _res("hint", f"{len(uniq)} neue Einträge seit {_kver_str(base)} im Kernel {_kver_str(newest)}{boot}", uniq[:8])
    return _res("ok", f"keine neuen Einträge seit {_kver_str(base)} (neuester installierter Kernel {_kver_str(newest)})")


def _apt_index(c):
    base = (c.get("base") or "").rstrip("/")
    prefix, pkg = c.get("branch_prefix", ""), c.get("package", "")
    if not re.match(r"^https?://[A-Za-z0-9.-]+(/[A-Za-z0-9._/-]*)?$", base) or not BRANCH_RE.match(prefix) or not PKG_RE.match(pkg):
        return _res("error", "Angaben ungültig (base, branch_prefix, package)")
    listing = _http_get(base + "/dists/").decode("utf-8", "replace")
    branches = sorted(set(re.findall(r'(?<![A-Za-z0-9.-])(' + re.escape(prefix) + r'(?:-[a-z0-9.-]+)?)/', listing)))
    if not branches:
        return _res("ok", f"keine Zweige {prefix}* im Archiv")
    found = []
    for b in branches:
        try:
            raw = _http_get(f"{base}/dists/{b}/public/binary-amd64/Packages.gz")
            text = gzip.decompress(raw).decode("utf-8", "replace") if raw else ""
        except (urllib.error.URLError, OSError, EOFError):
            continue
        for block in text.split("\n\n"):
            if re.search(r"^Package: " + re.escape(pkg) + r"$", block, re.M):
                ver = re.search(r"^Version: (\S+)", block, re.M)
                found.append(f"{b}: {pkg} {ver.group(1) if ver else ''}".strip())
                break
    if found:
        return _res("hint", f"{pkg} verfügbar in {len(found)} Zweig(en)", found)
    return _res("ok", f"{pkg} noch nicht vorhanden ({len(branches)} Zweige {prefix}* durchsucht)")


def _github_release(c, ctx):
    repo = c.get("repo", "")
    if not REPO_RE.match(repo):
        return _res("error", "repo ungültig (nutzer/projekt)")
    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(f"https://github.com/{repo}/releases/latest", method="HEAD", headers={"User-Agent": USER_AGENT})
    try:
        opener.open(req, timeout=NET_TIMEOUT)
        return _res("error", "keine Weiterleitung auf ein Release")
    except urllib.error.HTTPError as e:
        loc = e.headers.get("Location", "") if e.code in (301, 302, 303, 307, 308) else ""
        if not loc:
            return _res("error", f"HTTP {e.code}")
    tag = loc.rstrip("/").rsplit("/tag/", 1)[-1] if "/tag/" in loc else ""
    if not tag:
        return _res("ok", "noch kein Release")
    return {"tag": tag}


def _net(c, ctx, fn):
    """Netzabfrage mit Zwischenspeicher (24 h, nach Fehler 1 h)."""
    key = ctx.key
    cache = ctx.state.setdefault("net", {})
    old = cache.get(key)
    if old and not ctx.force:
        try:
            age = _now() - datetime.fromisoformat(old["checked_at"])
            limit = NET_RETRY if old["result"].get("state") == "error" else NET_INTERVAL
            if age < limit and old.get("spec") == c:
                return old["result"], old["checked_at"]
        except (KeyError, ValueError, TypeError):
            pass
    try:
        result = fn()
    except (urllib.error.URLError, OSError, ValueError) as e:
        result = _res("error", f"nicht erreichbar: {getattr(e, 'reason', e)}")
    stamp = _now().isoformat(timespec="seconds")
    cache[key] = {"checked_at": stamp, "result": result, "spec": c}
    return result, stamp


def check_apt_index(c, ctx):
    return _net(c, ctx, lambda: _apt_index(c))


def check_github_release(c, ctx):
    result, stamp = _net(c, ctx, lambda: _github_release(c, ctx))
    if "tag" not in result:
        return result, stamp
    tag = result["tag"]
    base = c.get("baseline_tag")
    if not base:
        bkey = ctx.key + ":baseline_tag"
        base = ctx.state.setdefault("baselines", {}).setdefault(bkey, tag)
    if tag != base:
        return _res("hint", f"neues Release {tag} (bekannt war {base})", [f"https://github.com/{c['repo']}/releases/tag/{tag}"]), stamp
    return _res("ok", f"neuestes Release {tag} (unverändert)"), stamp


def check_process(c, ctx):
    name, arg = c.get("name", ""), c.get("arg", "")
    if not re.match(r"^[A-Za-z0-9._+-]{1,40}$", name or "") or not isinstance(arg, str) or len(arg) > 120:
        return _res("error", "name oder arg ungültig")
    found = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                argv = [a.decode("utf-8", "replace") for a in f.read().split(b"\0") if a]
        except OSError:
            continue
        if argv and os.path.basename(argv[0]) == name:
            found.append(argv)
    if not found:
        return _res("warn", f"{name} läuft nicht")
    if not arg:
        return _res("ok", f"{name} läuft")
    counts = [a[1:].count(arg) for a in found]
    if all(n == 0 for n in counts):
        return _res("warn", f"{name} läuft ohne {arg}", [" ".join(found[0])[:160]])
    if any(n > 1 for n in counts):
        return _res("warn", f"{arg} steht mehrfach im Aufruf", [" ".join(found[0])[:160]])
    return _res("ok", f"{name} läuft mit {arg}")


def check_package_version(c, ctx):
    pkg = c.get("package", "")
    if not PKG_RE.match(pkg or ""):
        return _res("error", "package ungültig")
    r = subprocess.run(["dpkg-query", "-W", "-f=${db:Status-Abbrev}|${Version}", pkg], capture_output=True, text=True, timeout=10)
    status, _, ver = r.stdout.partition("|")
    if r.returncode != 0 or not status.startswith("ii"):
        return _res("warn", f"{pkg} ist nicht installiert")
    base = c.get("baseline_version")
    if not base:
        base = ctx.state.setdefault("baselines", {}).setdefault(ctx.key + ":baseline_version", ver)
    if ver != base:
        return _res("hint", f"{pkg} jetzt {ver} (bekannt war {base}), Behelf erneut prüfen")
    return _res("ok", f"{pkg} {ver} (unverändert)")


CHECKS = {"process": check_process, "package_version": check_package_version, "file": check_file, "journal": check_journal, "suspend": check_suspend,
          "kernel_changelog": check_kernel_changelog, "apt_index": check_apt_index, "github_release": check_github_release}


class _Ctx:
    def __init__(self, state, force):
        self.state, self.force, self.key = state, force, ""
        self._journal = {}

    def journal(self, kernel):
        if kernel not in self._journal:
            self._journal[kernel] = _journal(kernel)
        return self._journal[kernel]


# ---------------------------------------------------------------------------
# Gesamtprüfung
# ---------------------------------------------------------------------------
def check_workarounds(force=None, config_file=None, state_file=None):
    config_file = config_file or CONFIG_FILE
    state_file = state_file or STATE_FILE
    if force is None:
        force = os.environ.get("UM_WORKAROUNDS_FORCE") == "1"
    out = {"available": False, "count": 0, "alerts": 0, "warnings": 0, "hints": 0, "entries": [], "config": config_file}
    if not os.path.isfile(config_file):
        return out
    cfg = _load_json(config_file, None)
    if not isinstance(cfg, dict) or not isinstance(cfg.get("workarounds"), list):
        out.update(available=True, error="workarounds.json ist kein gültiges JSON mit der Liste 'workarounds'")
        return out
    out["available"] = True
    state = _load_json(state_file, {})
    if not isinstance(state, dict):
        state = {}
    ctx = _Ctx(state, force)
    now = _now().isoformat(timespec="seconds")
    for w in cfg["workarounds"][:20]:
        if not isinstance(w, dict) or not ID_RE.match(str(w.get("id", ""))):
            continue
        entry = {k: str(w.get(k, ""))[:400] for k in ("id", "title", "workaround", "waiting_for", "when_fixed", "since")}
        entry["checks"] = []
        for i, c in enumerate((w.get("checks") or [])[:10]):
            if not isinstance(c, dict):
                continue
            label = str(c.get("label") or c.get("type", "?"))[:80]
            ctx.key = f"{entry['id']}:{i}"
            fn = CHECKS.get(c.get("type"))
            checked_at = now
            try:
                if not fn:
                    r = _res("error", f"unbekannte Prüfart '{c.get('type')}'")
                else:
                    r = fn(c, ctx)
                    if isinstance(r, tuple):
                        r, checked_at = r
            except (re.error, ValueError) as e:
                r = _res("error", f"Angabe ungültig: {e}")
            except (OSError, subprocess.SubprocessError, EOFError) as e:
                r = _res("error", f"nicht prüfbar: {e}")
            entry["checks"].append({"label": label, "type": c.get("type"), "checked_at": checked_at, **r})
        entry["state"] = max((x["state"] for x in entry["checks"]), key=lambda s: STATE_ORDER[s], default="ok")
        out["entries"].append(entry)
    out["alerts"] = sum(e["state"] == "alert" for e in out["entries"])
    out["warnings"] = sum(e["state"] == "warn" for e in out["entries"])
    out["hints"] = sum(e["state"] == "hint" for e in out["entries"])
    try:
        _save_json(state_file, state)
    except OSError as e:
        out["error"] = f"Zustand nicht gespeichert: {e}"
    return out


def format_workarounds(res):
    if not res.get("available"):
        return f"Keine Workarounds eingetragen ({res.get('config')})."
    if res.get("error") and not res["entries"]:
        return f"[!] {res['error']}"
    mark = {"alert": "[!!]", "warn": "[!]", "hint": "[?]", "error": "[x]", "ok": "[ ]"}
    out = []
    for e in res["entries"]:
        out.append(f"{mark[e['state']]} {e['title'] or e['id']}")
        if e.get("waiting_for"):
            out.append(f"     wartet auf: {e['waiting_for']}")
        for c in e["checks"]:
            out.append(f"     {mark[c['state']]} {c['label']}: {c['text']}")
            for d in c["detail"]:
                out.append(f"          {d}")
    return "\n".join(out)


if __name__ == "__main__":
    res = check_workarounds(force=("--force" in sys.argv))
    print(format_workarounds(res) if "--text" in sys.argv else json.dumps(res, ensure_ascii=False, indent=2))

#!/usr/bin/env python3
# ----------------------------------------------------------- files-server
# MCP-Server (stdio, JSON-RPC 2.0, nur Standardbibliothek) für KI-Chat.
# Luna bekommt damit echte Datei-Werkzeuge (als Tool-Calls aufrufbar):
#   • datei_erstellen     — Textdatei mit Inhalt im Ablage-Ordner anlegen
#   • datei_lesen         — Inhalt einer Datei zurückgeben
#   • datei_verschieben   — umbenennen oder in Unterordner verschieben
#   • datei_loeschen      — Datei löschen (nur Dateien, keine Ordner)
#   • dateien_auflisten   — alle Dateien im Ablage-Ordner zeigen
# Ablage-Ordner: config.json → "files_workspace" (leer = data/notizen).
# Sicherheit: Alle Pfade werden auf den Ablage-Ordner begrenzt
# (kein ../, keine absoluten Pfade nach draußen).
# Start (z.B.):  python3 mcp/files-server.py
# -----------------------------------------------------------
import json
import os
import re
import shutil
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG = os.path.join(BASE, "config.json")
DEFAULT_WS = os.path.join(BASE, "data", "notizen")


def workspace():
    """Ablage-Ordner aus config.json lesen (leer = data/notizen)."""
    raw = ""
    try:
        with open(CONFIG, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        raw = str(cfg.get("files_workspace") or "").strip()
    except Exception:
        pass
    if not raw:
        return os.path.abspath(DEFAULT_WS)
    path = raw if os.path.isabs(raw) else os.path.join(BASE, raw)
    return os.path.abspath(path)


def safe_path(name, force_txt=True):
    """Dateiname → sicherer Pfad INNERHALB des Ablage-Ordners, oder None."""
    if re.search(r"(?:^|[/\\])\.\.(?:[/\\]|$)", str(name or "")):
        return None                                      # ../-Trick direkt ablehnen
    ws = workspace()
    name = str(name or "").strip().strip("\"'")
    name = re.sub(r"^(?:\.\./|\./)+", "", name)          # ../heros/= weg
    name = re.sub(r"[\\:*?\"<>|]", "_", name)
    name = name.replace("\\", "/")
    parts = [re.sub(r"[/\\]", "", pc).strip() for pc in name.split("/")]
    parts = [pc for pc in parts if pc and pc not in (".", "..")]
    if not parts:
        return None
    if force_txt and "." not in os.path.basename(parts[-1]):
        parts[-1] += ".txt"
    final = os.path.join(ws, *parts)
    abs_final = os.path.abspath(final)
    if abs_final != ws and not abs_final.startswith(ws + os.sep):
        return None                                      # Pfad-Trick abfangen
    return abs_final


def tool_datei_erstellen(args):
    name = args.get("name") or args.get("datei") or ""
    inhalt = args.get("inhalt") if args.get("inhalt") is not None \
        else args.get("text", "")
    if not str(name).strip():
        return "FEHLER: 'name' fehlt (Dateiname)."
    path = safe_path(name, force_txt=True)
    if not path:
        return "FEHLER: Ungültiger Dateiname (Pfad-Trick abgefangen)."
    content = str(inhalt)
    if len(content) > 200_000:
        content = content[:200_000] + "\n… (gekürzt)"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    rel = os.path.relpath(path, workspace())
    return "GESPEICHERT: %s (%d Bytes)." % (rel.replace(os.sep, "/"),
                                            len(content.encode("utf-8")))


def tool_datei_lesen(args):
    name = args.get("name") or args.get("datei") or ""
    path = safe_path(name, force_txt=False)
    if not path:
        return "FEHLER: Ungültiger Dateiname."
    if not os.path.isfile(path):
        return "FEHLER: Datei '%s' nicht gefunden." % str(name).strip()
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except Exception as e:
        return "FEHLER: Lesen fehlgeschlagen (%s)." % e
    if len(text) > 60_000:
        text = text[:60_000] + "\n… (gekürzt)"
    return "INHALT VON %s:\n%s" % (os.path.relpath(path, workspace()), text)


def tool_datei_verschieben(args):
    src = args.get("von") or args.get("from") or ""
    dst = args.get("nach") or args.get("to") or ""
    s = safe_path(src, force_txt=False)
    d = safe_path(dst, force_txt=False)
    if not s or not d:
        return "FEHLER: Ungültiger Dateiname (Pfad-Trick abgefangen)."
    if not os.path.isfile(s):
        return "FEHLER: Quelldatei '%s' nicht gefunden." % str(src).strip()
    if os.path.abspath(s) == os.path.abspath(d):
        return "FEHLER: Quelle und Ziel sind identisch."
    if os.path.exists(d):
        return "FEHLER: Ziel existiert bereits: %s (nichts überschrieben)." % \
            os.path.relpath(d, workspace())
    os.makedirs(os.path.dirname(d), exist_ok=True)
    shutil.move(s, d)
    return "VERSCHOBEN: %s -> %s" % (
        os.path.relpath(s, workspace()).replace(os.sep, "/"),
        os.path.relpath(d, workspace()).replace(os.sep, "/"))


def tool_datei_loeschen(args):
    name = args.get("name") or args.get("datei") or ""
    path = safe_path(name, force_txt=False)
    if not path:
        return "FEHLER: Ungültiger Dateiname."
    if not os.path.isfile(path):
        return "FEHLER: Datei '%s' nicht gefunden." % str(name).strip()
    os.remove(path)
    return "GELÖSCHT: %s" % os.path.relpath(path, workspace())


def tool_dateien_auflisten(_args):
    ws = workspace()
    out = []
    for root, _dirs, files in os.walk(ws):
        for f in files:
            fp = os.path.join(root, f)
            try:
                st = os.stat(fp)
                out.append("- %s (%d Bytes)" % (
                    os.path.relpath(fp, ws).replace(os.sep, "/"), st.st_size))
            except OSError:
                continue
    if not out:
        return "(keine Dateien im Ablage-Ordner)"
    return "\n".join(sorted(out)[:50])


TOOLS = [
    {
        "name": "datei_erstellen",
        "description": "Erstellt/überschreibt eine Textdatei im Ablage-Ordner "
                       "mit dem gegebenen Inhalt.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Dateiname, z.B. "
                          "notizen/ekt.txt oder einkauf.txt"},
                "inhalt": {"type": "string", "description": "Vollständiger "
                           "Textinhalt der Datei"},
            },
            "required": ["name", "inhalt"],
        },
    },
    {
        "name": "datei_lesen",
        "description": "Liest den Inhalt einer Datei aus dem Ablage-Ordner.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Dateiname"},
            },
            "required": ["name"],
        },
    },
    {
        "name": "datei_verschieben",
        "description": "Verschiebt oder benennt eine Datei um (innerhalb des "
                       "Ablage-Ordners).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "von": {"type": "string", "description": "Bisheriger Name"},
                "nach": {"type": "string", "description": "Neuer Name/Ort"},
            },
            "required": ["von", "nach"],
        },
    },
    {
        "name": "datei_loeschen",
        "description": "Löscht eine Datei aus dem Ablage-Ordner.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Dateiname"},
            },
            "required": ["name"],
        },
    },
    {
        "name": "dateien_auflisten",
        "description": "Listet alle Dateien im Ablage-Ordner auf.",
        "inputSchema": {"type": "object", "properties": {}, "required": []},
    },
]

_CALL = {"datei_erstellen": tool_datei_erstellen,
         "datei_lesen": tool_datei_lesen,
         "datei_verschieben": tool_datei_verschieben,
         "datei_loeschen": tool_datei_loeschen,
         "dateien_auflisten": tool_dateien_auflisten}


def _send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _handle(req):
    method = req.get("method")
    rid = req.get("id")
    if method == "initialize":
        return {"jsonrpc": "2.0", "id": rid, "result": {
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "luna-dateien", "version": "1.0"}}}
    if method == "notifications/initialized":
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": rid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        params = req.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        fn = _CALL.get(name)
        if not fn:
            return {"jsonrpc": "2.0", "id": rid, "result": {
                "content": [{"type": "text",
                             "text": "Unbekanntes Werkzeug: %s" % name}],
                "isError": True}}
        try:
            out = fn(args)
        except Exception as e:
            out = "FEHLER: %s" % e
        return {"jsonrpc": "2.0", "id": rid, "result": {
            "content": [{"type": "text", "text": str(out)}],
            "isError": str(out).startswith("FEHLER")}}
    if rid is not None:
        return {"jsonrpc": "2.0", "id": rid, "error":
                {"code": -32601, "message": "Methode unbekannt: %s" % method}}
    return None


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        if not isinstance(req, dict):
            continue
        resp = _handle(req)
        if resp is not None:
            _send(resp)


if __name__ == "__main__":
    main()

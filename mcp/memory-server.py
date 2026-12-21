#!/usr/bin/env python3
# ----------------------------------------------------------- memory-server
# Demo-MCP-Server (stdio, JSON-RPC 2.0, nur Standardbibliothek) für KI-Chat.
# Luna bekommt damit ein DAUERHAFTES Gedächtnis auf dem Stick:
#   • uhrzeit            — aktuelles Datum + Uhrzeit
#   • notiz_speichern    — Merksatz dauerhaft ablegen
#   • notizen_lesen      — gespeicherte Merksätze durchsuchen
#   • notiz_loeschen     — Merksatz wieder vergessen
# Ablage: KI-Chat/data/mcp-memory.json
# Start (z.B.):  python3 mcp/memory-server.py
# -----------------------------------------------------------
import json
import os
import re
import sys
import threading
import time

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEM_FILE = os.path.join(BASE, "data", "mcp-memory.json")
_LOCK = threading.Lock()

TOOLS = [
    {
        "name": "uhrzeit",
        "description": "Gibt das aktuelle Datum und die Uhrzeit zurück "
                       "(deutsch formatiert).",
        "inputSchema": {"type": "object", "properties": {}, "required": []},
    },
    {
        "name": "notiz_speichern",
        "description": "Speichert einen Merksatz dauerhaft im Gedächtnis "
                       "(bleibt über Neustarts erhalten).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string",
                         "description": "Der zu merkende Inhalt"},
                "schluessel": {"type": "string",
                               "description": "Kurzer Titel/Stichwort (optional)"},
                "kategorie": {"type": "string",
                              "description": "z.B. geheimesWissen, favoriten "
                                             "(optional)"},
            },
            "required": ["text"],
        },
    },
    {
        "name": "notizen_lesen",
        "description": "Liest gespeicherte Merksätze; optional mit Suchwort "
                       "filtern. Gibt die neuesten 30 zurück.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "suchbegriff": {"type": "string",
                                "description": "nur Treffer mit diesem Wort "
                                               "(optional)"},
            },
            "required": [],
        },
    },
    {
        "name": "notiz_loeschen",
        "description": "Löscht einen gespeicherten Merksatz per Schlüssel.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "schluessel": {"type": "string",
                               "description": "Genauer Schlüssel der Notiz"},
            },
            "required": ["schluessel"],
        },
    },
]


def _load():
    if not os.path.isfile(MEM_FILE):
        return []
    try:
        with open(MEM_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, list) else []
    except Exception:
        return []


def _save(items):
    os.makedirs(os.path.dirname(MEM_FILE), exist_ok=True)
    tmp = MEM_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=1)
    os.replace(tmp, MEM_FILE)


def tool_uhrzeit(_args):
    now = time.localtime()
    tage = ["Montag", "Dienstag", "Mittwoch", "Donnerstag",
            "Freitag", "Samstag", "Sonntag"]
    return ("%s, der %02d.%02d.%d, %02d:%02d Uhr"
            % (tage[now.tm_wday], now.tm_mday, now.tm_mon, now.tm_year,
               now.tm_hour, now.tm_min))


def tool_notiz_speichern(args):
    text = str(args.get("text") or "").strip()
    if not text:
        return "FEHLER: 'text' fehlt."
    schluessel = str(args.get("schluessel") or "").strip()[:60] \
        or text[:40].strip()
    kategorie = str(args.get("kategorie") or "").strip()[:40] or "allgemein"
    with _LOCK:
        items = _load()
        items[:] = [i for i in items if i.get("schluessel") != schluessel]
        items.append({"schluessel": schluessel, "text": text,
                      "kategorie": kategorie,
                      "ts": time.strftime("%Y-%m-%d %H:%M")})
        _save(items)
    return "Gespeichert als '%s' (Kategorie: %s). Gedächtnis enthält jetzt %d Einträge." % (
        schluessel, kategorie, len(items))


def tool_notizen_lesen(args):
    begriff = str(args.get("suchbegriff") or "").strip().lower()
    with _LOCK:
        items = _load()
    if begriff:
        items = [i for i in items
                 if begriff in json.dumps(i, ensure_ascii=False).lower()]
    if not items:
        return "(keine Einträge%s)" % (" für '%s'" % begriff if begriff else "")
    out = []
    for i in sorted(items, key=lambda x: x.get("ts", ""), reverse=True)[:30]:
        out.append("- [%s] %s: %s (%s)" % (
            i.get("ts", "?"), i.get("schluessel", "?"),
            i.get("text", ""), i.get("kategorie", "")))
    return "\n".join(out)


def tool_notiz_loeschen(args):
    schluessel = str(args.get("schluessel") or "").strip()
    if not schluessel:
        return "FEHLER: 'schluessel' fehlt."
    with _LOCK:
        items = _load()
        rest = [i for i in items if i.get("schluessel") != schluessel]
        if len(rest) == len(items):
            return "Nichts gelöscht: kein Eintrag '%s'." % schluessel
        _save(rest)
    return "Gelöscht: '%s'." % schluessel


_CALL = {"uhrzeit": tool_uhrzeit,
         "notiz_speichern": tool_notiz_speichern,
         "notizen_lesen": tool_notizen_lesen,
         "notiz_loeschen": tool_notiz_loeschen}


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
            "serverInfo": {"name": "luna-gedaechtnis", "version": "1.0"}}}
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
                "content": [{"type": "text", "text": "Unbekanntes Werkzeug: %s" % name}],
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

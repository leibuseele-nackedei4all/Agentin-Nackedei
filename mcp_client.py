#!/usr/bin/env python3
# ---------------------------------------------------------------- mcp_client
# MCP = Model Context Protocol: Nacke*Dei kann sich mit MCP-Servern verbinden
# und deren Werkzeuge benutzen.  Zwei Transporte:
#   • stdio  — Unterprozess (python3-Script, `npx @modelcontextprotocol/...`)
#   • http   — Streamable-HTTP-Endpunkt (z.B. ein eigener MCP-HTTP-Server)
# Protokoll: JSON-RPC 2.0 (initialize → notifications/initialized →
# tools/list → tools/call).  Null-Abhängigkeiten: nur Standardbibliothek.
# ----------------------------------------------------------------
import atexit
import json
import os
import re
import subprocess
import threading
import urllib.error
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROTO_VERSION = "2024-11-05"
CLIENT_INFO = {"name": "Nacke*Dei", "version": "1.0"}


class McpError(Exception):
    """Fehler eines MCP-Servers oder Transports."""


def _clean(text, limit=170):
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    return text[:limit] + ("…" if len(text) > limit else "")


def _schema_args(schema):
    """JSON-Schema → kompakte Parameterliste 'name (typ, nötig)'."""
    props = (schema or {}).get("properties") or {}
    req = set((schema or {}).get("required") or [])
    out = []
    for k, v in list(props.items())[:6]:
        typ = (v or {}).get("type", "beliebig")
        out.append("%s (%s%s)" % (k, typ, ", nötig" if k in req else ""))
    return ", ".join(out) if out else "keine Parameter"


# ---------------------------------------------------------------- Transporte
class McpClient:
    """Ein verbundener MCP-Server (stdio oder http)."""

    def __init__(self, entry, log_dir):
        self.name = str(entry.get("name") or "unbenannt")
        self.entry = entry
        self.enabled = entry.get("enabled", True) is not False
        self.timeout = int(entry.get("timeout", 120) or 120)
        self.start_timeout = int(entry.get("start_timeout", 40) or 40)
        self.transport = "http" if entry.get("url") else "stdio"
        self.status = "nicht verbunden"
        self.error = None
        self.tools = []
        self._lock = threading.RLock()
        self._next_id = 0
        self._resp_q = {}
        self._proc = None
        self._session = None              # Mcp-Session-Id (http)
        self._log_path = os.path.join(
            log_dir, "mcp-%s.log" % re.sub(r"\W+", "_", self.name))

    # ---------------- öffentliche API
    def connect(self):
        """Verbinden + initialize + Werkzeugliste holen. Rückgabe: Tools."""
        with self._lock:
            try:
                if self.transport == "stdio":
                    # Bereits verbundene Prozesse nicht noch einmal starten –
                    # sonst bleibt der alte Prozess als Waise liegen.
                    if not self.alive():
                        self._stdio_spawn()
                else:
                    self._http_initialize()
                raw = self._rpc("tools/list", {}, timeout=self.start_timeout)
                self.tools = self._norm_tools(raw.get("tools") or [])
                self.status = "verbunden"
                self.error = None
                return self.tools
            except Exception as e:
                self.status = "Fehler"
                self.error = _clean(e, 200)
                self.stop_quiet()
                raise

    def stop_quiet(self):
        try:
            self.stop()
        except Exception:
            pass

    def stop(self):
        p, self._proc = self._proc, None
        self.status = "nicht verbunden"
        self.tools = []
        if p:
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass

    def alive(self):
        if self.transport == "http":
            return self.status == "verbunden"
        return bool(self._proc) and self._proc.poll() is None

    def list_tools(self, refresh=False):
        if not self.alive() or refresh:
            self.connect()
        return self.tools

    def call(self, tool, args, timeout=None):
        with self._lock:
            if not self.alive():
                self.connect()
            raw = self._rpc("tools/call",
                            {"name": tool, "arguments": args or {}},
                            timeout=timeout or self.timeout)
            texts, is_err = [], bool(raw.get("isError"))
            for c in raw.get("content") or []:
                if c.get("type") == "text":
                    texts.append(c.get("text", ""))
            return ("\n".join(t for t in texts if t).strip()
                    or "(leeres Ergebnis)"), is_err

    # ---------------- Werkzeugliste für den System-Prompt
    def tools_lines(self):
        lines = []
        for t in self.tools[:24]:
            line = "• %s.%s(%s) — %s" % (self.name, t["name"],
                                         _schema_args(t.get("inputSchema")),
                                         _clean(t.get("description"), 150))
            lines.append(line)
        return lines

    # ---------------- gemeinsames JSON-RPC
    def _rpc(self, method, params, timeout=30, notify=False):
        payload = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        if notify:
            if self.transport == "stdio":
                self._stdio_write(payload)
            else:
                self._http_post(payload, expect_answer=False)
            return {}
        self._next_id += 1
        payload["id"] = self._next_id
        if self.transport == "stdio":
            return self._stdio_roundtrip(payload, timeout)
        return self._http_roundtrip(payload, timeout)

    def _norm_tools(self, tools):
        out = []
        for t in tools[:40]:
            if isinstance(t, dict) and t.get("name"):
                out.append({"name": t["name"],
                            "description": t.get("description") or "",
                            "inputSchema": t.get("inputSchema") or {}})
        return out

    # ---------------- stdio
    def _stdio_spawn(self):
        old, self._proc = self._proc, None
        if old and old.poll() is None:
            try:
                old.terminate()
                old.wait(timeout=2)
            except Exception:
                try:
                    old.kill()
                except Exception:
                    pass
        cmd = self.entry.get("command") or []
        if not cmd:
            raise McpError("kein 'command' konfiguriert")
        if isinstance(cmd, str):
            cmd = [cmd]
        cwd = self.entry.get("cwd") or "."
        cwd = cwd if os.path.isabs(cwd) else os.path.join(BASE_DIR, cwd)
        env = dict(os.environ)
        env.update({str(k): str(v) for k, v in
                    (self.entry.get("env") or {}).items()})
        try:
            logf = open(self._log_path, "ab")
        except OSError:
            logf = subprocess.DEVNULL
        self._proc = subprocess.Popen(
            [str(c) for c in cmd], cwd=cwd,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=logf,
            bufsize=0, env=env)
        self.status = "gestartet …"
        self._resp_q = {}
        threading.Thread(target=self._stdio_reader, daemon=True).start()

    def _stdio_write(self, obj):
        if not self._proc or self._proc.poll() is not None:
            raise McpError("MCP-Prozess '%s' läuft nicht" % self.name)
        try:
            self._proc.stdin.write(
                (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
            self._proc.stdin.flush()
        except (BrokenPipeError, OSError) as e:
            raise McpError("MCP-Prozess '%s' antwortet nicht: %s"
                           % (self.name, e))

    def _stdio_roundtrip(self, payload, timeout):
        q = self._resp_q[payload["id"]] = [None, threading.Event()]
        try:
            self._stdio_write(payload)
            if not q[1].wait(timeout):
                raise McpError("Zeitüberschreitung (%ss) bei '%s'"
                               % (timeout, payload.get("method")))
        finally:
            self._resp_q.pop(payload["id"], None)
        resp = q[0]
        if resp is None:
            raise McpError("keine Antwort von '%s'" % self.name)
        if "error" in resp:
            raise McpError("Server-Fehler: %s" % json.dumps(
                resp["error"], ensure_ascii=False)[:300])
        return resp.get("result") or {}

    def _stdio_reader(self):
        proc = self._proc
        f = proc.stdout
        for raw in iter(f.readline, b""):
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line.decode("utf-8", "replace"))
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            rid = obj.get("id")
            method = obj.get("method")
            if rid is None:                       # Benachrichtigung vom Server
                continue
            if method:                            # Server fragt uns etwas
                if method == "ping":
                    self._stdio_write({"jsonrpc": "2.0", "id": rid, "result": {}})
                else:
                    self._stdio_write({"jsonrpc": "2.0", "id": rid, "error":
                                       {"code": -32601, "message":
                                        "Methode wird vom Client nicht unterstützt"}})
                continue
            slot = self._resp_q.get(rid)
            if slot:
                slot[0] = obj
                slot[1].set()
        # stdout zu = Prozess tot
        if self._proc is proc:
            self.status = "nicht verbunden"

    # ---------------- http (Streamable HTTP, MCP-2025-Spez)
    def _http_post(self, payload, expect_answer=True, timeout=30):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json",
                   "Accept": "application/json, text/event-stream",
                   "User-Agent": CLIENT_INFO["name"]}
        if self._session:
            headers["Mcp-Session-Id"] = self._session
            headers["MCP-Protocol-Version"] = PROTO_VERSION
        req = urllib.request.Request(self.entry["url"], data=body,
                                     headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                sid = resp.headers.get("Mcp-Session-Id")
                if sid:
                    self._session = sid
                raw = resp.read(4_000_000).decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read(300).decode("utf-8", "replace")
            except Exception:
                pass
            raise McpError("HTTP %s %s %s" % (e.code, e.reason, _clean(detail, 120)))
        if not expect_answer:
            return None
        # Antwort kann JSON oder SSE (data:-Zeilen) sein
        text = raw.strip()
        if text.startswith("{"):
            try:
                return json.loads(text)
            except Exception:
                pass
        last = None
        for line in text.splitlines():
            line = line.strip()
            if line.startswith("data:"):
                try:
                    last = json.loads(line[5:].strip())
                except Exception:
                    continue
        if last is None:
            raise McpError("Antwort ohne JSON von %s" % self.entry["url"])
        return last

    def _http_roundtrip(self, payload, timeout):
        resp = self._http_post(payload, timeout=timeout)
        if not isinstance(resp, dict):
            raise McpError("ungültige HTTP-Antwort")
        if "error" in resp:
            raise McpError("Server-Fehler: %s" % json.dumps(
                resp["error"], ensure_ascii=False)[:300])
        return resp.get("result") or {}

    def _http_initialize(self):
        res = self._rpc("initialize", {
            "protocolVersion": PROTO_VERSION,
            "capabilities": {}, "clientInfo": CLIENT_INFO})
        self._rpc("notifications/initialized", None, notify=True)
        return res


# ---------------------------------------------------------------- Verwaltung
class McpManager:
    """Alle konfigurierten MCP-Server; Verbindung faul bei Bedarf."""

    def __init__(self, log_dir=None):
        self.log_dir = log_dir or os.path.join(BASE_DIR, "data")
        self._clients = {}
        self._entries = []
        self._tried = set()
        self._lock = threading.Lock()
        self._conn_lock = threading.Lock()   # faule/Neu-Verbindung serialisieren

    def _not_tried(self, name):
        self._tried.discard(name)

    def configure(self, entries):
        """Server-Liste aus config.json übernehmen (dict-Liste)."""
        clean = []
        for e in entries or []:
            if isinstance(e, dict) and e.get("name") and \
                    (e.get("command") or e.get("url")):
                clean.append({"name": str(e["name"]),
                              "command": e.get("command"),
                              "url": e.get("url"),
                              "enabled": e.get("enabled", True) is not False,
                              "timeout": e.get("timeout", 120),
                              "start_timeout": e.get("start_timeout", 40),
                              "cwd": e.get("cwd", "."),
                              "env": e.get("env") or {}})
        with self._lock:
            self._entries = clean
            known = {e["name"] for e in clean}
            for n in list(self._clients):
                if n not in known:
                    self._clients.pop(n).stop_quiet()

    def get(self, name):
        """Client per Name; verbindet faul, startet tote Prozesse neu."""
        with self._lock:
            cl = self._clients.get(name)
        if cl is None:
            entry = next((e for e in self._entries
                          if e["name"] == name), None)
            if not entry or not entry["enabled"]:
                return None
            cl = McpClient(entry, self.log_dir)
            with self._lock:
                self._clients[name] = cl
        if not cl.alive():
            try:
                cl.connect()
            except Exception:
                pass
        return cl

    def ensure_started(self, name=None):
        """Best-effort-Start aller aktivierten Server (ein Versuch pro Name)."""
        with self._conn_lock:            # nie doppelt parallel verbinden
            for e in self._entries:
                if not e["enabled"]:
                    continue
                if name and e["name"] != name:
                    continue
                if e["name"] in self._tried:
                    continue
                self._tried.add(e["name"])
                try:
                    self.connect(e["name"], force=False)
                except Exception:
                    pass

    def reconnect_all(self):
        """Nach Konfig-Änderung (UI „Speichern & verbinden“): alle aktiven
        Verbindungen neu aufbauen — _tried-Cache vorher leeren, sonst würde
        ensure_started jeden Server überspringen und nichts neu verbinden."""
        with self._lock:
            self._tried.clear()
            for cl in list(self._clients.values()):
                cl.stop_quiet()
            self._clients.clear()
        self.ensure_started()

    def has_untried(self):
        """True, solange noch aktivierte Server ohne Verbindungsversuch warten."""
        return any(e["enabled"] and e["name"] not in self._tried
                   for e in self._entries)

    def connect(self, name, force=True):
        """Explizit verbinden (UI-Knopf) → Tools oder Fehler."""
        entry = next((e for e in self._entries if e["name"] == name), None)
        if not entry:
            return [], "unbekannter Server: %s" % name
        if not entry["enabled"]:
            return [], "Server '%s' ist deaktiviert" % name
        with self._lock:
            cl = self._clients.get(name) or McpClient(entry, self.log_dir)
            self._clients[name] = cl
        if force:
            self._not_tried(name)
            cl.stop_quiet()
        try:
            tools = cl.connect()
            self._not_tried(name)
            return tools, None
        except Exception as e:
            return [], _clean(e, 200)

    def snapshot(self):
        out = []
        for e in self._entries:
            cl = self._clients.get(e["name"])
            st = {"name": e["name"],
                  "transport": "http" if e.get("url") else "stdio",
                  "enabled": e["enabled"],
                  "status": (cl.status if cl else "nicht verbunden"),
                  "error": (cl.error if cl else None),
                  "tools": []}
            if cl and cl.alive():
                st["tools"] = [{"name": t["name"],
                                "description": _clean(t.get("description"), 110),
                                "args": _schema_args(t.get("inputSchema"))}
                               for t in cl.tools]
            out.append(st)
        return out

    def tools_prompt(self):
        """System-Prompt-Block mit allen verbundenen MCP-Werkzeugen."""
        blocks = []
        for e in self._entries:
            if not e["enabled"]:
                continue
            cl = self._clients.get(e["name"])
            if not cl or not cl.alive() or not cl.tools:
                continue
            lines = cl.tools_lines()
            if lines:
                blocks.append("Server '%s':\n%s" % (e["name"], "\n".join(lines)))
        if not blocks:
            return ""
        return (
            "MCP-WERKZEUGE (echte Programme — nutze sie statt zu raten):\n"
            "Aufruf-Format EXAKT in eigener Zeile:\n"
            "[[MCP: servername.toolname {\"parameter\": \"wert\"}]]\n"
            "JSON-Argumente passend zur Parameterliste. Nach einem "
            "[[MCP:...]]-Aufruf hörst du auf zu schreiben und wartest auf das "
            "MCP-ERGEBNIS; dann gibst du die endgültige Antwort.\n"
            + "\n".join(blocks))

    def shutdown_all(self):
        with self._lock:
            for cl in list(self._clients.values()):
                cl.stop_quiet()
            self._clients.clear()


    def find_tool(self, dotted):
        """'server.tool' oder 'tool' → (client, tooldef) oder (None, None)."""
        dotted = (dotted or "").strip().strip(".")
        if not dotted:
            return None, None
        if "." in dotted:
            sname, tname = dotted.split(".", 1)
            cl = self._clients.get(sname) or self.get(sname)
            if cl and cl.alive():
                for td in cl.tools:
                    if td["name"] == tname:
                        return cl, td
            return None, None
        hits = []
        for cl in list(self._clients.values()):
            if cl.alive():
                for td in cl.tools:
                    if td["name"] == dotted:
                        hits.append((cl, td))
        return hits[0] if hits else (None, None)

    def connected_names(self):
        return sorted(n for n, cl in self._clients.items() if cl.alive())


def _wrap_single_arg(td, raw):
    """JSON fehlgeschlagen: Text als erster String-Parameter einpacken
    (Toleranz für kleine Modelle)."""
    props = (td.get("inputSchema") or {}).get("properties") or {}
    req = [k for k in ((td.get("inputSchema") or {}).get("required") or [])
           if k in props]
    for k in (req or list(props)):
        if (props.get(k) or {}).get("type") == "string":
            return {k: raw}
    return {}


def parse_and_call(spec):
    """'server.tool {"json": "args"}' ausführen → Ergebnis-Text.
    Tolerant: ohne JSON wird freier Text als erster String-Parameter
    übergeben (helps kleine Modelle)."""
    spec = (spec or "").strip()
    m = re.match(r"([A-Za-z0-9_][\w.-]*)\s*(.*)", spec, re.S)
    if not m:
        return "(MCP-Fehler: Aufruf unverständlich: %r)" % spec[:80]
    dotted, rest = m.group(1), (m.group(2) or "").strip()
    cl, td = MCP.find_tool(dotted)
    if cl is None:
        return ("(MCP-Fehler: Werkzeug '%s' nicht gefunden oder Server "
                "offline. Erreichbare Server: %s)"
                % (dotted, ", ".join(MCP.connected_names()) or "keine"))
    args = {}
    if rest:
        try:
            v = json.loads(rest)
            if isinstance(v, dict):
                args = v
            else:
                args = _wrap_single_arg(td, rest)
        except Exception:
            args = _wrap_single_arg(td, rest)
    try:
        text, is_err = cl.call(td["name"], args)
        out = "MCP-ERGEBNIS von %s:\n%s" % (dotted, text[:6000])
        if is_err:
            out = "MCP-ERGEBNIS von %s (Fehlermeldung des Werkzeugs):\n%s" % (dotted, text[:6000])
        return out
    except Exception as e:
        return "(MCP-Fehler bei %s: %s)" % (dotted, _clean(e, 250))


def call_named(dotted, args, timeout=None):
    """Direkter Aufruf (Test-Knopf in der Oberfläche) → Ergebnis-Text."""
    cl, td = MCP.find_tool(dotted)
    if cl is None:
        return "(MCP-Fehler: '%s' nicht gefunden. Erreichbar: %s)" % (
            dotted, ", ".join(MCP.connected_names()) or "keine"), True
    try:
        text, is_err = cl.call(td["name"], args or {}, timeout=timeout)
        return text, is_err
    except Exception as e:
        return "MCP-Fehler: %s" % _clean(e, 250), True


MCP = McpManager()
atexit.register(MCP.shutdown_all)

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
KI-Chat — portabler Chat-Server für den USB-Stick
=================================================
- Chat-Frontend (web/) auf http://127.0.0.1:8090
- Sprachmodell: llamafile auf http://127.0.0.1:8080 (OpenAI-kompatible API)
- Vision: Bilder werden an das Modell geschickt (llava + mmproj)
- Websuche: DuckDuckGo (kein Schlüssel nötig)
- Dateien schreiben: Agent darf in data/notizen/ speichern
- Stimme: edge-tts (MP3, kostenlose deutsche Frauenstimme) -> Fallback espeak-ng
- Unterhaltungen: data/sessions/*.json — letzte Sitzung wird automatisch geladen
"""
import asyncio
import base64
import copy
import fcntl
import glob
import hashlib
import html as html_mod
import io
import json
import os
import pty
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import comfyui_client
import mcp_client
MCP = mcp_client.MCP          # MCP-Server-Verwaltung (Werkzeuge für Nacke*Dei)

from ttsforfree_client import (
    TTSForFreeClient,
    TTSForFreeError,
    load_env_file,
    merge_voice_sources,
    pick_default_voice,
    redact_secret,
)
from ttsforfree_service import AudioCache, JobLedger, JobService


class ClientGone(Exception):
    """Der Browser hat die SSE-Verbindung geschlossen (Stopp, Reload, Tab zu)."""


def repetition_trim(text, min_phrase=20, repeats=3):
    """Schneidet eine wortwörtliche Wiederholungsschleife am Ende ab.

    Kleine lokale Modelle hängen sonst bis max_tokens in derselben Phrase.
    Nur ein exakt wiederholtes Ende (mindestens ``repeats`` Mal, mindestens
    ``min_phrase`` Zeichen und ein paar Buchstaben) gilt als Schleife.
    Eine Kopie der Phrase bleibt stehen, der Rest wird verworfen.
    """
    s = text or ""
    if len(s) < min_phrase * repeats:
        return s
    tail = s[-min(1400, len(s)):]
    max_n = min(180, len(tail) // repeats)
    for n in range(min_phrase, max_n + 1):
        phrase = tail[-n:]
        if sum(ch.isalpha() for ch in phrase) < 8:
            continue
        count = 0
        rest = tail
        while rest.endswith(phrase) and count < 12:
            count += 1
            rest = rest[:-n]
        if count >= repeats:
            return s[:len(s) - n * (count - 1)].rstrip()
    return s


# ---------------------------------------------------------------- Grundpfade
BASE      = os.path.dirname(os.path.abspath(__file__))
WEB       = os.path.join(BASE, "web")
DATA      = os.path.join(BASE, "data")
SESSIONS  = os.path.join(DATA, "sessions")
NOTES     = os.path.join(DATA, "notizen")
AUDIODIR  = os.path.join(DATA, "audio")
GENERATED = os.path.join(DATA, "generated")
PYLIBS    = os.path.join(DATA, "..", "pylibs")
CONFIG    = os.path.join(BASE, "config.json")
ENV_FILE  = os.path.join(BASE, ".env")

# Load TTSFORFREE_API_KEY (and optional TTSFORFREE_BASE_URL) from .env.
# Existing process environment variables always win.  Values are never logged.
load_env_file(ENV_FILE)

os.makedirs(SESSIONS, exist_ok=True)
os.makedirs(NOTES, exist_ok=True)
os.makedirs(AUDIODIR, exist_ok=True)
os.makedirs(GENERATED, exist_ok=True)

if os.path.isdir(os.path.abspath(PYLIBS)):
    sys.path.insert(0, os.path.abspath(PYLIBS))

# ---------------------------------------------------------------- Stimme
# Kostenlose Microsoft-Edge-Neuralstimmen (edge-tts).  Die Liste wird bewusst
# hart validiert: Ein alter/ungültiger Voice-Name wie "de-DE-ZarlaNeural"
# erzeugt sonst eine leere MP3 und blockiert jede Sprachausgabe.
EDGE_DEFAULT_VOICE = "de-DE-TanjaNeural"
EDGE_DEFAULT_RATE = "+5%"
EDGE_VOICES = (
    "de-DE-TanjaNeural",      # deutsch, weiblich, aktuell empfohlen
    "de-DE-ChristophNeural",  # deutsch, männlich
    "de-AT-IngridNeural",     # österreichisch, weiblich
    "de-AT-JonasNeural",      # österreichisch, männlich
    "de-CH-LeniNeural",       # schweizerisch, weiblich
    "de-CH-JanNeural",        # schweizerisch, männlich
)
_EDGE_VOICE_CANONICAL = {voice.lower(): voice for voice in EDGE_VOICES}
# Frühere/aus der Live-Liste entfernte Stimmen werden auf eine aktuelle,
# garantiert verfügbare Stimme abgebildet.  So bleibt eine alte config.json
# funktionsfähig, ohne einen ungültigen Namen an edge-tts zu schicken.
_EDGE_VOICE_ALIASES = {
    "de-de-katjaneural": "de-DE-TanjaNeural",
    "de-de-amalaneural": "de-DE-TanjaNeural",
    "de-de-zarlaneural": "de-DE-TanjaNeural",
    "de-de-ingridneural": "de-DE-TanjaNeural",
    "de-de-conradneural": "de-DE-ChristophNeural",
}
_EDGE_RATE_RE = re.compile(r"^\s*([+-]?\d{1,3})\s*%?\s*$")


def normalize_edge_voice(value):
    """Gibt ausschließlich eine aktuell unterstützte edge-Stimme zurück."""
    voice = str(value or "").strip()
    if not voice:
        return EDGE_DEFAULT_VOICE
    canonical = _EDGE_VOICE_CANONICAL.get(voice.lower())
    if canonical:
        return canonical
    return _EDGE_VOICE_ALIASES.get(voice.lower(), EDGE_DEFAULT_VOICE)


def normalize_edge_rate(value):
    """Validiert edge-tts-Raten wie '+5%' und begrenzt sie auf -50..+100 %."""
    match = _EDGE_RATE_RE.match(str(value or ""))
    if not match:
        return EDGE_DEFAULT_RATE
    percent = max(-50, min(100, int(match.group(1))))
    return ("+%d%%" % percent) if percent >= 0 else ("%d%%" % percent)


def _as_bool(value, default=False):
    """Robuste Boolean-Normalisierung für JSON- und Formularwerte."""
    if isinstance(value, str):
        raw = value.strip().lower()
        if raw in ("", "0", "false", "no", "off"):
            return False
        if raw in ("1", "true", "yes", "on"):
            return True
        return default
    if value is None:
        return default
    return bool(value)


# ---------------------------------------------------------------- Agenten
AGENT_MAX_COUNT = 50
AGENT_TEXT_LIMIT = 8000


def _agent_text(value, limit=AGENT_TEXT_LIMIT):
    """Sauberer, begrenzter Text aus JSON- oder Formularwerten."""
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def normalize_agent(raw, index=0):
    """Einen Agenten aus config.json robust und begrenzt normalisieren."""
    if not isinstance(raw, dict):
        raw = {}
    aid = re.sub(r"[^A-Za-z0-9._-]", "", str(raw.get("id") or ""))[:80]
    if not aid:
        aid = "agent-" + os.urandom(4).hex()
    name = _agent_text(raw.get("name"), 80) or ("Agent %d" % (index + 1))
    emoji = _agent_text(raw.get("emoji"), 8) or "🤖"
    mcp = []
    raw_mcp = raw.get("mcp")
    if isinstance(raw_mcp, list):
        for item in raw_mcp[:60]:
            server = _agent_text(item, 80)
            if server and server not in mcp:
                mcp.append(server)
    created = _agent_text(raw.get("created"), 40) or time.strftime("%Y-%m-%dT%H:%M:%S")
    updated = _agent_text(raw.get("updated"), 40) or created
    agent = {
        "id": aid,
        "name": name,
        "emoji": emoji,
        "profile": _agent_text(raw.get("profile")),
        "tasks": _agent_text(raw.get("tasks")),
        "keep_persona": _as_bool(raw.get("keep_persona"), False),
        "created": created,
        "updated": updated,
    }
    # Fehlender ``mcp``-Schlüssel bleibt fehlend: Er bedeutet „alle Server“.
    # Nur eine explizit gespeicherte Liste (auch leer) wird übernommen.
    if isinstance(raw_mcp, list):
        agent["mcp"] = mcp
    return agent


def normalize_agents(raw):
    """Agentenliste begrenzen, normalisieren und IDs eindeutig machen."""
    if not isinstance(raw, list):
        return []
    agents, seen = [], set()
    for index, item in enumerate(raw[:AGENT_MAX_COUNT]):
        agent = normalize_agent(item, index)
        if agent["id"] in seen:
            agent["id"] = "agent-" + os.urandom(4).hex()
        seen.add(agent["id"])
        agents.append(agent)
    return agents


def agent_by_id(cfg, agent_id):
    """Agenten anhand seiner ID finden (oder None)."""
    wanted = str(agent_id or "").strip()
    if not wanted:
        return None
    for agent in (cfg.get("agents") or []):
        if isinstance(agent, dict) and agent.get("id") == wanted:
            return agent
    return None


def agent_mcp_servers(cfg, agent=None):
    """MCP-Server für einen Agenten: nur die ausgewählten Namen.

    Fehlt der Schlüssel ``mcp`` komplett (alte/manuell bearbeitete config.json),
    bleiben alle Server verfügbar. Eine leere Liste bedeutet bewusst: keine
    MCP-Werkzeuge für diesen Agenten.
    """
    servers = [s for s in (cfg.get("mcp_servers") or []) if isinstance(s, dict)]
    if not agent:
        return servers
    if "mcp" not in agent:
        return servers
    selected = {str(name) for name in (agent.get("mcp") or [])}
    return [s for s in servers if str(s.get("name") or "") in selected]


def agent_tasks_prompt(agent):
    """Aufgaben und Regeln eines Agenten als System-Prompt-Block."""
    if not agent:
        return ""
    tasks = str(agent.get("tasks") or "").strip()
    if not tasks:
        return ""
    return ("\n\nAUFGABEN DIESES AGENTEN (verbindlich):\n" + tasks)


# ---------------------------------------------------------------- Konfig
DEFAULT_CONFIG = {
    "ai_port": 8080,                 # Port des llamafile-Servers
    "web_port": 8090,                # Port dieser Weboberfläche
    "model_name": "LLaVA Vision",
    "ctx_messages": 10,              # wie viele alte Nachrichten mitgehen
    "max_tokens": 1024,
    "temperature": 0.7,
    "top_k": 64,                     # Sampling-Empfehlung aus dem Gemma-4-GGUF
    "top_p": 0.95,
    "repeat_penalty": 1.1,           # gegen ewig gleiche Antwort-Muster
    "voice_enabled": True,
    "tts_provider": "edge",               # "edge" (kostenlos) oder "ttsforfree" (Cloud)
    "tts_voice": EDGE_DEFAULT_VOICE,      # kostenlose deutsche Frauenstimme
    "tts_rate": EDGE_DEFAULT_RATE,        # leicht lebendiger, weiterhin natürlich
    "ttsforfree_language": "de-DE",
    "ttsforfree_voice": "",               # exaktes, opakes Token aus der Live-API
    "ttsforfree_voice_label": "",
    "ttsforfree_voice_source": "",
    "ttsforfree_voice_selected_at": "",
    "ttsforfree_pitch": None,             # None = Pitch nicht senden
    "ttsforfree_fallback_edge": True,
    "ttsforfree_poll_timeout_sec": 600,
    "ttsforfree_default_profile": "young-german-woman",
    "search_default": False,
    "search_results": 5,
    "use_text_model": True,          # Text-Modell (Gemma) für Textchats nutzen
    "disable_thinking": True,        # Denkprozess abschalten (schnellere Antworten;
                                     # Reasoning-Modelle wie Gemma-3n "denken" sonst
                                     # minutenlang und liefern teils gar keine Antwort)
    "files_workspace": "",           # Ablage-Ordner für Datei-Werkzeuge
                                     # (leer = KI-Chat/data/notizen)
    "terminal_enabled": True,        # integriertes System-Terminal (PTY)
    "terminal_cwd": "",              # Startordner (leer = KI-Chat-Ordner)
    "cam_auto_interval": 60,         # KI-Auto: alle 60 s ein Kamerabild + Antwort
    "cam_auto_default": True,        # KI-Auto nach dem Kamerastart automatisch an
    "live_camera": True,             # Live-Modus schickt ein Kamerabild mit
    "live_autostart": False,         # Live-Modus nach dem Seitenstart automatisch
    "live_short": True,              # Live: kurze, gesprochene Gesprächsantworten
    "live_bargein": True,            # Live: KI darf durch Reinsprechen unterbrochen werden
    "live_captions": True,           # Live: Untertitel im Gesprächsfenster
    "live_pause_ms": 1100,           # Live: Sprechpause bis zum automatischen Senden
    "live_voice": "",                # Live: eigene edge-Stimme ("" = tts_voice)
    "persona": (
        "Du bist Nacke*Dei, eine freundliche, hilfsbereite und ehrliche Assistentin auf einem "
        "portablen USB-Stick-Chat. Du antwortest immer auf Deutsch, klar und ohne Umwege. "
        "Wenn der Nutzer Bilder schickt, beschreibst du sie auf Nachfrage detailliert und ehrlich."
    ),
    "agents": [],                    # eigene Agenten (Profil, Aufgaben, MCP-Auswahl)
    # Lokale Bildgenerierung über ComfyUI (nur 127.0.0.1/localhost, keine Cloud).
    "comfyui_enabled": True,
    "comfyui_url": "http://127.0.0.1:8188",
    "comfyui_checkpoint": "CyberRealisticXLPlay_V10.0_FP16.safetensors",
    "comfyui_steps": 18,
    "comfyui_cfg": 6.0,
    "comfyui_sampler": "dpmpp_2m",
    "comfyui_scheduler": "karras",
    "comfyui_width": 768,
    "comfyui_height": 768,
    "comfyui_negative": "ugly, deformed, blurry, low quality, watermark, text, logo",
    "comfyui_timeout": 300,
    "comfyui_autostart": True,
    "comfyui_dir": "/pfad/zu/ComfyUI",
    "comfyui_python": "/pfad/zu/venv/bin/python3",
    # Lokale Spracherkennung (faster-whisper im vorhandenen venv, kein Cloud-STT)
    "stt_local_enabled": True,
    "stt_local_model": "base",          # "base" (schnell) oder "small"
    "stt_local_python": "",             # leer = venv automatisch suchen
    "last_session": None
}


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG, "r", encoding="utf-8") as f:
            cfg.update(json.load(f))
    except Exception:
        pass
    # Auch eine manuell bearbeitete/alte config.json darf keine ungültige
    # Stimme oder Rate an edge-tts weiterreichen.  Die Normalisierung passiert
    # nur im Speicher; gespeichert wird sie beim nächsten Einstellungen-Save.
    provider = str(cfg.get("tts_provider") or "").strip().lower()
    cfg["tts_provider"] = provider if provider in ("edge", "ttsforfree") else "edge"
    cfg["tts_voice"] = normalize_edge_voice(cfg.get("tts_voice"))
    cfg["tts_rate"] = normalize_edge_rate(cfg.get("tts_rate"))
    cfg["voice_enabled"] = _as_bool(cfg.get("voice_enabled"), True)
    cfg["agents"] = normalize_agents(cfg.get("agents"))
    cfg["comfyui_enabled"] = _as_bool(cfg.get("comfyui_enabled"), True)
    cfg["comfyui_autostart"] = _as_bool(cfg.get("comfyui_autostart"), True)
    return cfg


def save_config(cfg):
    try:
        tmp = CONFIG + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.replace(tmp, CONFIG)
    except Exception as e:
        print("[config] konnte nicht gespeichert werden:", e)


# ---------------------------------------------------------------- TTSForFree
# The API key is read from the process environment / .env.  It must never be
# returned by an HTTP route, written to a session or printed in a log line.
_TTSF_LOCK = threading.RLock()
_TTSF_SESSION_LOCK = threading.RLock()
_TTSF_LEDGER = None
_TTSF_ATTACHED = set()


def ttsforfree_client():
    # Re-read .env so adding the file after server start works without a
    # restart.  setdefault() keeps real environment variables authoritative.
    load_env_file(ENV_FILE)
    return TTSForFreeClient()


def ttsforfree_service(client=None):
    global _TTSF_LEDGER
    with _TTSF_LOCK:
        if _TTSF_LEDGER is None:
            _TTSF_LEDGER = JobLedger(os.path.join(DATA, "ttsforfree_jobs.json"))
        ledger = _TTSF_LEDGER
    return JobService(client or ttsforfree_client(), ledger)


def ttsforfree_audio_cache():
    return AudioCache(AUDIODIR)


def safe_tts_error(error):
    """Short, user-facing message; never contains the API key."""
    if isinstance(error, TTSForFreeError):
        return redact_secret(str(error), os.environ.get("TTSFORFREE_API_KEY", ""))
    return "TTSForFree ist momentan nicht verfügbar (%s)." % type(error).__name__


def fetch_voices_for_language(client, language):
    """Fetch catalog voices; fall back from de-DE to de when necessary."""
    language = str(language or "de-DE").strip() or "de-DE"
    voices = client.voices(language, "singlevoice")
    if voices:
        return voices, language
    base = language.split("-")[0]
    if base and base != language:
        voices = client.voices(base, "singlevoice")
        if voices:
            return voices, base
    return [], language


def ensure_default_voice(cfg, client=None):
    """Return the configured voice or select/persist a live default voice.

    The exact opaque token is never hard-coded.  Favorites and custom voices
    take part in the ranking (with a small bonus); the catalog supplies the
    language metadata.  The selection is saved to config.json so every later
    chat message uses exactly the same token.
    """
    configured = str(cfg.get("ttsforfree_voice") or "").strip()
    if configured:
        return {
            "voice": configured,
            "name": cfg.get("ttsforfree_voice_label") or "Gespeicherte Stimme",
            "language": cfg.get("ttsforfree_language") or "de-DE",
            "source": cfg.get("ttsforfree_voice_source") or "config",
        }

    client = client or ttsforfree_client()
    language = str(cfg.get("ttsforfree_language") or "de-DE").strip() or "de-DE"
    profile = str(cfg.get("ttsforfree_default_profile") or "young-german-woman")

    catalog, resolved_language = fetch_voices_for_language(client, language)
    if not catalog:
        raise TTSForFreeError(
            "Für %s wurden keine Stimmen gefunden." % language,
            status=404,
            code="no_voice",
        )

    warnings = []
    custom = []
    favorites = []
    for fn, target, label in (
        (client.custom_voices, custom, "eigene Stimmen"),
        (client.favorites, favorites, "Favoriten"),
    ):
        try:
            target.extend(fn())
        except TTSForFreeError as error:
            # A key can be valid for the catalog but lack permission for
            # favorite/custom endpoints.  Do not lose the catalog default.
            warnings.append("%s konnten nicht geladen werden: %s"
                            % (label, safe_tts_error(error)))
        except Exception:
            warnings.append("%s konnten nicht geladen werden." % label)

    merged = merge_voice_sources(catalog, custom, favorites)
    pick = pick_default_voice(merged, language=language, profile=profile)
    voice = pick["voice"]

    fresh = load_config()
    fresh.update({
        "ttsforfree_voice": voice.get("voice") or "",
        "ttsforfree_voice_label": voice.get("name") or "",
        "ttsforfree_voice_source": voice.get("source") or "",
        "ttsforfree_language": language,
        "ttsforfree_voice_selected_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    })
    save_config(fresh)
    result = dict(voice)
    result["reason"] = pick.get("reason") or ""
    result["resolved_language"] = resolved_language
    result["warnings"] = warnings
    return result


def warm_default_voice():
    """Best-effort startup selection once a key is configured.

    Die kostenlose edge-Stimme ist Standard.  Ohne explizit aktivierten
    Cloud-Provider darf beim Start kein Cloud-Auftrag/API-Aufruf entstehen.
    """
    cfg = load_config()
    if str(cfg.get("tts_provider") or "edge").lower() != "ttsforfree":
        return
    if str(cfg.get("ttsforfree_voice") or "").strip():
        return
    client = ttsforfree_client()
    if not client.configured:
        return
    try:
        info = ensure_default_voice(cfg, client)
        print("[ttsforfree] Standardstimme gewählt: %s (%s)"
              % (info.get("name") or "Stimme", info.get("language") or "?"))
    except Exception as error:
        print("[ttsforfree] Standardstimme konnte nicht gewählt werden:",
              safe_tts_error(error))


def create_chat_tts_job(text, cfg, session_id, message_index):
    """Create the paid CreateBy job for one assistant answer.

    The request id is deterministic for a session/message/text tuple.  If the
    same chat completion is ever processed twice, the ledger returns the
    existing job instead of paying for a second one.
    """
    client = ttsforfree_client()
    voice = str(cfg.get("ttsforfree_voice") or "").strip()
    if not voice:
        selected = ensure_default_voice(cfg, client)
        voice = selected["voice"]

    pitch = cfg.get("ttsforfree_pitch")
    if pitch in ("", None):
        pitch = None
    else:
        try:
            pitch = max(-100.0, min(100.0, float(pitch)))
        except (TypeError, ValueError):
            pitch = None

    request_id = "chat:%s:%d:%s" % (
        session_id, int(message_index),
        hashlib.sha1(text.encode("utf-8")).hexdigest()[:12],
    )
    return ttsforfree_service(client).create_job(
        text, voice, pitch=pitch, client_request_id=request_id
    )


def attach_tts_to_sessions(job_id, **fields):
    """Persist final audio/status on chat messages that reference this job.

    This makes a page refresh show the finished audio without polling, and
    records terminal failures so a reload does not silently hide them.
    """
    try:
        jid = str(int(job_id))
    except (TypeError, ValueError):
        return
    marker = (jid, tuple(sorted((k, str(v)) for k, v in fields.items())))
    with _TTSF_LOCK:
        if marker in _TTSF_ATTACHED:
            return
        _TTSF_ATTACHED.add(marker)

    with _TTSF_SESSION_LOCK:
        try:
            names = os.listdir(SESSIONS)
        except OSError:
            return
        for name in names:
            if not name.endswith(".json"):
                continue
            path = os.path.join(SESSIONS, name)
            try:
                with open(path, "r", encoding="utf-8") as f:
                    sess = json.load(f)
            except Exception:
                continue
            changed = False
            for message in sess.get("messages") or []:
                if not isinstance(message, dict):
                    continue
                if str(message.get("tts_job") or "") != jid:
                    continue
                for key, value in fields.items():
                    if message.get(key) != value:
                        message[key] = value
                        changed = True
            if changed:
                try:
                    save_session(sess)
                except Exception:
                    pass


# ---------------------------------------------------------------- AI-Client (llamafile)
UA = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0"


def ai_url(cfg, path="", port=None):
    if port is None:
        port = cfg.get("ai_port", 8080)
    return "http://127.0.0.1:%d%s" % (int(port), path)


def ai_sse_stream(cfg, messages, port=None, max_tokens=None, on_reasoning=None):
    """Streamet Tokens vom llama-Server (OpenAI-kompatibel). Yield-Delta-Texte.
    on_reasoning: Callback für Thinking-Deltas (z.B. Status-Update)."""
    if port is None:
        port = cfg.get("ai_port", 8080)
    payload = {
        "model": "local",
        "messages": messages,
        "stream": True,
        "temperature": float(cfg.get("temperature", 0.7)),
        "max_tokens": int(max_tokens or cfg.get("max_tokens", 1024)),
        # Sampling nach GGUF-Empfehlung (Gemma 4: top_k 64 / top_p 0.95);
        # repeat_penalty bricht Wiederholungs-Schleifen auf
        "top_k": int(cfg.get("top_k", 64) or 64),
        "top_p": float(cfg.get("top_p", 0.95) or 0.95),
        "repeat_penalty": float(cfg.get("repeat_penalty", 1.1) or 1.1),
    }
    if cfg.get("disable_thinking", True):
        # Gemma-3n & Co. sind Reasoning-Modelle: ohne diesen Schalter fließt das
        # komplette Token-Budget ins "Denken" (Thinking Process) und es kommt
        # teils gar keine sichtbare Antwort — auf CPU dauert das Minuten.
        payload["chat_template_kwargs"] = {"enable_thinking": False}
    req = urllib.request.Request(
        ai_url(cfg, "/v1/chat/completions", port=port),
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": UA},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=900) as resp:
        buf = b""
        while True:
            chunk = resp.read(8192)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                line = line.strip().decode("utf-8", "replace")
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    return
                try:
                    obj = json.loads(data)
                    delta = obj["choices"][0].get("delta", {})
                    piece = delta.get("content")
                    if piece:
                        yield piece
                    elif on_reasoning and delta.get("reasoning_content"):
                        on_reasoning(delta["reasoning_content"])
                except Exception:
                    continue


def ai_call(cfg, messages, port=None, max_tokens=None, temperature=None):
    """Einzelner (nicht-gestreamter) Completion-Aufruf -> Antworttext."""
    if port is None:
        port = cfg.get("ai_port", 8080)
    payload = {
        "model": "local",
        "messages": messages,
        "stream": False,
        "temperature": float(cfg.get("temperature", 0.7)
                             if temperature is None else temperature),
        "max_tokens": int(max_tokens or cfg.get("max_tokens", 1024)),
        "top_k": int(cfg.get("top_k", 64) or 64),
        "top_p": float(cfg.get("top_p", 0.95) or 0.95),
        "repeat_penalty": float(cfg.get("repeat_penalty", 1.1) or 1.1),
    }
    if cfg.get("disable_thinking", True):
        payload["chat_template_kwargs"] = {"enable_thinking": False}
    req = urllib.request.Request(
        ai_url(cfg, "/v1/chat/completions", port=port),
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": UA},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=600) as resp:
        d = json.loads(resp.read().decode("utf-8", "replace"))
    msg = ((d.get("choices") or [{}])[0].get("message") or {})
    return (msg.get("content") or "").strip()


def _health_one(cfg, port):
    try:
        req = urllib.request.Request(ai_url(cfg, "/health", port=port),
                                     headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=3) as resp:
            body = resp.read(200).decode("utf-8", "replace").lower()
            return {"online": resp.status == 200,
                    "ready": ("load" not in body) if body else True}
    except urllib.error.HTTPError as e:
        if e.code == 503:          # Server lädt gerade das Modell
            return {"online": True, "ready": False}
        return {"online": False, "ready": False}
    except Exception:
        return {"online": False, "ready": False}


def ai_health(cfg):
    """Ergebnis: dict(online, ready) für den Status in der Oberfläche.
    Prüft den Vision-Port; wenn der aus ist, aber das Text-Modell läuft,
    gilt der Chat trotzdem als online (Text-Chats brauchen kein Vision)."""
    h = _health_one(cfg, int(cfg.get("ai_port", 8080) or 8080))
    if h["online"]:
        return h
    if cfg.get("use_text_model", True):
        t = _health_one(cfg, int(cfg.get("text_port", 8081) or 8081))
        if t["online"]:
            return t
    return h


def text_model_online(cfg):
    """Separates Textmodell nur benutzen, wenn es wirklich antwortet.

    Im Ein-Modell-Betrieb ist Port 8081 aus. Ohne diese Prüfung würde jede
    Bildanfrage erst komplett analysiert, der Lauf danach verworfen und das
    Bild ein zweites Mal durch das Modell auf Port 8080 geschickt.
    """
    if not cfg.get("use_text_model", True):
        return False
    port = int(cfg.get("text_port", 8081) or 8081)
    if port == int(cfg.get("ai_port", 8080) or 8080):
        return False
    h = _health_one(cfg, port)
    return bool(h.get("online") and h.get("ready"))

# ---------------------------------------------------------------- Websuche
DDG_LITE = "https://lite.duckduckgo.com/lite/?q="


def normalize_image(dataurl, max_edge=1280, quality=88):
    """Bild-Daten-URL in RGB-JPEG wandeln.

    LLaVA/mmproj liefert Müll bei PNG mit Alphakanal (z.B. '93'-Answers),
    deshalb: Alpha auf weißem Grund abflachen, alles nach JPEG konvertieren
    und sehr große Bilder verkleinern (schneller, kleiner).
    Ohne PIL: Original zurückgeben (dann funktioniert es ggf. nur ohne Alpha).
    """
    try:
        m = re.match(r"data:image/(?:png|jpeg|jpg|webp|gif);base64,(.+)", dataurl or "", re.S)
        if not m:
            return dataurl
        try:
            from PIL import Image
        except ImportError:
            return dataurl
        im = Image.open(io.BytesIO(base64.b64decode(m.group(1))))
        if im.mode != "RGB":
            if im.mode in ("RGBA", "LA", "P"):
                im = im.convert("RGBA")
                bg = Image.new("RGB", im.size, (255, 255, 255))
                bg.paste(im, mask=im.split()[3])
                im = bg
            else:
                im = im.convert("RGB")
        edge = max(64, int(max_edge or 1280))
        if im.width > edge or im.height > edge:
            im.thumbnail((edge, edge))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=max(50, min(95, int(quality or 88))))
        return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception:
        return dataurl


# Live-Clips bleiben kurz: llama.cpp dekodiert MP4 per ffmpeg zu Frames
# (Standard 4 fps). 6 Frames à 384px passen in den 4096er-Kontext; ein
# endloser 30-fps-Stream würde ihn sofort sprengen.
LIVE_CLIP_FPS = 2
LIVE_CLIP_MAX = 6
LIVE_CLIP_EDGE = 384


def encode_live_clip(frames, fps=LIVE_CLIP_FPS):
    """JPEG-Folge in ein kurzes MP4 wandeln, das llama-server als Video liest.

    Rückgabe: rohes MP4 oder None, wenn ffmpeg fehlt oder zu wenig Frames da sind.
    """
    clean = []
    for raw in (frames or [])[:LIVE_CLIP_MAX]:
        url = normalize_image(raw, max_edge=LIVE_CLIP_EDGE, quality=72)
        m = re.match(r"data:image/jpeg;base64,(.+)", url or "", re.S)
        if not m:
            continue
        try:
            blob = base64.b64decode(m.group(1))
        except Exception:
            continue
        if blob:
            clean.append(blob)
    if len(clean) < 2 or not shutil.which("ffmpeg"):
        return None
    rate = max(1, min(8, int(fps or LIVE_CLIP_FPS)))
    tmp = tempfile.mkdtemp(prefix="liveclip-")
    try:
        for i, blob in enumerate(clean, 1):
            with open(os.path.join(tmp, "f%02d.jpg" % i), "wb") as fh:
                fh.write(blob)
        out = os.path.join(tmp, "clip.mp4")
        cmd = [
            "ffmpeg", "-y", "-loglevel", "error",
            "-framerate", str(rate),
            "-i", os.path.join(tmp, "f%02d.jpg"),
            "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart",
            out,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                              timeout=20)
        if proc.returncode != 0 or not os.path.isfile(out) or os.path.getsize(out) < 32:
            print("[live-video] ffmpeg:", (proc.stderr or b"")[:240])
            return None
        with open(out, "rb") as fh:
            return fh.read()
    except Exception as error:
        print("[live-video] Clip fehlgeschlagen:", error)
        return None
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def web_search(query, n=5):
    url = DDG_LITE + urllib.parse.quote_plus(query)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html",
        "Accept-Language": "de,en;q=0.8",
    })
    with urllib.request.urlopen(req, timeout=25) as resp:
        raw = resp.read(400_000).decode("utf-8", "replace")

    posts = re.findall(
        r"<a rel=\"nofollow\" href=\"//duckduckgo\.com/l/\?uddg=([^\"&]+)[^\"]*\"\s+class='result-link'>(.*?)</a>",
        raw, re.S)
    snips = re.findall(r"<td class='result-snippet'>(.*?)</td>", raw, re.S)

    out = []
    for i, (enc, title) in enumerate(posts[:n]):
        real = urllib.parse.unquote(enc).strip()
        title = _strip_html(title)
        snippet = _strip_html(snips[i]) if i < len(snips) else ""
        out.append({"title": title, "url": real, "snippet": snippet})
    return out


def fetch_page(url, limit=3800):
    """Holt den sichtbaren Text einer Seite (für [[LESE: url]])."""
    try:
        p = urllib.parse.urlparse(url)
        if p.scheme not in ("http", "https"):
            return None
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read(250_000).decode("utf-8", "replace")
        raw = re.sub(r"(?is)<(script|style|noscript).*?</\1>", " ", raw)
        txt = _strip_html(raw)
        return txt[:limit]
    except Exception as e:
        return "Konnte die Seite nicht laden: %s" % e


def _strip_html(s):
    s = re.sub(r"<[^>]+>", " ", s)
    s = html_mod.unescape(s)
    s = re.sub(r"\s+", " ", s)
    return s.strip()

# ---------------------------------------------------------------- Werkzeug-Anweisungen
RE_SEARCH = re.compile(r"\[\[SUCHE[:\s]+([^\]]{2,180}?)\]\]", re.IGNORECASE)
RE_READ   = re.compile(r"\[\[LESE[:\s]+(\S{4,300}?)\]\]", re.IGNORECASE)
RE_WRITE  = re.compile(
    r"\[\[\s*SCHREIBE[:\s]+([^\]\[\n]{1,120}?)\]\]\s*(.*?)\s*\[\[\s*/\s*SCHREIBE\s*\]\]",
    re.IGNORECASE | re.S)
# Reparatur: Modell schreibt statt "]]" einen Zeilenumbruch nach dem Dateinamen
# (z.B. "[[SCHREIBE: notiz.txt\nInhalt]]") → Name und Inhalt sauber trennen.
RE_WRITE_BROKEN = re.compile(
    r"\[\[\s*SCHREIBE[:\s]+([^\]\[\n]{1,120}?)\s*\n\s*([\s\S]*?)\]\]"
    r"\s*(?:\[\[\s*/\s*SCHREIBE\s*\]\])?",
    re.IGNORECASE)
# Lockerer Fallback: Modell vergisst den End-Tag [[/SCHREIBE]] (kleine lokale
# Modelle tun das oft) → Rest der Nachricht zählt als Datei-Inhalt.
RE_WRITE_LOOSE = re.compile(
    r"\[\[\s*SCHREIBE[:\s]+([^\]\[\n]{1,120}?)\]\]\s*([\s\S]+)\Z", re.IGNORECASE)
RE_WRITE_TAIL = re.compile(r"\[\[\s*SCHREIBE[\s\S]*\Z", re.IGNORECASE)
# Datei verschieben: [[VERSCHIEBE: alt.txt -> neu.txt]]  (auch → / =>)
RE_MOVE = re.compile(
    r"\[\[\s*VERSCHIEBE[:\s]+([^\]]{1,240}?)\]\]", re.IGNORECASE)
_RE_MOVE_SPLIT = re.compile(r"(.+?)\s*(?:->|=>|→)\s*(.+)", re.S)
# Datei löschen: [[LOESCHE: name.txt]]
RE_DELETE = re.compile(
    r"\[\[\s*LOESCHE[:\s]+([^\]\[]{1,120}?)\]\]", re.IGNORECASE)
RE_MCP    = re.compile(
    r"\[\[MCP[:\s]+([A-Za-z0-9_][\w.-]*)\s*([^\]]{0,3000}?)\]\]",
    re.IGNORECASE)
RE_MCP_STRIP = re.compile(r"\[\[\s*MCP[\s\S]*?\]\]", re.IGNORECASE)
RE_IMAGE  = re.compile(r"\[\[\s*BILD[:\s]+([^\]]{2,1500}?)\]\]", re.IGNORECASE)


def file_workspace(cfg):
    """Ablage-Ordner für Datei-Werkzeuge (config: files_workspace,
    leer = data/notizen). Relativ wird auf das KI-Chat-Verzeichnis bezogen."""
    raw = str((cfg or {}).get("files_workspace") or "").strip()
    if not raw:
        return os.path.abspath(NOTES)
    ws = raw if os.path.isabs(raw) else os.path.join(BASE, raw)
    return os.path.abspath(ws)


def safe_file_path(name, ws, force_txt=True):
    """Dateiname → sicherer Pfad INNERHALB des Ablage-Ordners, oder None."""
    ws = os.path.abspath(ws)
    name = str(name or "").strip().strip("\"'")
    name = re.sub(r"^(?:\.\./|\./)+", "", name)          # ../hero/= weg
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
        return None                                       # Pfad-Trick abfangen
    return abs_final


def safe_note_path(name, ws=None):
    """Nur innerhalb des Ablage-Ordners erlauben (Standard: data/notizen)."""
    ws = os.path.abspath(ws) if ws else os.path.abspath(NOTES)
    final = safe_file_path(name, ws, force_txt=True)
    if final is None:
        final = os.path.join(ws, "notiz.txt")
    return final


def write_note(name, content, ws=None):
    ws = ws or NOTES
    path = safe_note_path(name, ws)
    content = str(content)
    if len(content) > 200_000:
        content = content[:200_000] + "\n… (gekürzt)"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    rel = os.path.relpath(path, ws)
    return {"name": rel.replace(os.sep, "/"),
            "path": rel.replace(os.sep, "/"),
            "bytes": len(content.encode("utf-8"))}


def _path_trick(name):
    """Erkennt ../-Segmente im Roh-Namen (auch versteckt: 'ordner/../x')."""
    return bool(re.search(r"(?:^|[/\\])\.\.(?:[/\\]|$)", str(name or "")))


def move_file(src, dst, ws):
    """Datei innerhalb des Ablage-Ordners verschieben/umbenennen.
    Rückgabe: (info, fehlermeldung_oder_None)."""
    if _path_trick(src) or _path_trick(dst):
        return None, "Ungültiger Dateiname (Pfad-Trick abgefangen)."
    s = safe_file_path(src, ws, force_txt=False)
    d = safe_file_path(dst, ws, force_txt=False)
    if not s or not d:
        return None, "Ungültiger Dateiname (Pfad-Trick abgefangen)."
    if not os.path.isfile(s):
        return None, "Quelldatei '%s' nicht gefunden." % str(src).strip()
    if os.path.abspath(s) == os.path.abspath(d):
        return None, "Quelle und Ziel sind identisch."
    if os.path.exists(d):
        return None, "Ziel existiert bereits: %s (nichts überschrieben)." % \
            os.path.relpath(d, ws)
    os.makedirs(os.path.dirname(d), exist_ok=True)
    shutil.move(s, d)
    return {"from": os.path.relpath(s, ws),
            "to": os.path.relpath(d, ws)}, None


def delete_file(name, ws):
    """Datei im Ablage-Ordner löschen (nur Dateien, keine Ordner).
    Rückgabe: (info, fehlermeldung_oder_None)."""
    if _path_trick(name):
        return None, "Ungültiger Dateiname (Pfad-Trick abgefangen)."
    p = safe_file_path(name, ws, force_txt=False)
    if not p:
        return None, "Ungültiger Dateiname (Pfad-Trick abgefangen)."
    if not os.path.isfile(p):
        return None, "Datei '%s' nicht gefunden." % str(name).strip()
    os.remove(p)
    return {"name": os.path.relpath(p, ws)}, None


def collect_file_ops(text, bucket):
    """[[VERSCHIEBE]]/[[LOESCHE]]-Befehle aus einer Modellantwort sammeln."""
    text = text or ""
    for m in RE_MOVE.finditer(text):
        split = _RE_MOVE_SPLIT.match(m.group(1).strip())
        if split:
            op = ("move", split.group(1).strip(), split.group(2).strip())
            if op not in bucket:
                bucket.append(op)
    for m in RE_DELETE.finditer(text):
        op = ("delete", m.group(1).strip())
        if op not in bucket:
            bucket.append(op)


def _emit_best_effort(sse_emit, ev):
    """Oberfläche informieren, aber eine geschlossene Verbindung nicht als Fehler werten."""
    if not sse_emit:
        return
    try:
        sse_emit(ev)
    except ClientGone:
        return


def execute_file_ops(ops, ws, sse_emit):
    """Gesammelte Datei-Aktionen ausführen + Ereignis an die Oberfläche."""
    for op in ops:
        try:
            if op[0] == "move":
                info, err = move_file(op[1], op[2], ws)
                if err:
                    _emit_best_effort(sse_emit, {"type": "status", "msg": "⚠ Verschieben fehlgeschlagen: %s" % err})
                else:
                    _emit_best_effort(sse_emit, {"type": "file", "kind": "move",
                              "name": "%s → %s" % (info["from"], info["to"]),
                              "path": "data/notizen/" + info["to"].replace(os.sep, "/")})
            elif op[0] == "delete":
                info, err = delete_file(op[1], ws)
                if err:
                    _emit_best_effort(sse_emit, {"type": "status", "msg": "⚠ Löschen fehlgeschlagen: %s" % err})
                else:
                    _emit_best_effort(sse_emit, {"type": "file", "kind": "delete",
                              "name": info["name"], "path": "data/notizen/" + info["name"].replace(os.sep, "/")})
        except Exception as e:
            print("[datei-aktion] Fehler:", e)


def extract_write_directives(text):
    """Alle [[SCHREIBE]]-Blöcke einer Modellantwort sammeln.

    1. Reparatur: fehlerhaftes "]]" (Modell schreibt stattdessen einen
       Zeilenumbruch nach dem Dateinamen).
    2. Streng: Name + Inhalt zwischen [[SCHREIBE: …]] und [[/SCHREIBE]].
    3. Fallback ohne End-Tag: Rest der Nachricht ist der Inhalt (kleine
       lokale Modelle vergessen den Schluss-Tag oft).
    Leere Blöcke werden verworfen (kein Überschreiben mit 0 Bytes).
    Rückgabe: Liste von (dateiname, inhalt).
    """
    text = text or ""
    blocks = []
    seen = set()
    for m in RE_WRITE_BROKEN.finditer(text):
        name, content = m.group(1).strip(), m.group(2)
        if content.strip() and (name, content) not in seen:
            seen.add((name, content))
            blocks.append((name, content))
    for m in RE_WRITE.finditer(text):
        name, content = m.group(1).strip(), m.group(2)
        if content.strip() and (name, content) not in seen:
            seen.add((name, content))
            blocks.append((name, content))
    if blocks:
        return blocks
    if re.search(r"\[\[\s*SCHREIBE", text, re.IGNORECASE) \
            and not re.search(r"\[\[\s*/\s*SCHREIBE", text, re.IGNORECASE):
        m = RE_WRITE_LOOSE.search(text)
        if m and m.group(2).strip():
            content = m.group(2)
            content = RE_MCP_STRIP.sub("", content)   # Direktiven-Reste raus
            content = RE_SEARCH.sub("", content)
            content = RE_READ.sub("", content)
            content = content.rstrip()
            if content:
                return [(m.group(1).strip(), content)]
    return []


def execute_write_directives(blocks, sse_emit, ws=None):
    """Dateien schreiben + Datei-Ereignis an die Oberfläche senden."""
    for name, content in blocks:
        if not str(content or "").strip():
            # Nie eine bestehende Datei mit leerem Inhalt überschreiben.
            _emit_best_effort(sse_emit, {"type": "status",
                      "msg": "⚠ Leerer Inhalt für '%s' — Datei bleibt unverändert." % name})
            continue
        try:
            info = write_note(name, content, ws)
            _emit_best_effort(sse_emit, {"type": "file", "kind": "write", "name": info["name"],
                      "path": info["path"], "bytes": info["bytes"]})
        except Exception as e:
            print("[schreibe] Fehler bei '%s':" % name, e)
            _emit_best_effort(sse_emit, {"type": "status",
                      "msg": "⚠ Datei '%s' konnte nicht gespeichert werden: %s"
                             % (name, e)})

# ---------------------------------------------------------------- Sprachausgabe
SPEECH_VAL_RE = re.compile(r"```.*?```", re.S)


def clean_for_speech(text):
    t = text
    t = re.sub(r"\[\[(?:SUCHE|LESE)[:\s]+[^\]]+\]\]", "", t, flags=re.I)
    t = RE_IMAGE.sub(" ", t)
    t = RE_WRITE.sub(" ", t)
    t = RE_MOVE.sub(" ", t)
    t = RE_DELETE.sub(" ", t)
    t = SPEECH_VAL_RE.sub(" Codeblock abgeschnitten. ", t)
    t = re.sub(r"!?\[([^\]\n]*)\]\(\S*?\)", r"\1", t)     # Links/Markdown
    t = re.sub(r"[*_#>`~|]+", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:2600]


# -------------------------------------------------- Bildantwort-Sprachfalle
# LLaVA-1.5 antwortet auf Bildanfragen oft englisch. Wenn das Text-Modell
# läuft, übersetzt es solche Antworten danach ins Deutsche (Port 8081, CPU).
_DE_WORDS = {
    "der","die","das","ist","sind","und","ein","eine","einen","einer","einem",
    "dem","den","des","nicht","mit","auf","für","ich","du","er","sie","es",
    "wir","ihr","haben","hat","wird","werden","kann","konnte","war","waren",
    "als","auch","aber","dass","dieser","dieses","dies","bei","aus","von",
    "zu","im","in","am","an","sich","sehr","man","manchmal","hier","dort",
    "noch","mehr","oder","so","schon","wird","wenn","denn","ihre","ihren",
    "sein","seine","einen","einer","keine","kein","über","unter","nach","vor",
    "jedoch","deshalb","darum","etwas","alles","wahrscheinlich",
    "möglicherweise","vermutlich","halten","geht","gibt","macht","sieht",
    "fühlt","hintergrund","dunkel","hell",
}

def looks_german(text):
    """Heuristik: genug deutsche Funktionswörter -> wahrscheinlich Deutsch."""
    words = re.findall(r"[A-Za-zÄÖÜäöüß]+", text or "")
    if len(words) < 8:                    # sehr kurze Ausgaben ignorieren
        return True
    hits = sum(1 for w in words if w.lower() in _DE_WORDS)
    return hits >= max(3, int(len(words) * 0.08))


def translate_to_german(text, cfg):
    """Übersetzungs-Fallback: zweiter llama.cpp-Server (Port translate_port)."""
    try:
        port = int(cfg.get("translate_port", 8081) or 8081)
        payload = {
            "messages": [
                {"role": "system",
                 "content": "Du bist eine präzise Übersetzerin Englisch→Deutsch. "
                            "Übersetze den Nutzer-Text sinngemäß ins Deutsche. "
                            "Antworte NUR mit der Übersetzung — kein Kommentar, "
                            "keine Einleitung, keine Nachzeile. Behalte "
                            "Zahlen, Listen und Markup-Struktur bei."},
                {"role": "user", "content": text[:4000]},
            ],
            "temperature": 0.15,
            "max_tokens": 1100,
            "stream": False,
            # Übersetzen soll NIE "denken" — sonst kommt keine Übersetzung an.
            "chat_template_kwargs": {"enable_thinking": False},
        }
        req = urllib.request.Request(
            "http://127.0.0.1:%d/v1/chat/completions" % port,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=280) as resp:
            d = json.loads(resp.read().decode("utf-8", "replace"))
            out = ((d.get("choices") or [{}])[0].get("message", {}) or {}).get("content", "")
            out = (out or "").strip()
            return out or None
    except Exception as e:
        print("[translate] Fallback nicht verfügbar:", e)
        return None


def _audio_file_ok(path, kind=None):
    """Eine echte, abspielbare Audiodatei statt einer 0-Byte-/Teil-Leiche.

    Zusätzlich zur Größe wird der Dateikopf geprüft.  So wird auch eine alte
    abgebrochene MP3 (Größe > 800, aber kein MP3-Frame) nicht ausgeliefert.
    """
    try:
        if not os.path.isfile(path) or os.path.getsize(path) <= 800:
            return False
        with open(path, "rb") as handle:
            head = handle.read(12)
    except OSError:
        return False
    if not head:
        return False
    suffix = (kind or os.path.splitext(path)[1].lstrip(".")).lower()
    if suffix == "mp3":
        return head[:3] == b"ID3" or head[0] == 0xFF
    if suffix == "wav":
        return head[:4] == b"RIFF"
    return True


def _remove_quietly(path):
    try:
        os.remove(path)
    except OSError:
        pass


def tts_generate(text, cfg):
    """Rückgabe: (filename, engine) oder (None, None).

    Die Generierung schreibt immer zuerst in eine eindeutige .part-Datei und
    ersetzt erst nach erfolgreicher Prüfung den endgültigen Cache-Eintrag.
    Dadurch kann ein abgebrochener/paralleler Network-Call niemals eine
    halbe MP3 im Chat hinterlassen.
    """
    text = str(text or "").strip()
    if not text:
        return None, None
    voice = normalize_edge_voice((cfg or {}).get("tts_voice"))
    rate = normalize_edge_rate((cfg or {}).get("tts_rate"))
    h = hashlib.sha1((text + voice + rate).encode("utf-8")).hexdigest()[:16]
    mp3 = os.path.join(AUDIODIR, h + ".mp3")

    if _audio_file_ok(mp3):
        return os.path.basename(mp3), "edge"
    _remove_quietly(mp3)          # defekten alten Cache-Eintrag entsorgen

    try:
        import edge_tts  # aus pylibs/
        for attempt in range(2):
            part = os.path.join(
                AUDIODIR, ".%s-%d-%d.part" % (h, os.getpid(), time.time_ns()))
            try:
                async def gen(path=part):
                    c = edge_tts.Communicate(text, voice=voice, rate=rate)
                    await c.save(path)

                # Hartes Timeout — ohne es kann ein hängender Netzwerk-Call
                # die komplette Chat-Antwort für immer blockieren.
                asyncio.run(asyncio.wait_for(gen(), timeout=30))
                if _audio_file_ok(part, "mp3"):
                    os.replace(part, mp3)
                    _prune_audio()
                    return os.path.basename(mp3), "edge"
                print("[tts] edge lieferte keine Audiodaten (Versuch %d)" % (attempt + 1))
            except Exception as e:
                print("[tts] edge Fehler:", e)
            finally:
                _remove_quietly(part)
    except ImportError:
        print("[tts] edge-tts nicht installiert (pylibs leer?) — Nutze espeak-ng")
    except Exception as e:
        # Defekte Installation/überraschender Fehler: niemals die komplette
        # Chat-Antwort daran scheitern lassen.
        print("[tts] edge-tts nicht nutzbar:", e)

    # Fallback: espeak-ng (Offline-Stimme).  Auch hier atomar schreiben.
    wav = os.path.join(AUDIODIR, h + ".wav")
    if _audio_file_ok(wav):
        return os.path.basename(wav), "espeak"
    _remove_quietly(wav)
    part = os.path.join(
        AUDIODIR, ".%s-%d-%d.part.wav" % (h, os.getpid(), time.time_ns()))
    try:
        subprocess.run(
            ["espeak-ng", "-v", "de+f3", "-s", "150", "-w", part, text[:8000]],
            timeout=90, check=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if _audio_file_ok(part, "wav"):
            os.replace(part, wav)
            _prune_audio()
            return os.path.basename(wav), "espeak"
    except Exception as e:
        print("[tts] espeak Fehler:", e)
    finally:
        _remove_quietly(part)
    return None, None


def _prune_audio():
    """Hält den Cache klein und fasst niemals laufende .part-Dateien an."""
    now = time.time()
    files = []
    try:
        entries = os.listdir(AUDIODIR)
    except OSError:
        return
    for name in entries:
        path = os.path.join(AUDIODIR, name)
        if (name.startswith(".") and name.endswith(".part")) or \
                name.endswith(".part.wav"):
            # Abgebrochene Alt-Generierungen nach einer Stunde aufräumen.
            try:
                if now - os.path.getmtime(path) > 3600:
                    _remove_quietly(path)
            except OSError:
                pass
            continue
        if not name.lower().endswith((".mp3", ".wav")):
            continue
        try:
            if os.path.isfile(path):
                files.append(path)
        except OSError:
            continue
    def _mtime(path):
        try:
            return os.path.getmtime(path)
        except OSError:
            return 0
    files.sort(key=_mtime)
    while len(files) > 80:
        _remove_quietly(files.pop(0))

# ---------------------------------------------------------------- Sitzungen
def session_file(sid):
    sid = re.sub(r"[^A-Za-z0-9._-]", "", str(sid))
    return os.path.join(SESSIONS, sid + ".json")


def load_session(sid):
    try:
        with open(session_file(sid), "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def save_session(sess):
    sess["updated"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    tmp = session_file(sess["id"]) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(sess, f, ensure_ascii=False, indent=1)
    os.replace(tmp, session_file(sess["id"]))


def list_sessions():
    out = []
    for f in sorted(os.listdir(SESSIONS)):
        if not f.endswith(".json"):
            continue
        try:
            with open(os.path.join(SESSIONS, f), "r", encoding="utf-8") as fp:
                s = json.load(fp)
            out.append({
                "id": s.get("id"), "title": s.get("title", "Ohne Titel"),
                "updated": s.get("updated"), "count": len(s.get("messages", [])),
                "agent_id": s.get("agent_id"),
            })
        except Exception:
            pass
    out.sort(key=lambda x: x.get("updated") or "", reverse=True)
    return out


def new_session():
    now = time.strftime("%Y%m%d-%H%M%S")
    sess = {"id": now + "-" + os.urandom(2).hex(),
            "title": "Neue Unterhaltung",
            "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "updated": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "messages": []}
    save_session(sess)
    return sess

# ---------------------------------------------------------------- Nachrichten-Aktionen
MESSAGE_TEXT_LIMIT = 20000


def _message_index(sess, raw_index):
    try:
        if isinstance(raw_index, bool):
            raise ValueError
        idx = int(raw_index)
    except (TypeError, ValueError):
        raise ValueError("Ungültiger Nachrichtenindex.")
    msgs = sess.get("messages") if isinstance(sess, dict) else None
    if not isinstance(msgs, list) or idx < 0 or idx >= len(msgs):
        raise ValueError("Nachricht nicht gefunden.")
    return idx


def _auto_title(text):
    text = str(text or "").strip()
    if not text:
        return "Neue Unterhaltung"
    return text[:48] + ("…" if len(text) > 48 else "")


def edit_session_message(sess, index, text):
    """Bearbeitet eine einzelne Nachricht; alte Stimme passt nicht mehr."""
    idx = _message_index(sess, index)
    new_text = str(text if text is not None else "").strip()
    if not new_text:
        raise ValueError("Die Nachricht darf nicht leer sein.")
    new_text = new_text[:MESSAGE_TEXT_LIMIT]
    msg = sess["messages"][idx]
    old_text = str(msg.get("text") or "")
    msg["text"] = new_text
    if msg.get("role") == "assistant":
        msg["raw"] = new_text
    # Eine gespeicherte Stimme gehört zum alten Text und wird ungültig.
    for key in ("audio", "tts_job", "tts_provider", "tts_status",
                "tts_error", "tts_warning"):
        msg.pop(key, None)
    if msg.get("role") == "user":
        first_user = next((i for i, m in enumerate(sess["messages"])
                           if isinstance(m, dict) and m.get("role") == "user"), None)
        if first_user == idx and sess.get("title") in (
                None, "", "Neue Unterhaltung", _auto_title(old_text)):
            sess["title"] = _auto_title(new_text)
    return msg


def delete_session_message(sess, index):
    idx = _message_index(sess, index)
    msgs = sess["messages"]
    first_user = next((i for i, m in enumerate(msgs)
                       if isinstance(m, dict) and m.get("role") == "user"), None)
    removed = msgs.pop(idx)
    if idx == first_user and isinstance(removed, dict) \
            and sess.get("title") == _auto_title(removed.get("text")):
        remaining = next((m.get("text") for m in msgs
                          if isinstance(m, dict) and m.get("role") == "user"), "")
        sess["title"] = _auto_title(remaining)
    if not msgs:
        sess["title"] = "Neue Unterhaltung"
    return removed


def branch_session(sess, index):
    """Kopiert den Verlauf bis einschließlich ``index`` in eine neue Sitzung."""
    idx = _message_index(sess, index)
    now = time.strftime("%Y%m%d-%H%M%S")
    sid = now + "-" + os.urandom(2).hex()
    while os.path.isfile(session_file(sid)):
        sid = now + "-" + os.urandom(2).hex()
    base = str(sess.get("title") or "Neue Unterhaltung").strip() or "Neue Unterhaltung"
    title = base if base.endswith(" (Kopie)") else (base[:110] + " (Kopie)")
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
    copied = {
        "id": sid,
        "title": title[:120],
        "created": stamp,
        "updated": stamp,
        "messages": copy.deepcopy(sess["messages"][:idx + 1]),
    }
    if sess.get("agent_id"):
        copied["agent_id"] = sess["agent_id"]
    save_session(copied)
    return copied


def message_tts(sess, index, cfg):
    """Erzeugt/liest die Sprachausgabe genau einer Nachricht."""
    idx = _message_index(sess, index)
    msg = sess["messages"][idx]
    existing = str(msg.get("audio") or "").strip()
    if existing.startswith("/api/audio/"):
        fname = os.path.basename(existing[len("/api/audio/"):])
        if _audio_file_ok(os.path.join(AUDIODIR, fname)):
            eng = msg.get("tts_provider") or "edge"
            return {"audio": existing, "engine": eng, "provider": eng,
                    "cached": True}
    elif existing.startswith(("http://", "https://")):
        eng = msg.get("tts_provider") or "ttsforfree"
        return {"audio": existing, "engine": eng, "provider": eng,
                "cached": True}
    speech = clean_for_speech(msg.get("text") or "")
    if not speech:
        raise ValueError("Kein vorlesbarer Text in dieser Nachricht.")
    fname, engine = tts_generate(speech, cfg)
    if not fname:
        raise RuntimeError("Sprachausgabe ist derzeit nicht verfügbar. "
                           "Bitte Internetverbindung prüfen.")
    url = "/api/audio/" + fname
    msg["audio"] = url
    msg["tts_provider"] = engine or "edge"
    for key in ("tts_job", "tts_status", "tts_error", "tts_warning"):
        msg.pop(key, None)
    return {"audio": url, "engine": engine or "edge",
            "provider": engine or "edge", "cached": False}

# ---------------------------------------------------------------- Nachrichten-Fabrik
SYSTEM_TOOLS = """

FÄHIGKEITEN (Werkzeuge) — nur benutzen, wenn sie wirklich passen:

1) DATEI ERSTELLEN — wenn der Nutzer etwas speichern, ablegen oder notieren will
   (z.B. „lege es in deiner Workspace ab", „schreib das in eine Datei",
   „merke dir das als Notiz"), ergänze in deiner Antwort:
   [[SCHREIBE: dateiname.txt]]
   ...kompletter Inhalt der Datei...
   [[/SCHREIBE]]
   Die Datei landet automatisch im Ablage-Ordner (Notizen, siehe Seitenleiste).
   WICHTIG: Der End-Tag [[/SCHREIBE]] gehört IMMER dazu. EIN Dateiname, keine Sonderzeichen.
   In den Block kommt AUSSCHLIESSLICH der gewünschte Dateiinhalt — niemals die
   Nutzer-Anweisung, keine Kommentare und kein Geplauder. Danach kurz antworten.

2) DATEI VERSCHIEBEN/UMBENENNEN — nur wenn der Nutzer ausdrücklich eine
   bereits existierende Datei umbenennen oder verschieben will:
   [[VERSCHIEBE: alter-name.txt -> neuer-name.txt]]

3) DATEI LÖSCHEN — nur wenn der Nutzer ausdrücklich etwas löschen will:
   [[LOESCHE: dateiname.txt]]
   Datei-Aktionen niemals doppelt ausgeben — EINE Aktion reicht, danach
   endgültig antworten.

4) WEBSUCHE: Wenn frische Infos aus dem Internet nötig sind, antworte GENAU
   mit einer Zeile: [[SUCHE: Suchbegriffe]]
   Du bekommst dann Suchergebnisse geliefert und schließt deine Antwort danach ab.
5) WEBSEITE LESEN: [[LESE: volle URL]] — gibt dir den Text der Seite.
6) MCP-WERKZEUGE: [[MCP: server.werkzeug {json-argumente}]] — genau wie angegeben.
7) BILDER: Wenn ein Bild im Chat ist, beschreibe es ehrlich und detailliert
   (Inhalt, Text im Bild, Farben, Stimmung, Besonderheiten).
   Ist KEIN Bild beigefügt, beginne direkt mit der eigentlichen Antwort und
   lasse Bildbeschreibung, Bild-Bewertung und Sprachnachricht weg.

REGELN: Direktiven immer EXAKT in doppelten eckigen Klammern schreiben.
Zu Websuchen NUR die Quellen aus den Suchergebnissen nennen — Links nie erfinden.
Ohne Werkzeugbedarf antwortest du einfach normal und hilfsbereit."""


COMFY_TOOLS = """

8) BILD GENERIEREN (ComfyUI, lokal): Wenn der Nutzer ein neues Bild oder Foto
   erstellen, generieren, malen oder zeichnen lassen will, antworte in dieser
   Runde NUR mit genau einer Zeile:
   [[BILD: ausführlicher englischer Prompt für die Bild-KI]]
   Beschreibe darin Motiv, Aussehen, Umgebung, Licht und Stil auf Englisch —
   keine Erklärungen, keine Anführungszeichen, keine weiteren Direktiven.
   Du bekommst danach das Ergebnis und antwortest kurz auf Deutsch.
   Diese Direktive nur bei einem ausdrücklichen Bilderstellungswunsch nutzen,
   niemals für Bildbeschreibungen oder normale Fragen."""


def same_content(m):
    """Historie-Nachricht: nur Text (Bilder durch Vermerk ersetzt)."""
    t = m.get("text", "")
    if m.get("images"):
        return "[Bild gezeigt] " + t
    return t


# ------------------------------------------------ Persönlichkeit aus Dateien
# Die Seele und die Regeln der Assistentin leben in Markdown-Dateien auf dem
# Stick (Vorgabe: ../SOUL.md = Kern-Charakter, ../AGENTS.md = Arbeitsregeln).
# Beide werden bei JEDER Anfrage neu eingelesen — Änderungen wirken sofort.

def _read_text_file(candidates):
    for p in candidates:
        if not p:
            continue
        fp = p if os.path.isabs(p) else os.path.join(BASE, p)
        try:
            with open(fp, encoding="utf-8", errors="replace") as f:
                txt = f.read().strip()
            if txt:
                return txt
        except OSError:
            continue
    return None


def load_persona(cfg, agent=None):
    """Persönlichkeit einlesen: SOUL.md (Charakter) + AGENTS.md (Regeln).

    Beim Fehlen beider Dateien greift der persona-Text aus config.json.
    Ein Agent mit eigenem Profil ersetzt diese Basis (oder ergänzt sie,
    wenn ``keep_persona`` gesetzt ist).
    """
    parts = []
    soul = _read_text_file([cfg.get("soul_file"), "../SOUL.md", "SOUL.md"])
    if soul:
        parts.append(soul)
    agents = _read_text_file([cfg.get("agents_file"), "../AGENTS.md", "AGENTS.md"])
    if agents:
        parts.append(agents)
    base = "\n\n".join(parts) if parts else cfg.get("persona", "")
    if agent:
        profile = str(agent.get("profile") or "").strip()
        if profile:
            if _as_bool(agent.get("keep_persona"), False) and base:
                return base + "\n\n" + profile
            return profile
    return base


def last_image_prompt(sess):
    """Letzter lokal mit ComfyUI erzeugter Prompt aus der Sitzung."""
    for msg in reversed((sess or {}).get("messages") or []):
        metas = msg.get("image_meta") or []
        if not isinstance(metas, list):
            continue
        for meta in reversed(metas):
            if isinstance(meta, dict):
                prompt = str(meta.get("prompt") or "").strip()
                if prompt:
                    return prompt[:1200]
    return ""


def build_messages(sess, user_text, images, cfg, search_blocks=None,
                   agent=None, mcp_servers=None, tools=True, camera=False,
                   video_b64=None, video_frames=0, want_image=False,
                   reference_prompt=None):
    persona = load_persona(cfg, agent)
    agent_tasks = agent_tasks_prompt(agent)
    has_video = bool(video_b64)
    if images or has_video:
        if want_image:
            # Angehängte Bilder sind hier nur Referenz für einen Bildauftrag —
            # keine Bildanalyse, kein Bild-Beschreibungs-Systemblock.
            system = persona + agent_tasks
            if tools:
                system += SYSTEM_TOOLS
                if cfg.get("comfyui_enabled", True):
                    system += COMFY_TOOLS
        else:
            # Bei Bildern OHNE Werkzeug-Anweisungen: LLaVA-1.5 verwechselt sonst
            # Tool-Direktiven und Aufgabe (schreibt Tool-Liste statt Beschreibung).
            system = (persona + agent_tasks +
                  " Frage nichts nach und benutze keine Werkzeuge — reagiere nur"
                  " auf das gezeigte Bild. Beschreibe ehrlich und detailliert,"
                  " was tatsächlich zu sehen ist, und erfinde nichts."
                  "\n\nHAUPTMOTIV (verbindlich): Zuerst entscheiden, was die "
                  "Bildmitte und die größte Fläche einnimmt. Das ist das Thema. "
                  "Mindestens zwei Drittel der Antwort gehören diesem Motiv, "
                  "nicht den Rändern. Der Hintergrund wird nur erwähnt, wenn er "
                  "zum Hauptmotiv gehört. Beschreibe nur Details, die wirklich "
                  "sichtbar sind, und sag klar, wenn ein Detail nicht zu erkennen "
                  "ist.")
    elif not tools:
        system = persona + agent_tasks
    else:
        system = persona + agent_tasks + SYSTEM_TOOLS
        if cfg.get("comfyui_enabled", True):
            system += COMFY_TOOLS
        try:                                # MCP-Werkzeuge (falls verbunden)
            servers = (mcp_servers if mcp_servers is not None
                       else (cfg.get("mcp_servers") or []))
            MCP.configure(servers)
            mcp_block = MCP.tools_prompt()
            if mcp_block:
                system += "\n\n" + mcp_block
        except Exception:
            pass
    if not images and not has_video:
        # Diese Regel steht bewusst GANZ AM ENDE: Sie muss die Bild-Struktur
        # aus AGENTS.md für reine Textchats überstimmen.
        system += ("\n\nWICHTIG (verbindlich, gilt vor allen anderen Regeln): "
                   "Im aktuellen Chat ist KEIN Bild beigefügt. Überspringe "
                   "deshalb Bild-Beschreibung, Bild-Bewertung und "
                   "Sprachnachricht vollständig. Beantworte zuerst die "
                   "eigentliche Frage des Nutzers — kurz, korrekt und in "
                   "normalem Deutsch. Der Ton/die Rolle darf bleiben, aber "
                   "ohne Bilder-Sektionen.")
        system += ("\n\nERFINDUNGSREGEL (verbindlich): Erfinde keine Fakten, "
                   "Ereignisse, Personen, Quellen oder Details, die nicht im "
                   "Chat stehen. Wenn du etwas nicht sicher weißt, sage es "
                   "klar. Antworte in der Regel in 3–6 Sätzen (höchstens 150 "
                   "Wörter), außer der Nutzer verlangt ausdrücklich mehr. "
                   "Gib keine [[...]]-Werkzeugdirektiven aus, wenn der Nutzer "
                   "kein Werkzeug verlangt.")
        if not search_blocks:
            system += ("\n\nWEBSUCHE: In diesem Chat ist die Websuche AUS. "
                       "Gib keine [[SUCHE]]- oder [[LESE]]-Direktiven aus, "
                       "außer der Nutzer fordert ausdrücklich eine Websuche an.")
    if want_image:
        system += ("\n\nBILD-AUFTRAG (verbindlich, gilt vor allen anderen Regeln): "
                   "Der Nutzer möchte ein neues Bild generiert haben. Gib in "
                   "dieser Runde AUSSCHLIESSLICH die eine Zeile "
                   "[[BILD: <ausführlicher englischer Prompt>]] aus — keinen "
                   "Text davor oder danach, keine Entschuldigung, keine "
                   "alternativen Direktiven.")
        if images or has_video:
            system += ("\n\nREFERENZBILD(ER): Die angehängten Bilder sind NUR "
                       "eine visuelle Vorlage für das neue Bild. Beschreibe und "
                       "bewerte sie NICHT, wiederhole keine Bildanalyse und gib "
                       "keine Sprachnachricht aus. Übernimm Motiv, Aussehen, "
                       "Stil und Details der Vorlage in deinen englischen "
                       "[[BILD: ...]]-Prompt und kombiniere sie mit dem Wunsch "
                       "des Nutzers.")
        if reference_prompt:
            system += ("\n\nLETZTER BILD-PROMPT (lokale Referenz für Konsistenz, "
                       "z. B. gleiche Person oder gleiches Setting): "
                       + str(reference_prompt)[:700] +
                       " — greife die passenden Merkmale auf, wenn der Nutzer "
                       "sich auf das vorherige Bild bezieht.")
    msgs = [{"role": "system", "content": system}]
    hist = sess["messages"][:-1]                 # Frisch eingefügte Nutzer-Msg ist schon drin -> rausfiltern
    hist = hist[-int(cfg.get("ctx_messages", 10)):]

    # History-Budget: die 400-Wörter-Langform (AGENTS.md) braucht Platz —
    # sonst platzt der 2048er-Kontext nach 2–3 Langnachrichten.
    def _tok(s):                                  # deutsch ≈ 3 Zeichen/Token
        return len(s or "") // 3

    n_ctx = (int(cfg.get("text_ctx", 8192) or 8192) if not (images or has_video)
             else int(cfg.get("ctx", 2048) or 2048))
    reserve = min(int(cfg.get("max_tokens", 1024) or 1024), 1100)
    used_tok = _tok(system) + _tok(user_text) + _tok(search_blocks or "")
    if has_video:
        used_tok += 220 * max(2, int(video_frames or LIVE_CLIP_MAX))
    elif images:
        used_tok += 620                           # Bildeinbettung (mmproj) reservieren
    hist_tok = max(0, n_ctx - used_tok - reserve - 32)
    hist_chars = hist_tok * 3

    kept, acc = [], 0
    for m in reversed(hist):                      # jüngste zuerst — jüngste gewinnt
        t = same_content(m)
        if kept and acc + len(t) > hist_chars:
            break
        kept.append(m)
        acc += len(t)
    kept.reverse()
    for m in kept:
        msgs.append({"role": m["role"], "content": same_content(m)})
    user_text = (user_text or "").strip() or "Beschreibe das Bild so gut du kannst."
    if search_blocks:
        user_text += "\n\n" + search_blocks
    if images or has_video:
        if want_image:
            # Referenzbilder für einen Bildauftrag: keine Bildanalyse-Hinweise.
            user_text += ("\n\n(BILD-AUFTRAG: Gib jetzt NUR die eine Zeile "
                          "[[BILD: <ausführlicher englischer Prompt>]] aus. "
                          "Die angehängten Bilder sind nur Referenz — keine "
                          "Bildbeschreibung, keine Bewertung, kein Text davor "
                          "oder danach.)")
        else:
            # llamafile 0.10.6 braucht Bilder im OpenAI-Content-Array-Format;
            # Base64 im String-Content würde als normaler Text tokenisiert (~15k Tokens).
            # LLaVA 1.5 folgt englischen Anweisungen besser: Deutsch auf ENGLISCH einfordern.
            user_text += "\n\n(IMPORTANT: Answer the user in German language — write your whole reply in German/deutsch.)"
            user_text += "\n(KEY RULE: Focus ONLY on the ACTUALLY attached image in this message. Never invent content that is not visible — no body parts, objects, texture or lighting you cannot see. If there is no recognizable subject, say only that and stop. If a detail is not clearly visible, say so instead of guessing.)"
            user_text += ("\n(TON, verbindlich, steht über der KEY RULE und über "
                          "jeder Bitte um eine „Analyse“: Antworte auf Deutsch, "
                          "direkt und lebendig, nie förmlich, nie mit „Das Bild "
                          "zeigt“. Beschreibe nur, was wirklich zu sehen ist, und "
                          "erfinde keine Details. HAUPTMOTIV: Das größte und "
                          "mittigste Motiv ist das Thema und wird zuerst und am "
                          "längsten beschrieben. Randbereiche nur kurz.)")
            if has_video:
                user_text += ("\n(LIVE-VIDEO: Angehängt ist ein kurzes Echtzeit-MP4, "
                              "%d Frames in zeitlicher Reihenfolge, etwa %d pro Sekunde. "
                              "Lies es Frame für Frame. Der letzte Frame ist jetzt. "
                              "Nenne die Bewegung vom ersten zum letzten Frame, erfinde "
                              "keine Zwischenbilder und keine Zeit, die nicht im Clip ist.)"
                              % (max(2, int(video_frames or 2)), LIVE_CLIP_FPS))
            if camera:
                user_text += ("\n(Live-Kamera, das gilt zuletzt: Höchstens 3 kurze "
                              "Sätze, dann Schluss. Beginne direkt mit der Reaktion, "
                              "wiederhole diese Anweisung nicht, keine Überschrift, "
                              "keine Bewertungsliste, kein Abschnitt „Sprachnachricht“. "
                              "Beschreibe nur, was tatsächlich zu sehen ist. Ist kein "
                              "Mensch zu sehen, sag in einem Satz nur, was da ist — "
                              "erfinde keine Details, die nicht sichtbar sind.)")
        content = [{"type": "text", "text": user_text}]
        if has_video:
            content.append({
                "type": "input_video",
                "input_video": {
                    "data": "data:video/mp4;base64," + video_b64,
                    "format": "mp4",
                },
            })
        else:
            for dataurl in images[:4]:
                content.append({"type": "image_url", "image_url": {"url": dataurl}})
        if cfg.get("image_first"):
            # Multimodale Gemma-Modelle erwarten das Medium VOR der Frage
            # (ihr Chat-Template setzt dort den Platzhalter).
            head = [c for c in content if c["type"] != "text"]
            tail = [c for c in content if c["type"] == "text"]
            content = head + tail
        msgs.append({"role": "user", "content": content})
    else:
        msgs.append({"role": "user", "content": user_text})
    return msgs


def build_vision_messages(user_text, images):
    """Roh-Analyse: LLaVA sieht und beschreibt technisch genau (Englisch).
    Ohne Persona/Tool-Ballast — LLaVA-1.5 arbeitet so deutlich präziser."""
    user_text = (user_text or "").strip() or "Describe this image."
    content = [{"type": "text", "text": user_text +
                "\n\n(KEY RULE: Focus ONLY on the ACTUALLY attached image."
                " First name the dominant subject: whatever fills the center"
                " and the largest area. If the buttocks are that subject, say"
                " so first and describe them most. Do not promote legs, thighs"
                " or clothing edges into the main subject. Then visible details:"
                " position, colors, shapes, text, lighting. Never invent"
                " anything, and do not say a central body region is barely"
                " visible.)"}]
    for dataurl in images[:4]:
        content.append({"type": "image_url", "image_url": {"url": dataurl}})
    system = ("You are a precise image-analysis engine. Describe exhaustively "
              "and technically exact what is ACTUALLY visible in the attached "
              "image. Never invent content. If something is not clearly "
              "visible, say so instead of guessing. Answer in English.")
    return [{"role": "system", "content": system},
            {"role": "user", "content": content}]


def build_refine_messages(cfg, vision_raw, user_text, search_blocks=None, agent=None):
    """Zweite Kerze: Gemma-4 (Text) formuliert die endgültige Bild-Antwort
    aus der Roh-Analyse des Vision-Modells — erfindet nichts Neues."""
    persona = load_persona(cfg, agent)
    system = (persona + agent_tasks_prompt(agent) +
              "\n\nARBEITSMODUS BILD-VERFEINERUNG (streng befolgen):\n"
              "Das Bild IST im Chat — das Vision-Modell hat es für dich "
              "gesehen. Die Roh-Analyse unten IST dein Blick auf das Bild.\n"
              "NIE behaupten, dass kein Bild da ist. NIE ein Bild verlangen. "
              "Das gilt als Fehler.\n"
              "Formuliere aus der Roh-Analyse deine gewohnte ausführliche "
              "Antwort auf Deutsch: beschreibe und bewerte das Bild anhand "
              "der Roh-Analyse, als hättest du es selbst vor dir.\n"
              "Erfinde NICHTS, was nicht in der Roh-Analyse steht. Ergänze "
              "keine Details, die dort nicht genannt sind, und spekuliere "
              "nicht über Absichten, Geräusche, Gerüche oder Ereignisse. "
              "Keine Werkzeuge, keine Rückfrage, kein Meta-Kommentar über die "
              "Analyse — beginne direkt mit der Bildbeschreibung. Halte die "
              "Antwort in der Regel unter 220 Wörtern. HAUPTMOTIV: Was in der "
              "Roh-Analyse die Bildmitte oder die größte Fläche ist, bleibt "
              "das Thema. Randbereiche werden nur kurz erwähnt.")
    user = ("Roh-Analyse des Vision-Modells (das ist das Bild, das der Nutzer "
            "geschickt hat):\n" + (vision_raw or "").strip()[:4000]
            + "\n\nUrsprüngliche Frage des Nutzers:\n" + (user_text or "").strip()
            + "\n\nFormuliere jetzt direkt deine endgültige, detaillierte "
              "Antwort auf Deutsch.")
    if search_blocks:
        user += "\n\n" + search_blocks
    return [{"role": "system", "content": system},
            {"role": "user", "content": user}]


# Steht GANZ AM ENDE des System-Prompts und überstimmt die Längen- und
# Formatregeln aus AGENTS.md – die Antwort wird sofort vorgelesen.
LIVE_PROMPT = (
    "\n\nGesprächsmodus – verbindlich und vorrangig vor allen Längen- und "
    "Formatregeln oben: Du telefonierst gerade in Echtzeit mit dem Nutzer, "
    "jede Antwort wird sofort laut vorgelesen. Antworte wie in einem echten "
    "Gespräch: natürlich, locker und direkt, meist 1–3 kurze Sätze "
    "(höchstens etwa 60 Wörter), außer der Nutzer bittet ausdrücklich um "
    "mehr. Kein Markdown, keine Listen, keine Überschriften, keine Emojis, "
    "keine Tabellen oder Punktwertungs-Aufzählungen – Bewertungen nur "
    "beiläufig im Satz. Werkzeug-Direktiven nur, wenn der Nutzer ausdrücklich "
    "danach fragt. Die Nutzereingabe stammt aus einer Spracherkennung und "
    "kann Hörfehler enthalten – deute sie sinnvoll statt nachzufragen. "
    "Liegt ein Bild bei, ist es das aktuelle Live-Kamerabild: reagiere direkt "
    "und natürlich gesprochen, höchstens 4 Sätze, und beschreibe nur, was "
    "tatsächlich zu sehen ist. Schreibe KEINEN eigenen Abschnitt "
    "„Sprachnachricht“ – deine ganze Antwort IST bereits die Sprachnachricht.")
# Kleine Modelle halten sich deutlich zuverlässiger an eine Erinnerung direkt
# an der Nutzerfrage als an eine Regel am Ende des System-Prompts.
LIVE_USER_HINT = (
    "\n\n(Live-Gespräch: Antworte jetzt direkt, natürlich gesprochen, in 1–3 "
    "kurzen Sätzen. Kein Abschnitt „Sprachnachricht“, keine Punktwertungen, "
    "keine Bildbeschreibung – es liegt kein Bild bei.)")
LIVE_USER_HINT_IMAGE = (
    "\n\n(Live-Gespräch: Das Bild ist das aktuelle Live-Kamerabild. Reagiere "
    "gesprochen und direkt in höchstens 4 Sätzen und beschreibe nur, was "
    "tatsächlich zu sehen ist. Kein Abschnitt „Sprachnachricht“, keine "
    "Punktwertungs-Aufzählung.)")
# Kleine Modelle hängen an Bildantworten oft noch einen zweiten Block
# „[Sprachnachricht]“ an. Bei Kamera und Live-Gespräch bleibt nur der erste.
RE_SPEECH_SPLIT = re.compile(r"\s*\[?\s*Sprachnachricht\s*\]?\s*:?\s*", re.I)


def drop_speech_section(text):
    parts = RE_SPEECH_SPLIT.split(text or "", maxsplit=1)
    if len(parts) == 1:
        return (text or "").strip()
    head, tail = parts[0].strip(), parts[1].strip()
    return head or tail
LIVE_MAX_TOKENS = 320
# Im Live-Gespräch werden keine Werkzeuge ausgeführt: jede [[...]]-Direktive
# (auch eine am Ende abgeschnittene) fliegt aus Anzeige und Verlauf.
RE_LIVE_ECHO = re.compile(r"\[\[[^\]]*\]\]|\[\[[^\]]*$", re.S)


# ---------------------------------------------------------------- Lokale Spracherkennung
# faster-whisper läuft im vorhandenen venv als Hilfsprozess (stt_worker.py).
# Der Chat-Server selbst braucht kein torch/faster-whisper; er spricht per
# JSON-Zeilen mit dem Worker. Kein Cloud-Dienst, Modelle nur aus dem Cache.
STT_SCRIPT = os.path.join(BASE, "stt_worker.py")
STT_MODELS = ("base", "small")


def _stt_model(cfg=None):
    cfg = cfg if cfg is not None else load_config()
    name = str(cfg.get("stt_local_model") or "base").strip().lower()
    return name if name in STT_MODELS else "base"


def _stt_model_cached(model):
    hubs = []
    if os.environ.get("HF_HOME"):
        hubs.append(os.path.join(os.environ["HF_HOME"], "hub"))
    if os.environ.get("HUGGINGFACE_HUB_CACHE"):
        hubs.append(os.environ["HUGGINGFACE_HUB_CACHE"])
    hubs.append(os.path.expanduser("~/.cache/huggingface/hub"))
    folder = "models--Systran--faster-whisper-" + model
    for hub in hubs:
        snaps = os.path.join(hub, folder, "snapshots")
        if not os.path.isdir(snaps):
            continue
        try:
            for snap in os.listdir(snaps):
                f = os.path.join(snaps, snap, "model.bin")
                if os.path.isfile(f) and os.path.getsize(f) > 1024 * 1024:
                    return True
        except OSError:
            continue
    return False


def _stt_python(cfg=None):
    cfg = cfg if cfg is not None else load_config()
    cands = []
    configured = str(cfg.get("stt_local_python") or "").strip()
    if configured:
        cands.append(os.path.expanduser(configured))
    cands += [
        os.path.join(BASE, ".venv", "bin", "python3"),
        os.path.join(BASE, "venv", "bin", "python3"),
        "/pfad/zu/venv/bin/python3",
    ]
    first = ""
    for path in cands:
        if not (path and os.path.isfile(path) and os.access(path, os.X_OK)):
            continue
        if not first:
            first = path
        if _stt_has_faster_whisper(path):
            return path
    return first


def _stt_has_faster_whisper(py):
    root = os.path.dirname(os.path.dirname(py))
    patterns = (
        os.path.join(root, "lib", "python*", "site-packages", "faster_whisper"),
        os.path.join(root, "Lib", "site-packages", "faster_whisper"),
    )
    return any(glob.glob(pat) for pat in patterns)


def stt_local_available(cfg=None):
    cfg = cfg if cfg is not None else load_config()
    if not _as_bool(cfg.get("stt_local_enabled", True), True):
        return False
    if not os.path.isfile(STT_SCRIPT):
        return False
    py = _stt_python(cfg)
    if not py or not _stt_has_faster_whisper(py):
        return False
    return _stt_model_cached(_stt_model(cfg))


class LocalSTT:
    """Hält den faster-whisper-Worker offen; Anfragen laufen nacheinander."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.seq = 0

    def _log(self, text):
        try:
            with open(os.path.join(DATA, "stt.log"), "a", encoding="utf-8") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + str(text)[:400] + "\n")
        except Exception:
            pass

    def _ensure(self, cfg):
        if self.proc is not None and self.proc.poll() is None:
            return self.proc
        py = _stt_python(cfg)
        if not py or not os.path.isfile(STT_SCRIPT):
            raise RuntimeError("kein lokales Whisper-Python gefunden")
        log = open(os.path.join(DATA, "stt.log"), "ab", buffering=0)
        try:
            env = os.environ.copy()
            env["HF_HUB_OFFLINE"] = "1"
            env["TRANSFORMERS_OFFLINE"] = "1"
            self.proc = subprocess.Popen(
                [py, "-u", STT_SCRIPT],
                cwd=BASE, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=log, text=True, bufsize=1, env=env, close_fds=True)
        finally:
            log.close()
        return self.proc

    def _kill_locked(self):
        proc = self.proc
        self.proc = None
        if proc and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass

    def close(self):
        with self.lock:
            proc = self.proc
            self.proc = None
            if proc and proc.poll() is None:
                try:
                    if proc.stdin:
                        proc.stdin.close()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=1.5)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass

    def transcribe(self, pcm, lang="de", model="base", hotwords="", timeout=30.0):
        if not isinstance(pcm, (bytes, bytearray)) or len(pcm) < 640:
            return {"text": "", "ms": 0, "model": model}
        with self.lock:
            cfg = load_config()
            last_err = "lokale Spracherkennung fehlgeschlagen"
            for attempt in (0, 1):
                try:
                    proc = self._ensure(cfg)
                except Exception as exc:
                    raise RuntimeError(str(exc))
                self.seq += 1
                req_id = self.seq
                req = {"id": req_id,
                       "pcm": base64.b64encode(bytes(pcm)).decode("ascii"),
                       "lang": lang, "model": model, "hotwords": hotwords}
                fatal = False
                try:
                    proc.stdin.write(json.dumps(req) + "\n")
                    proc.stdin.flush()
                except Exception as exc:
                    last_err = "Whisper-Prozess nicht erreichbar: %s" % exc
                    self._kill_locked()
                    continue
                deadline = time.time() + timeout
                line = ""
                try:
                    import select
                    while time.time() < deadline:
                        if proc.poll() is not None:
                            break
                        ready, _, _ = select.select([proc.stdout], [], [], 0.2)
                        if ready:
                            line = proc.stdout.readline()
                            break
                    if not line:
                        raise RuntimeError("Whisper antwortet nicht (Zeitüberschreitung)")
                    res = json.loads(line)
                    if int(res.get("id") or 0) != req_id:
                        raise RuntimeError("Whisper-Antwort passt nicht zur Anfrage")
                    if not res.get("ok"):
                        fatal = True
                        raise RuntimeError(res.get("error") or "Whisper-Fehler")
                    return {"text": str(res.get("text") or "")[:1000],
                            "ms": int(res.get("ms") or 0),
                            "model": res.get("model") or model}
                except Exception as exc:
                    last_err = str(exc)
                    self._log("Fehler: " + last_err)
                    self._kill_locked()
                    if fatal:
                        break
                    continue
            raise RuntimeError(last_err)


_STT_SINGLETON = None
_STT_SINGLETON_LOCK = threading.Lock()


def get_stt():
    global _STT_SINGLETON
    with _STT_SINGLETON_LOCK:
        if _STT_SINGLETON is None:
            _STT_SINGLETON = LocalSTT()
        return _STT_SINGLETON


# ---------------------------------------------------------------- HTTP-Handler
MIME = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8", ".png": "image/png",
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
        ".gif": "image/gif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
        ".ico": "image/x-icon", ".mp3": "audio/mpeg", ".wav": "audio/wav",
        ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".webm": "audio/webm"}


class Handler(BaseHTTPRequestHandler):
    server_version = "KI-Chat/1.0"
    cfg = load_config()

    # ------------------------------------------------ util
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _file(self, relpath):
        full = os.path.normpath(os.path.join(WEB, relpath.lstrip("/")))
        if not full.startswith(os.path.abspath(WEB)) or not os.path.isfile(full):
            self._json({"error": "not found"}, 404)
            return
        ext = os.path.splitext(full)[1]
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _generated(self, fname):
        fname = os.path.basename(urllib.parse.unquote(fname))
        ext = os.path.splitext(fname)[1].lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp") or fname.startswith("."):
            self._json({"error": "Bild nicht gefunden"}, 404)
            return
        full = os.path.join(GENERATED, fname)
        if not os.path.isfile(full):
            self._json({"error": "Bild nicht gefunden"}, 404)
            return
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _audio(self, fname):
        fname = os.path.basename(fname)
        full = os.path.join(AUDIODIR, fname)
        if not os.path.isfile(full):
            self._json({"error": "audio nicht gefunden"}, 404)
            return
        mime = MIME.get(os.path.splitext(fname)[1].lower(), "application/octet-stream")
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _tts_stream(self, query):
        """Live-Gespräch: edge-MP3 stückweise durchreichen, sobald die ersten
        Audiodaten da sind (~1 s statt ~2 s für die fertige Datei).

        Ohne Content-Length; das Verbindungsende markiert das Audioende.
        Scheitert edge vor dem ersten Byte, liefert tts_generate() eine
        fertige Datei (inklusive espeak-ng-Fallback).
        """
        q = urllib.parse.parse_qs(query)
        text = clean_for_speech((q.get("text") or [""])[0])[:900]
        if not text:
            self.send_response(204); self.end_headers(); return
        local_cfg = dict(self.cfg)
        voice_q = (q.get("voice") or [""])[0] or local_cfg.get("live_voice") \
            or local_cfg.get("tts_voice")
        local_cfg["tts_voice"] = normalize_edge_voice(voice_q)
        if q.get("rate"):
            local_cfg["tts_rate"] = q["rate"][0]
        voice = local_cfg["tts_voice"]
        rate = normalize_edge_rate(local_cfg.get("tts_rate"))
        self.close_connection = True
        started = [False]
        try:
            import edge_tts

            async def run():
                comm = edge_tts.Communicate(text, voice=voice, rate=rate)
                async for chunk in comm.stream():
                    data = chunk.get("data") if chunk.get("type") == "audio" else None
                    if not data:
                        continue
                    if not started[0]:
                        self.send_response(200)
                        self.send_header("Content-Type", "audio/mpeg")
                        self.send_header("Cache-Control", "no-store")
                        self.end_headers()
                        started[0] = True
                    self.wfile.write(data)

            asyncio.run(asyncio.wait_for(run(), timeout=30))
            if started[0]:
                return
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            print("[tts-stream] edge Fehler:", e)
            if started[0]:
                return
        fname, _engine = tts_generate(text, local_cfg)
        if fname:
            self._audio(fname)
        else:
            self._json({"error": "Sprachausgabe nicht verfügbar"}, 503)

    # ------------------------------------------------ TTSForFree proxy
    def _t4f_error(self, error):
        if isinstance(error, TTSForFreeError):
            try:
                code = int(error.status or 502)
            except (TypeError, ValueError):
                code = 502
            self._json(error.to_dict(), code)
            return
        print("[ttsforfree] unerwarteter Fehler:", type(error).__name__)
        self._json({"ok": False, "error": "Interner TTSForFree-Fehler.",
                    "code": "internal"}, 500)

    def _t4f_config_json(self):
        cfg = load_config()
        client = ttsforfree_client()
        self._json({
            "ok": True,
            "configured": client.configured,
            "base_url": client.base_url,
            "provider": cfg.get("tts_provider") or "edge",
            "language": cfg.get("ttsforfree_language") or "de-DE",
            "voice": cfg.get("ttsforfree_voice") or "",
            "voice_label": cfg.get("ttsforfree_voice_label") or "",
            "voice_source": cfg.get("ttsforfree_voice_source") or "",
            "voice_selected_at": cfg.get("ttsforfree_voice_selected_at") or "",
            "profile": cfg.get("ttsforfree_default_profile") or "young-german-woman",
            "fallback_edge": bool(cfg.get("ttsforfree_fallback_edge", True)),
            "poll_timeout_sec": int(cfg.get("ttsforfree_poll_timeout_sec", 600)),
        })

    def _t4f_languages_json(self):
        languages = ttsforfree_client().languages()
        self._json({"ok": True, "languages": languages,
                    "count": len(languages)})

    def _t4f_max_length_json(self):
        info = ttsforfree_client().max_length()
        self._json({"ok": True, **info})

    def _t4f_voices_json(self, query):
        q = urllib.parse.parse_qs(query)
        cfg = load_config()
        language = (q.get("lang") or [cfg.get("ttsforfree_language") or "de-DE"])[0]
        voice_type = (q.get("type") or ["singlevoice"])[0]
        if voice_type not in ("singlevoice", "multivoice"):
            raise TTSForFreeError(
                "Ungültiger Stimmentyp.", status=400, code="bad_voice_type"
            )
        voices = ttsforfree_client().voices(language, voice_type)
        self._json({"ok": True, "language": language, "type": voice_type,
                    "voices": voices, "count": len(voices)})

    def _t4f_group_json(self, source):
        client = ttsforfree_client()
        voices = client.favorites() if source == "favorites" else client.custom_voices()
        self._json({"ok": True, "source": source, "voices": voices,
                    "count": len(voices)})

    def _t4f_voice_detail_json(self, query):
        q = urllib.parse.parse_qs(query)
        voice = (q.get("voiceName") or [""])[0].strip()
        if not voice:
            raise TTSForFreeError(
                "voiceName fehlt.", status=400, code="missing_voice"
            )
        client = ttsforfree_client()
        fallback = False
        try:
            detail = client.voice_detail(voice)
        except TTSForFreeError as error:
            # GetVoiceDetail is documented in the developer contract but not
            # present in the current public Swagger.  Fall back to the catalog
            # metadata only for a missing endpoint, never for auth errors.
            if error.status not in (404, 405):
                raise
            cfg = load_config()
            catalog, _ = fetch_voices_for_language(
                client, cfg.get("ttsforfree_language") or "de-DE"
            )
            detail = next((v for v in catalog if v.get("voice") == voice), None)
            if not detail:
                raise
            fallback = True
        self._json({"ok": True, "voice": detail, "detail_fallback": fallback})

    def _t4f_recommend_json(self, data):
        if not isinstance(data, dict):
            data = {}
        cfg = load_config()
        language = str(
            data.get("language") or cfg.get("ttsforfree_language") or "de-DE"
        ).strip() or "de-DE"
        save = bool(data.get("save", True))
        client = ttsforfree_client()
        catalog, resolved_language = fetch_voices_for_language(client, language)
        if not catalog:
            raise TTSForFreeError(
                "Für %s wurden keine Stimmen gefunden." % language,
                status=404,
                code="no_voice",
            )

        warnings = []
        custom = []
        favorites = []
        for fn, target, label in (
            (client.custom_voices, custom, "Eigene Stimmen"),
            (client.favorites, favorites, "Favoriten"),
        ):
            try:
                target.extend(fn())
            except TTSForFreeError as error:
                warnings.append("%s: %s" % (label, safe_tts_error(error)))
            except Exception:
                warnings.append("%s konnten nicht geladen werden." % label)

        merged = merge_voice_sources(catalog, custom, favorites)
        profile = cfg.get("ttsforfree_default_profile") or "young-german-woman"
        pick = pick_default_voice(merged, language=language, profile=profile)
        voice = pick["voice"]

        if save:
            fresh = load_config()
            fresh.update({
                "ttsforfree_voice": voice.get("voice") or "",
                "ttsforfree_voice_label": voice.get("name") or "",
                "ttsforfree_voice_source": voice.get("source") or "",
                "ttsforfree_language": language,
                "ttsforfree_voice_selected_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            })
            save_config(fresh)

        self._json({
            "ok": True,
            "voice": voice,
            "reason": pick.get("reason") or "",
            "score": pick.get("score"),
            "candidates": pick.get("candidates"),
            "language": language,
            "resolved_language": resolved_language,
            "warnings": warnings,
            "saved": save,
        })

    def _t4f_create_json(self, data):
        if not isinstance(data, dict):
            data = {}
        text = str(data.get("text") or "").strip()
        voice = str(data.get("voice") or "").strip()
        if not text:
            raise TTSForFreeError(
                "Bitte einen Text für die Sprachausgabe angeben.",
                status=400,
                code="empty_text",
            )
        client = ttsforfree_client()
        if not voice:
            selected = ensure_default_voice(load_config(), client)
            voice = selected["voice"]

        pitch = data.get("pitch", None)
        if pitch in ("", None):
            pitch = None
        else:
            try:
                pitch = max(-100.0, min(100.0, float(pitch)))
            except (TypeError, ValueError):
                raise TTSForFreeError(
                    "Pitch muss eine Zahl zwischen -100 und 100 sein.",
                    status=400,
                    code="bad_pitch",
                )
        request_id = str(data.get("client_request_id") or "").strip()
        result = ttsforfree_service(client).create_job(
            text, voice, pitch=pitch, client_request_id=request_id
        )
        self._json({"ok": True, "job": result["job"],
                    "deduplicated": bool(result.get("deduplicated"))})

    def _t4f_forget_json(self, data):
        if not isinstance(data, dict):
            data = {}
        request_id = str(data.get("client_request_id") or "").strip()
        if not request_id:
            raise TTSForFreeError(
                "client_request_id fehlt.", status=400, code="missing_request_id"
            )
        removed = ttsforfree_service().ledger.forget(request_id)
        self._json({"ok": True, "removed": bool(removed)})

    def _t4f_job_status_json(self, job_id):
        client = ttsforfree_client()
        job = client.status(int(job_id))
        if job.get("state") == "success":
            remote = job.get("remote_audio_url") or job.get("audio_url")
            if remote:
                try:
                    filename = ttsforfree_audio_cache().ensure(job_id, remote)
                except Exception as error:
                    filename = None
                    job["audio_warning"] = safe_tts_error(error)
                if filename:
                    local_url = "/api/audio/" + filename
                    job["audio_url"] = local_url
                    job["audio_source"] = "local"
                    attach_tts_to_sessions(job_id, audio=local_url,
                                           tts_status="SUCCESS")
                else:
                    job["audio_source"] = "remote"
                    attach_tts_to_sessions(job_id, audio=remote,
                                           tts_status="SUCCESS")
            else:
                attach_tts_to_sessions(job_id, tts_status="SUCCESS")
        elif job.get("state") == "error":
            attach_tts_to_sessions(
                job_id, tts_status="ERROR",
                tts_error=job.get("message") or "TTSForFree-Fehler",
            )
        self._json({"ok": True, "job": job})

    def _t4f_history_json(self, query):
        q = urllib.parse.parse_qs(query)
        job_type = (q.get("jobType") or ["Tts"])[0]
        if job_type not in ("Tts", "Srt"):
            job_type = "Tts"
        try:
            page = max(1, int((q.get("page") or ["1"])[0]))
            page_size = max(1, min(50, int((q.get("pageSize") or ["10"])[0])))
        except (TypeError, ValueError):
            page, page_size = 1, 10
        jobs = ttsforfree_client().history(job_type, page, page_size)
        self._json({"ok": True, "jobs": jobs, "count": len(jobs)})

    def _sse(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

    def sse_event(self, ev):
        if getattr(self, "_client_gone", False):
            raise ClientGone()
        try:
            self.wfile.write(("data: " + json.dumps(ev, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # Stopp/Reload darf die Modellantwort nicht bis max_tokens weiterlaufen lassen.
            self._client_gone = True
            raise ClientGone()

    def _body(self):
        try:
            n = int(self.headers.get("Content-Length", 0) or 0)
            if n <= 0 or n > 12_000_000:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def log_message(self, fmt, *args):
        pass

    # ------------------------------------------------ WebSocket / Terminal
    # Minimaler WebSocket-Server (RFC 6455) + PTY. Nur für das lokale
    # Terminal gedacht; die Oberfläche ist ausschließlich an 127.0.0.1 gebunden.
    def _ws_accept(self):
        if self.headers.get("Upgrade", "").lower() != "websocket":
            self._json({"error": "WebSocket erwartet"}, 400)
            return False
        key = self.headers.get("Sec-WebSocket-Key", "")
        if not key:
            self._json({"error": "Sec-WebSocket-Key fehlt"}, 400)
            return False
        # Schutz gegen Cross-Site-WebSocket-Hijacking: nur eigene Seiten.
        origin = self.headers.get("Origin", "")
        host = self.headers.get("Host", "")
        if origin and host and origin not in ("http://" + host, "https://" + host):
            self._json({"error": "Origin nicht erlaubt"}, 403)
            return False
        accept = base64.b64encode(hashlib.sha1(
            (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        # Bewusst roh als HTTP/1.1 schreiben: BaseHTTPRequestHandler nutzt sonst
        # HTTP/1.0, und Browser lehnen einen 101-Handshake mit HTTP/1.0 ab.
        resp = ("HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Accept: " + accept + "\r\n\r\n")
        try:
            self.wfile.write(resp.encode("ascii"))
            self.wfile.flush()
        except Exception:
            return False
        self.close_connection = True
        return True

    def _ws_recv(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.connection.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("WebSocket geschlossen")
            buf += chunk
        return buf

    def _ws_frame(self):
        b1, b2 = self._ws_recv(2)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        ln = b2 & 0x7F
        if ln == 126:
            ln = struct.unpack("!H", self._ws_recv(2))[0]
        elif ln == 127:
            ln = struct.unpack("!Q", self._ws_recv(8))[0]
        if ln > 2_000_000:
            raise ValueError("WebSocket-Frame zu groß")
        mask = self._ws_recv(4) if masked else b""
        data = self._ws_recv(ln) if ln else b""
        if masked and ln:
            data = bytes(data[i] ^ mask[i % 4] for i in range(ln))
        return opcode, data

    def _ws_send(self, opcode, data):
        n = len(data)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([n])
        elif n < 65536:
            head += bytes([126]) + struct.pack("!H", n)
        else:
            head += bytes([127]) + struct.pack("!Q", n)
        with self._ws_lock:
            self.connection.sendall(head + data)

    def _ws_terminal(self):
        """Interaktive System-Shell über PTY, gestreamt per WebSocket."""
        if not self.cfg.get("terminal_enabled", True):
            self._json({"error": "Terminal ist in den Einstellungen deaktiviert."}, 403)
            return
        if not self._ws_accept():
            return

        shell = str(self.cfg.get("terminal_shell") or os.environ.get("SHELL") or "/bin/bash")
        if not (os.path.isfile(shell) or shutil.which(shell)):
            shell = "/bin/bash"
        cwd = str(self.cfg.get("terminal_cwd") or "").strip()
        if cwd:
            cwd = os.path.expanduser(cwd)
            if not os.path.isabs(cwd):
                cwd = os.path.join(BASE, cwd)
        if not cwd or not os.path.isdir(cwd):
            cwd = BASE

        master, slave = pty.openpty()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env.setdefault("LANG", "de_DE.UTF-8")
        try:
            proc = subprocess.Popen(
                [shell], stdin=slave, stdout=slave, stderr=slave,
                cwd=cwd, env=env, start_new_session=True, close_fds=True)
        except Exception as e:
            os.close(master); os.close(slave)
            self._json({"error": "Shell konnte nicht gestartet werden: %s" % e}, 500)
            return
        os.close(slave)
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ,
                        struct.pack("HHHH", 24, 80, 0, 0))
        except Exception:
            pass

        self._ws_lock = threading.Lock()
        stop = threading.Event()

        def reader():
            try:
                while not stop.is_set():
                    try:
                        data = os.read(master, 65536)
                    except OSError:
                        break
                    if not data:
                        break
                    try:
                        self._ws_send(0x2, data)     # binär = rohe Terminal-Bytes
                    except Exception:
                        break
            finally:
                stop.set()
                try:
                    self._ws_send(0x8, b"")       # Shell beendet -> Client informieren
                except Exception:
                    pass

        th = threading.Thread(target=reader, daemon=True)
        th.start()
        try:
            while not stop.is_set():
                op, data = self._ws_frame()
                if op == 0x8:                        # Close
                    break
                if op == 0x9:                        # Ping
                    self._ws_send(0xA, data)
                    continue
                if op == 0xA:                        # Pong
                    continue
                if op == 0x1:                        # Text: JSON-Steuerung
                    try:
                        msg = json.loads(data.decode("utf-8"))
                    except Exception:
                        msg = None
                    if isinstance(msg, dict) and msg.get("t") == "r":
                        cols = max(2, min(400, int(msg.get("c", 80))))
                        rows = max(2, min(200, int(msg.get("r", 24))))
                        try:
                            fcntl.ioctl(master, termios.TIOCSWINSZ,
                                        struct.pack("HHHH", rows, cols, 0, 0))
                        except Exception:
                            pass
                        continue
                    text = (msg.get("d") if isinstance(msg, dict)
                            and msg.get("t") == "i" else data.decode("utf-8", "replace"))
                    if text:
                        os.write(master, text.encode("utf-8"))
                elif op == 0x2 and data:             # binäre Eingabe
                    os.write(master, data)
        except Exception:
            pass
        finally:
            stop.set()
            try:
                os.killpg(proc.pid, signal.SIGHUP)
            except Exception:
                pass
            try:
                proc.terminate()
            except Exception:
                pass
            try:
                os.close(master)
            except Exception:
                pass
            try:
                th.join(timeout=1.0)
            except Exception:
                pass
            try:
                self._ws_send(0x8, b"")
            except Exception:
                pass

    # ------------------------------------------------ GET
    def do_GET(self):
        path, _, query = self.path.partition("?")
        self.cfg = load_config()

        if path == "/ws/terminal":
            self._ws_terminal(); return

        if path in ("/", "/index.html"):
            self._file("index.html"); return
        if path.startswith("/js/") or path.startswith("/css/") \
                or path.startswith("/vendor/") or path.startswith("/assets/"):
            self._file(path.lstrip("/").replace("..", "")); return

        if path == "/api/health":
            h = ai_health(self.cfg)
            self._json({"online": h["online"], "ready": h["ready"],
                        "model": self.cfg.get("model_name", "")})
            return
        if path == "/api/comfyui/status":
            self._json(comfyui_client.status(self.cfg)); return
        if path == "/api/mcp":
            MCP.configure(self.cfg.get("mcp_servers") or [])
            if MCP.has_untried():
                # asynchron verbinden — sonst blockiert der UI-Aufruf bis zu
                # start_timeout-Sekunden pro Server, während Ports/Daten holen
                import threading
                threading.Thread(target=MCP.ensure_started, daemon=True).start()
            self._json({"servers": MCP.snapshot(),
                        "prompt_active": bool(MCP.tools_prompt())})
            return
        if path == "/api/agents":
            self._json({"agents": self.cfg.get("agents") or []}); return
        if path == "/api/state":
            self._json({
                "config": self.cfg,
                "sessions": list_sessions(),
                "notes": list_notes(file_workspace(self.cfg)),
                "stt_local": stt_local_available(self.cfg),
                "stt_local_model": _stt_model(self.cfg),
            })
            return
        if path == "/api/camera/status":
            self._json(camera_status()); return

        # TTSForFree: the browser only calls these local proxy routes.  The API
        # key never leaves the server process.
        if path == "/api/ttsforfree/config":
            try:
                self._t4f_config_json()
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/languages":
            try:
                self._t4f_languages_json()
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/max-length":
            try:
                self._t4f_max_length_json()
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/voices":
            try:
                self._t4f_voices_json(query)
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/favorites":
            try:
                self._t4f_group_json("favorites")
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/custom-voices":
            try:
                self._t4f_group_json("custom")
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/voice-detail":
            try:
                self._t4f_voice_detail_json(query)
            except Exception as error:
                self._t4f_error(error)
            return
        if path == "/api/ttsforfree/history":
            try:
                self._t4f_history_json(query)
            except Exception as error:
                self._t4f_error(error)
            return
        _t4f_job_match = re.match(r"^/api/ttsforfree/jobs/(\d+)$", path)
        if _t4f_job_match:
            try:
                self._t4f_job_status_json(int(_t4f_job_match.group(1)))
            except Exception as error:
                self._t4f_error(error)
            return

        if path == "/api/sessions":
            self._json({"sessions": list_sessions()}); return
        if path == "/api/session":
            q = urllib.parse.parse_qs(query)
            sess = load_session((q.get("id") or [""])[0])
            self._json(sess if sess else {"error": "nicht gefunden"}, 200 if sess else 404)
            return
        if path == "/api/session/download":
            q = urllib.parse.parse_qs(query)
            sess = load_session((q.get("id") or [""])[0])
            if not sess:
                self._json({"error": "nicht gefunden"}, 404); return
            md = ["# " + sess.get("title", "Chat")]
            for m in sess["messages"]:
                who = "Nacke*Dei" if m["role"] == "assistant" else "Du"
                md.append("\n**%s** (%s):\n%s" % (who, m.get("ts", ""), m.get("text", "")))
            self._dump("chat-" + sess["id"] + ".md", "\n".join(md).encode("utf-8"))
            return
        ws_get = file_workspace(self.cfg)
        if path == "/api/notes":
            self._json({"notes": list_notes(ws_get)}); return
        if path == "/api/notes/download":
            q = urllib.parse.parse_qs(query)
            name = (q.get("name") or [""])[0]
            fp = safe_note_path(name, ws_get)
            if os.path.isfile(fp):
                with open(fp, "rb") as f:
                    self._dump(os.path.basename(fp), f.read())
            else:
                self._json({"error": "nicht gefunden"}, 404)
            return
        if path == "/api/notes/raw":
            # Inline-Ausgabe für die lokale Galerie (kein Download-Header).
            # Nur Rasterbilder: kein HTML/SVG aus der Ablage im Browser ausführen.
            q = urllib.parse.parse_qs(query)
            name = (q.get("name") or [""])[0]
            fp = safe_note_path(name, ws_get)
            ext = os.path.splitext(fp)[1].lower()
            if not os.path.isfile(fp) or ext not in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
                self._json({"error": "nicht gefunden"}, 404); return
            with open(fp, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/api/tts/stream":
            self._tts_stream(query); return
        if path.startswith("/api/audio/"):
            self._audio(path.split("/api/audio/", 1)[1]); return
        if path.startswith("/api/generated/"):
            self._generated(path.split("/api/generated/", 1)[1]); return
        if path == "/favicon.ico":
            self.send_response(204); self.end_headers(); return
        self._json({"error": "unbekannt"}, 404)

    def _dump(self, fname, data):
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Disposition",
                         'attachment; filename="%s"' % re.sub(r"[^\w.-]", "_", fname))
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _stt_answer(self, cfg):
        data = self._body()
        pcm_b64 = data.get("pcm") if isinstance(data, dict) else ""
        if not isinstance(pcm_b64, str) or not pcm_b64:
            self._json({"error": "Keine Audiodaten."}, 400)
            return
        try:
            pcm = base64.b64decode(pcm_b64, validate=True)
        except Exception:
            self._json({"error": "Ungültige Audiodaten."}, 400)
            return
        if len(pcm) > 2_000_000:          # ~62 s – Worker kürzt zusätzlich
            pcm = pcm[:2_000_000]
        model = str(data.get("model") or _stt_model(cfg)).strip().lower()
        if model not in STT_MODELS:
            model = _stt_model(cfg)
        if len(pcm) < 640:
            self._json({"ok": True, "text": "", "ms": 0,
                        "engine": "local-whisper", "model": model})
            return
        if not stt_local_available(cfg):
            self._json({"error": "Lokale Spracherkennung ist nicht konfiguriert "
                                 "(faster-whisper/Modell fehlt)."}, 503)
            return
        lang = str(data.get("lang") or "de")[:12]
        hotwords = str(data.get("hotwords") or "").strip()[:80]
        try:
            res = get_stt().transcribe(pcm, lang=lang, model=model,
                                       hotwords=hotwords)
        except Exception as exc:
            self._json({"error": "Lokale Spracherkennung nicht verfügbar: "
                                 + str(exc)[:180]}, 503)
            return
        self._json({"ok": True, "text": res.get("text", ""),
                    "ms": res.get("ms", 0), "engine": "local-whisper",
                    "model": res.get("model") or model})

    # ------------------------------------------------ POST
    def do_POST(self):
        path = self.path.partition("?")[0]
        self.cfg = load_config()
        import copy
        cfg = copy.deepcopy(self.cfg)

        if path == "/api/agents":
            data = self._body()
            raw = data.get("agents")
            if not isinstance(raw, list):
                self._json({"error": "agents muss eine Liste sein"}, 400); return
            agents = normalize_agents(raw)
            stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
            for agent in agents:
                agent["updated"] = stamp
            cfg["agents"] = agents
            save_config(cfg)
            self._json({"ok": True, "agents": agents}); return

        if path == "/api/config":
            data = self._body()
            allowed = ("voice_enabled", "tts_provider", "tts_voice", "tts_rate",
                       "ttsforfree_language", "ttsforfree_voice",
                       "ttsforfree_voice_label", "ttsforfree_voice_source",
                       "ttsforfree_voice_selected_at", "ttsforfree_pitch",
                       "ttsforfree_fallback_edge", "ttsforfree_poll_timeout_sec",
                       "ttsforfree_default_profile", "persona",
                       "search_default", "search_results", "ctx_messages",
                       "max_tokens", "temperature", "model_name", "use_text_model",
                       "files_workspace", "top_k", "top_p", "repeat_penalty",
                       "disable_thinking", "terminal_enabled", "terminal_cwd",
                       "ai_port", "web_port", "text_port", "ctx", "text_ctx",
                       "soul_file", "agents_file",
                       "cam_auto_interval", "cam_auto_default",
                       "live_camera", "live_autostart", "live_short",
                       "live_bargein", "live_captions", "live_pause_ms",
                       "live_voice",
                       "comfyui_enabled", "comfyui_url", "comfyui_checkpoint",
                       "comfyui_steps", "comfyui_cfg", "comfyui_sampler",
                       "comfyui_scheduler", "comfyui_width", "comfyui_height",
                       "comfyui_negative", "comfyui_timeout", "comfyui_autostart",
                       "comfyui_dir", "comfyui_python",
                       "stt_local_enabled", "stt_local_model", "stt_local_python")
            for k in allowed:
                if k in data:
                    cfg[k] = data[k]

            def _clamp(key, lo, hi, cast):
                """Zahlen begrenzen — schützt die Modelle vor unsinnigen Werten."""
                try:
                    v = cast(cfg.get(key, DEFAULT_CONFIG.get(key)))
                except Exception:
                    v = DEFAULT_CONFIG.get(key)
                cfg[key] = max(lo, min(hi, v))

            _clamp("ctx_messages", 1, 50, int)
            _clamp("search_results", 1, 10, int)
            _clamp("max_tokens", 64, 4096, int)
            _clamp("temperature", 0.0, 2.0, float)
            _clamp("top_k", 1, 128, int)
            _clamp("top_p", 0.05, 1.0, float)
            _clamp("repeat_penalty", 1.0, 2.0, float)
            _clamp("ctx", 512, 32768, int)
            _clamp("text_ctx", 512, 32768, int)
            _clamp("ai_port", 1024, 65535, int)
            _clamp("web_port", 1024, 65535, int)
            _clamp("text_port", 1024, 65535, int)
            _clamp("cam_auto_interval", 10, 300, int)
            _clamp("live_pause_ms", 500, 3000, int)
            _clamp("ttsforfree_poll_timeout_sec", 60, 1800, int)
            _clamp("comfyui_steps", 4, 60, int)
            _clamp("comfyui_cfg", 1.0, 20.0, float)
            _clamp("comfyui_width", 256, 2048, int)
            _clamp("comfyui_height", 256, 2048, int)
            _clamp("comfyui_timeout", 30, 900, int)
            try:
                cfg["comfyui_url"] = comfyui_client.normalize_base_url(
                    cfg.get("comfyui_url"))
            except Exception:
                cfg["comfyui_url"] = DEFAULT_CONFIG["comfyui_url"]
            for _bk in ("comfyui_enabled", "comfyui_autostart", "stt_local_enabled"):
                cfg[_bk] = _as_bool(cfg.get(_bk), bool(DEFAULT_CONFIG.get(_bk)))
            _sm = str(cfg.get("stt_local_model") or "base").strip().lower()
            cfg["stt_local_model"] = _sm if _sm in STT_MODELS else "base"
            if isinstance(cfg.get("stt_local_python"), str):
                cfg["stt_local_python"] = cfg["stt_local_python"].strip()[:300]
            for _sk in ("comfyui_checkpoint", "comfyui_sampler",
                        "comfyui_scheduler", "comfyui_negative",
                        "comfyui_dir", "comfyui_python"):
                if isinstance(cfg.get(_sk), str):
                    cfg[_sk] = cfg[_sk].strip()[:300]
            provider = str(cfg.get("tts_provider") or "").strip().lower()
            cfg["tts_provider"] = provider if provider in ("ttsforfree", "edge") else "edge"
            # Niemals einen ungültigen Voice-Namen oder eine kaputte Rate
            # speichern — das war die Ursache für die stumme Zarla-Stimme.
            cfg["tts_voice"] = normalize_edge_voice(cfg.get("tts_voice"))
            cfg["tts_rate"] = normalize_edge_rate(cfg.get("tts_rate"))
            cfg["voice_enabled"] = _as_bool(cfg.get("voice_enabled"), True)
            for _bk in ("cam_auto_default", "live_camera", "live_autostart",
                        "live_short", "live_bargein", "live_captions"):
                cfg[_bk] = _as_bool(cfg.get(_bk), bool(DEFAULT_CONFIG.get(_bk)))
            cfg["live_voice"] = (normalize_edge_voice(cfg.get("live_voice"))
                                 if str(cfg.get("live_voice") or "").strip() else "")
            if cfg.get("ttsforfree_default_profile") not in ("young-german-woman",):
                cfg["ttsforfree_default_profile"] = "young-german-woman"
            for _sk, _max in (
                ("ttsforfree_language", 40),
                ("ttsforfree_voice", 4096),
                ("ttsforfree_voice_label", 200),
                ("ttsforfree_voice_source", 40),
                ("ttsforfree_voice_selected_at", 40),
            ):
                value = cfg.get(_sk)
                cfg[_sk] = value.strip()[:_max] if isinstance(value, str) else ""
            _pitch = cfg.get("ttsforfree_pitch")
            if _pitch in ("", None):
                cfg["ttsforfree_pitch"] = None
            else:
                try:
                    cfg["ttsforfree_pitch"] = max(-100.0, min(100.0, float(_pitch)))
                except (TypeError, ValueError):
                    cfg["ttsforfree_pitch"] = None
            if isinstance(cfg.get("ttsforfree_fallback_edge"), str):
                cfg["ttsforfree_fallback_edge"] = cfg["ttsforfree_fallback_edge"].strip().lower() \
                    not in ("0", "false", "no", "off", "")
            else:
                cfg["ttsforfree_fallback_edge"] = bool(
                    cfg.get("ttsforfree_fallback_edge", True))
            for _sk in ("files_workspace", "soul_file", "agents_file",
                        "model_name", "persona", "terminal_cwd"):
                if isinstance(cfg.get(_sk), str):
                    cfg[_sk] = cfg[_sk].strip()
            if isinstance(cfg.get("terminal_enabled"), str):
                cfg["terminal_enabled"] = cfg["terminal_enabled"].strip().lower() \
                    not in ("0", "false", "no", "off", "")
            else:
                cfg["terminal_enabled"] = bool(cfg.get("terminal_enabled", True))
            save_config(cfg)
            self._json({"ok": True, "config": cfg}); return

        if path == "/api/mcp":
            # Server-Liste speichern: {"servers": [{name, command|url, ...}]}
            data = self._body()
            servers = data.get("servers")
            if not isinstance(servers, list):
                self._json({"error": "servers muss eine Liste sein"}, 400); return
            ok_entries = []
            for e in servers:
                if not isinstance(e, dict) or not e.get("name"):
                    continue
                if not (e.get("command") or e.get("url")):
                    continue
                ok_entries.append(e)
            cfg["mcp_servers"] = ok_entries
            save_config(cfg)
            MCP.configure(ok_entries)
            import threading
            threading.Thread(target=MCP.reconnect_all, daemon=True).start()
            self._json({"ok": True, "servers": MCP.snapshot()}); return

        if path == "/api/mcp/connect":
            data = self._body()
            name = str(data.get("name") or "")
            tools, err = MCP.connect(name, force=True)
            self._json({"ok": not err, "error": err,
                        "tools": [{"name": t["name"],
                                   "description": t.get("description", "")[:140]}
                                  for t in tools],
                        "servers": MCP.snapshot()}); return

        if path == "/api/mcp/call":
            data = self._body()
            tool = str(data.get("tool") or "")
            text, is_err = mcp_client.call_named(tool, data.get("args") or {})
            self._json({"text": text, "isError": is_err}); return

        if path == "/api/session/new":
            data = self._body()
            sess = new_session()
            agent = agent_by_id(cfg, data.get("agent_id"))
            if agent:
                sess["agent_id"] = agent["id"]
                save_session(sess)
            cfg["last_session"] = sess["id"]; save_config(cfg)
            self._json({"ok": True, "session": sess,
                        "sessions": list_sessions()}); return

        if path == "/api/session/load":
            data = self._body()
            sess = load_session(data.get("id", ""))
            if not sess:
                self._json({"error": "Sitzung nicht gefunden"}, 404); return
            cfg["last_session"] = sess["id"]; save_config(cfg)
            self._json({"ok": True, "session": sess}); return

        if path == "/api/session/agent":
            data = self._body()
            sess = load_session(data.get("id", ""))
            if not sess:
                self._json({"error": "Sitzung nicht gefunden"}, 404); return
            agent = agent_by_id(cfg, data.get("agent_id"))
            if agent:
                sess["agent_id"] = agent["id"]
            else:
                sess.pop("agent_id", None)
            save_session(sess)
            self._json({"ok": True, "agent_id": sess.get("agent_id")}); return

        if path == "/api/session/rename":
            data = self._body()
            sess = load_session(data.get("id", ""))
            if not sess:
                self._json({"error": "Sitzung nicht gefunden"}, 404); return
            sess["title"] = str(data.get("title", ""))[:120] or sess["title"]
            save_session(sess)
            self._json({"ok": True, "sessions": list_sessions()}); return

        if path == "/api/session/delete":
            data = self._body()
            fp = session_file(data.get("id", ""))
            if os.path.isfile(fp):
                os.remove(fp)
            if cfg.get("last_session") == data.get("id"):
                cfg["last_session"] = None
                save_config(cfg)
            self._json({"ok": True, "sessions": list_sessions()}); return

        if path in ("/api/session/message/edit", "/api/session/message/delete",
                    "/api/session/message/branch", "/api/session/message/tts"):
            data = self._body()
            sess = load_session(data.get("id", ""))
            if not sess:
                self._json({"ok": False, "error": "Sitzung nicht gefunden."}, 404); return
            if path == "/api/session/message/branch":
                try:
                    new_sess = branch_session(sess, data.get("index"))
                except ValueError as error:
                    self._json({"ok": False, "error": str(error)}, 400); return
                cfg["last_session"] = new_sess["id"]; save_config(cfg)
                self._json({"ok": True, "session": new_sess,
                            "sessions": list_sessions()}); return
            if path == "/api/session/message/edit":
                try:
                    idx = _message_index(sess, data.get("index"))
                    edit_session_message(sess, idx, data.get("text"))
                except ValueError as error:
                    self._json({"ok": False, "error": str(error)}, 400); return
                save_session(sess)
                self._json({"ok": True, "index": idx,
                            "message": sess["messages"][idx],
                            "title": sess.get("title"),
                            "sessions": list_sessions()}); return
            if path == "/api/session/message/delete":
                try:
                    idx = _message_index(sess, data.get("index"))
                    removed = delete_session_message(sess, idx)
                except ValueError as error:
                    self._json({"ok": False, "error": str(error)}, 400); return
                save_session(sess)
                self._json({"ok": True, "removed": removed,
                            "title": sess.get("title"),
                            "sessions": list_sessions()}); return
            try:
                info = message_tts(sess, data.get("index"), cfg)
            except ValueError as error:
                self._json({"ok": False, "error": str(error)}, 400); return
            except Exception as error:
                print("[message-tts] Fehler:", error)
                self._json({"ok": False, "error": str(error)}, 503); return
            if not info.get("cached"):
                save_session(sess)
            self._json({"ok": True, "audio": info["audio"],
                        "engine": info.get("engine"),
                        "provider": info.get("provider"),
                        "cached": bool(info.get("cached"))}); return

        if path == "/api/notes/delete":
            data = self._body()
            ws_del = file_workspace(cfg)
            fp = safe_note_path(data.get("name", ""), ws_del)
            if os.path.isfile(fp):
                os.remove(fp)
            self._json({"ok": True, "notes": list_notes(ws_del)}); return

        if path == "/api/camera/start":
            self._json(start_iriun()); return
        if path == "/api/camera/stop":
            self._json(stop_iriun()); return

        if path == "/api/files/move":
            data = self._body()
            ws_mv = file_workspace(cfg)
            info, err = move_file(str(data.get("from") or ""),
                                  str(data.get("to") or ""), ws_mv)
            if err:
                self._json({"ok": False, "error": err}, 400); return
            self._json({"ok": True, "move": info,
                        "notes": list_notes(ws_mv)}); return

        if path == "/api/ttsforfree/jobs/forget":
            try:
                self._t4f_forget_json(self._body())
            except Exception as error:
                self._t4f_error(error)
            return

        if path == "/api/ttsforfree/jobs":
            try:
                self._t4f_create_json(self._body())
            except Exception as error:
                self._t4f_error(error)
            return

        if path == "/api/ttsforfree/recommend":
            try:
                self._t4f_recommend_json(self._body())
            except Exception as error:
                self._t4f_error(error)
            return

        if path == "/api/tts":
            data = self._body()
            text = clean_for_speech(data.get("text", ""))
            local_cfg = dict(cfg)
            if data.get("voice") is not None:
                local_cfg["tts_voice"] = data.get("voice")
            if data.get("rate") is not None:
                local_cfg["tts_rate"] = data.get("rate")
            voice = normalize_edge_voice(local_cfg.get("tts_voice"))
            rate = normalize_edge_rate(local_cfg.get("tts_rate"))
            fname, engine = tts_generate(text, local_cfg)
            if fname:
                self._json({"audio": "/api/audio/" + fname, "engine": engine,
                            "voice": voice, "rate": rate})
            else:
                self._json({"fallback": True, "voice": voice, "rate": rate})
            return

        if path == "/shutdown":
            self._json({"ok": True, "msg": "KI-Modell und Chat-Server werden beendet."})
            import threading
            def bye():
                try:
                    MCP.shutdown_all()      # MCP-Unterprozesse sauber beenden
                except Exception:
                    pass
                try:
                    get_stt().close()       # lokalen Whisper-Worker beenden
                except Exception:
                    pass
                # ngrok-Tunnel ebenfalls schließen, damit keine tote Adresse bleibt.
                try:
                    tunnel = os.path.join(BASE, "tunnel.sh")
                    if os.path.exists(tunnel):
                        subprocess.run([tunnel, "stop", "--quiet"], timeout=6,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except Exception:
                    pass
                subprocess.run(["pkill", "-f", "llama-server"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                subprocess.run(["pkill", "-f", "llamafile --server -m"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                subprocess.run(["pkill", "-f", "KI-Chat/server.py"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                os._exit(0)
            threading.Timer(1.2, bye).start()
            return

        if path == "/api/stt":
            self._stt_answer(cfg)
            return

        if path == "/api/chat":
            self._chat(data=self._body())
            return

        self._json({"error": "unbekannt"}, 404)

    # ------------------------------------------------ Chat Streaming
    def _chat(self, data):
        if not isinstance(data, dict):
            print("[chat] unerwarteter Body-Typ:", type(data).__name__,
                  str(data)[:150])
            data = {}
        text = str(data.get("text", "")).strip()
        images = [normalize_image(u) for u in (data.get("images") or [])][:4]
        use_search_flag = bool(data.get("search", bool(self.cfg.get("search_default", False))))
        live = _as_bool(data.get("live"), False)
        camera = _as_bool(data.get("camera"), False) or text.lower().startswith("live-kamera")
        video_b64 = None
        video_frames = 0
        raw_frames = data.get("video_frames") if isinstance(data.get("video_frames"), list) else []
        if (live or camera) and len(raw_frames) >= 2:
            clip = encode_live_clip(raw_frames)
            if clip:
                video_b64 = base64.b64encode(clip).decode("ascii")
                video_frames = min(LIVE_CLIP_MAX, len(raw_frames))
                if not images:
                    images = [normalize_image(raw_frames[-1], max_edge=480, quality=70)]
                print("[live-video] Clip %d Frames, %d Bytes" % (video_frames, len(clip)))
            elif not images:
                images = [normalize_image(raw_frames[-1])]
        n_images = len(images) or (1 if video_b64 else 0)
        # Live-Gespräch: Der Browser spricht satzweise selbst (/api/tts/stream),
        # deshalb hier keine zweite Sprachausgabe und ein knapperes Budget.
        live_tokens = None
        if live:
            live_tokens = min(int(self.cfg.get("max_tokens", 1024) or 1024),
                              LIVE_MAX_TOKENS)
        if camera:
            live_tokens = min(live_tokens or 120, 120)

        # Sitzung laden/neu
        sess = load_session(data.get("session_id", "")) or new_session()
        cfg_of_s = self.cfg
        # Referenzbilder erlauben: „erstelle mir ein Bild mit dieser Frau“ ist
        # ebenfalls ein Bildauftrag (die angehängten Bilder sind nur Vorlage).
        # Kurze Folgeaufträge („noch eins“) zählen, wenn die Sitzung schon ein
        # erzeugtes Bild oder ein Referenzbild enthält.
        has_prev_image = bool(images) or bool(last_image_prompt(sess)) or any(
            msg.get("role") == "assistant" and msg.get("images")
            for msg in (sess.get("messages") or []))
        want_image = (bool(text) and not live and not camera
                      and bool(cfg_of_s.get("comfyui_enabled", True))
                      and comfyui_client.looks_like_image_request(
                          text, context=has_prev_image))
        image_ref_prompt = last_image_prompt(sess) if want_image else ""
        # Agent gilt pro Unterhaltung. Ein explizit mitgesendeter Wert (auch
        # null = abwählen) gewinnt; ohne Feld bleibt der Agent der Sitzung.
        if "agent_id" in data:
            agent = agent_by_id(cfg_of_s, data.get("agent_id"))
            if agent:
                sess["agent_id"] = agent["id"]
            else:
                sess.pop("agent_id", None)
        else:
            agent = agent_by_id(cfg_of_s, sess.get("agent_id"))
        sess["title"] = pick_title(sess, text)

        user_msg = {"role": "user", "text": text,
                    "ts": time.strftime("%H:%M"), "images": images[:4] if images else None}
        sess["messages"].append(user_msg)
        save_session(sess)
        cfg_of_s["last_session"] = sess["id"]; save_config(cfg_of_s)

        self._sse()
        self.sse_event({"type": "meta", "session": sess["id"], "title": sess["title"],
                        "agent_id": agent["id"] if agent else None,
                        "agent": ({"id": agent["id"], "name": agent["name"],
                                   "emoji": agent["emoji"]} if agent else None)})

        kept_text = ""   # was der Nutzer sah (Robustheit bei Abbruch)
        saved_reply = False
        pending_writes = []   # [[SCHREIBE]]-Blöcke aus allen Runden
        pending_fileops = []  # [[VERSCHIEBE]]/[[LOESCHE]]-Aktionen aus allen Runden
        generated = []        # lokal mit ComfyUI erzeugte Bilder (Metadaten)
        image_errors = []     # ComfyUI-Fehler dieser Anfrage
        try:
            # ---------------- Websuche vor dem Aufruf (UI-Schalter)
            search_info = None
            # Bildaufträge brauchen keine Vorab-Websuche (search_default ist an);
            # Suchergebnisse würden nur den Kontext füllen und Zeit kosten.
            if use_search_flag and text and not want_image:
                self.sse_event({"type": "status", "msg": "🔎 Websuche läuft …"})
                try:
                    res = web_search(text, int(cfg_of_s.get("search_results", 5)))
                    search_info = format_search(res)
                    self.sse_event({"type": "sources", "items": res})
                except Exception as e:
                    search_info = "(Websuche fehlgeschlagen: %s — antworte trotzdem.)" % e

            # ---------------- Antwort-Loop (bis 3 Runden, Werkzeug-Anweisungen)
            # Routing: Nur-Text -> llama-3.1 (Text-Bot, Port text_port), mit
            # Bild -> LLaVA/GPU. Fällt bei Ausfall aufs Vision-Modell zurück.
            mcp_servers = agent_mcp_servers(cfg_of_s, agent)
            MCP.configure(mcp_servers)
            if not n_images and not live and MCP.has_untried():
                import threading
                threading.Thread(target=MCP.ensure_started, daemon=True).start()
            messages = build_messages(sess, text, [] if video_b64 else images,
                                      cfg_of_s, search_info,
                                      agent=agent, mcp_servers=mcp_servers,
                                      tools=not live, camera=camera,
                                      video_b64=video_b64, video_frames=video_frames,
                                      want_image=want_image,
                                      reference_prompt=image_ref_prompt or None)
            live_prompt = (LIVE_PROMPT if live and _as_bool(
                cfg_of_s.get("live_short"), True) else "")
            if live_prompt:
                messages[0]["content"] += live_prompt
                hint = LIVE_USER_HINT_IMAGE if n_images else LIVE_USER_HINT
                last = messages[-1]
                if isinstance(last.get("content"), list):
                    for part in last["content"]:
                        if part.get("type") == "text":
                            part["text"] += hint
                            break
                else:
                    last["content"] = str(last.get("content") or "") + hint
            final_text = ""
            mcp_called = set()          # MCP-Direktiven dieser Anfrage (Dedupe)
            candidates = []
            if not n_images and text_model_online(cfg_of_s):
                candidates.append(int(cfg_of_s.get("text_port", 8081) or 8081))
            candidates.append(int(cfg_of_s.get("ai_port", 8080) or 8080))

            # Zwei-Kerzen-Architektur bei Bildern: LLaVA (Vision, Port 8080)
            # liefert eine Roh-Analyse, Gemma-4 (Text, Port 8081) formuliert
            # daraus die endgültige deutsche Antwort. Bei jedem Fehler läuft
            # darunter die alte Route (nur Vision) als Fallback weiter.
            refined_done = False
            # Im Live-Gespräch zählt die Reaktionszeit: Das multimodale Modell
            # antwortet direkt, ohne Roh-Analyse + Verfeinerung in zwei Läufen.
            if (n_images and text_model_online(cfg_of_s) and not live
                    and not want_image):
                try:
                    self.sse_event({"type": "status",
                                    "msg": "🔍 Bild wird analysiert (Vision) …"})
                    vision_raw = ai_call(
                        cfg_of_s, build_vision_messages(text, images),
                        port=int(cfg_of_s.get("ai_port", 8080) or 8080),
                        max_tokens=700, temperature=0.2)
                    if vision_raw:
                        self.sse_event({"type": "status",
                                        "msg": "✍️ Verfeinere & übersetze die Beschreibung …"})
                        refine_msgs = build_refine_messages(
                            cfg_of_s, vision_raw, text, search_info, agent=agent)
                        refine_text = ""
                        think_seen = [False]

                        def _on_think(_chunk):
                            if not think_seen[0]:
                                think_seen[0] = True
                                self.sse_event({"type": "status",
                                                "msg": "🧠 NackeDei denkt nach …"})

                        for piece in ai_sse_stream(
                                cfg_of_s, refine_msgs,
                                port=int(cfg_of_s.get("text_port", 8081) or 8081),
                                max_tokens=900, on_reasoning=_on_think):
                            if not refine_text:        # erste Daten -> Status löschen
                                self.sse_event({"type": "status", "msg": ""})
                            refine_text += piece
                            if repetition_trim(refine_text) != refine_text:
                                refine_text = repetition_trim(refine_text)
                                kept_text = refine_text
                                self.sse_event({"type": "status",
                                                "msg": "Wiederholung erkannt – Antwort beendet."})
                                break
                            kept_text = refine_text
                            self.sse_event({"type": "delta", "text": piece})
                        refined = refine_text.strip() or vision_raw
                        final_text = refined
                        kept_text = refined
                        for blk in extract_write_directives(refine_text):
                            if blk not in pending_writes:
                                pending_writes.append(blk)
                        collect_file_ops(refine_text, pending_fileops)
                        refined_done = True
                except Exception as e:
                    print("[chat] Bild-Refine fehlgeschlagen, nutze Fallback:", e)

            for round_no in range(0 if refined_done else 4):
                stream_text = ""
                last_err = None
                think_seen = [False]

                def _on_think(_chunk, _seen=think_seen):
                    if not _seen[0]:
                        _seen[0] = True
                        self.sse_event({"type": "status",
                                        "msg": "🧠 Denkprozess läuft … (bei CPU-Modellen kann das dauern)"})

                for port in candidates:
                    try:
                        for piece in ai_sse_stream(
                                cfg_of_s, messages, port=port,
                                max_tokens=(live_tokens or (700 if n_images else None)),
                                on_reasoning=_on_think):
                            stream_text += piece
                            if repetition_trim(stream_text) != stream_text:
                                stream_text = repetition_trim(stream_text)
                                kept_text = stream_text
                                self.sse_event({"type": "status",
                                                "msg": "Wiederholung erkannt – Antwort beendet."})
                                break
                            kept_text = stream_text
                            self.sse_event({"type": "delta", "text": piece})
                    except urllib.error.HTTPError as e:
                        body = ""
                        try:
                            body = e.read(400).decode("utf-8", "replace")[:400]
                        except Exception:
                            pass
                        self.sse_event({"type": "error",
                                        "msg": "KI-Server antwortete mit HTTP %s: %s" % (e.code, body or e.reason)})
                        last_err = "http"
                        break
                    except (ConnectionError, urllib.error.URLError) as e:
                        last_err = "conn " + str(e)
                        continue          # nächste Quelle probieren
                    except Exception as e:
                        last_err = "err"
                        self.sse_event({"type": "error", "msg": "KI-Fehler: %s" % e})
                        break
                    break
                if last_err in ("http", "err"):
                    break
                if not stream_text and last_err:
                    self.sse_event({"type": "error",
                                    "msg": "KI-Server nicht erreichbar (Ports %s). Bitte zuerst start.sh ausführen." % "/".join(str(c) for c in candidates)})
                    break

                final_text = stream_text
                kept_text = stream_text
                if live:
                    break

                # [[SCHREIBE]]-Blöcke dieser Runde merken (auch wenn eine
                # spätere Runde den Text ersetzt — Inhalt geht nicht verloren)
                for blk in extract_write_directives(stream_text):
                    if blk not in pending_writes:
                        pending_writes.append(blk)
                collect_file_ops(stream_text, pending_fileops)

                # Werkzeug-Anweisung gesehen? -> ausführen und erneut fragen.
                # MCP-Auswahl des Agenten erneut setzen: /api/mcp kann sie
                # parallel auf die volle Liste zurückgesetzt haben.
                MCP.configure(mcp_servers)
                tool_reply, next_directive = run_directive(
                    stream_text, cfg_of_s, self, mcp_called, generated, image_errors)
                if not next_directive:
                    break
                messages.append({"role": "assistant", "content": stream_text})
                tail = ("Alle nötigen Werkzeug-Aufrufe sind erledigt — rufe "
                        "KEINE Werkzeuge mehr auf, schreibe jetzt die "
                        "endgültige Antwort.")
                if tool_reply.startswith("MCP-ERGEBNIS"):
                    tail = ("Verwende die konkreten Fakten aus dem "
                            "MCP-ERGEBNIS wörtlich in deiner Antwort (Daten, "
                            "Zahlen, Inhalte). Alle Werkzeug-Aufrufe sind "
                            "erledigt — rufe KEINE mehr auf, schreibe jetzt "
                            "die endgültige Antwort.")
                messages.append({"role": "user",
                                 "content": "WERKZEUGE-ERGEBNIS:\n" + tool_reply
                                 + "\n\nNutze die Ergebnisse für eine "
                                   "vollständige, endgültige Antwort. " + tail})

            # Fallback: Der Nutzer hat ausdrücklich ein Bild verlangt, aber das
            # kleine Modell hat keine [[BILD]]-Direktive ausgegeben → lokal
            # deterministisch über ComfyUI erzeugen, statt den Wunsch zu verlieren.
            if want_image and not generated and not image_errors:
                try:
                    _sse_status_safe(self, "🎨 Bildauftrag erkannt – ComfyUI wird vorbereitet …")
                    ref = image_ref_prompt
                    if not ref and images:
                        # Kein früherer Prompt, aber Referenzbild angehängt:
                        # kurze englische Beschreibung als Prompt-Vorlage holen.
                        ref = describe_reference_image(cfg_of_s, images)
                    img_prompt = build_image_prompt(
                        cfg_of_s, text, reference_prompt=ref or None)
                    meta = comfyui_client.generate_txt2img(
                        cfg_of_s, img_prompt,
                        on_status=lambda msg: _sse_status_safe(self, msg),
                        out_dir=GENERATED)
                    generated.append(meta)
                    kept_text = "🎨 Dein Bild ist fertig – lokal mit ComfyUI generiert."
                    final_text = kept_text
                    _sse_status_safe(self, "")
                except Exception as error:
                    image_errors.append(str(error))
                    kept_text = ("⚠ Bildgenerierung mit ComfyUI fehlgeschlagen: %s"
                                 % str(error)[:300])
                    final_text = kept_text
                    _sse_status_safe(self, "")

            # Nur Bildantworten: Falls die KI auf Englisch antwortete,
            #Feedback vom Textmodell (Port 8081) ins Deutsche übertragen.
            if n_images and kept_text and "SCHREIBE" not in kept_text \
                    and not looks_german(kept_text):
                self.sse_event({"type": "status",
                                "msg": "🌐 Übersetze Antwort ins Deutsche …"})
                de = translate_to_german(kept_text, cfg_of_s)
                if de:
                    kept_text = de

            if live and kept_text:
                kept_text = RE_LIVE_ECHO.sub("", kept_text).strip()
            if (live or camera) and kept_text:
                kept_text = drop_speech_section(kept_text)

            # ---------------- Datei-Aktionen (aus allen Runden gesammelt)
            ws_final = file_workspace(cfg_of_s)
            execute_write_directives(pending_writes, self.sse_event, ws_final)
            execute_file_ops(pending_fileops, ws_final, self.sse_event)
            display = kept_text
            if RE_WRITE.search(display):
                display = RE_WRITE.sub("\n💾 *Notiz gespeichert (siehe Badge).*\n", display)
            if RE_WRITE_BROKEN.search(display):
                display = RE_WRITE_BROKEN.sub("\n💾 *Notiz gespeichert (siehe Badge).*\n", display)
            if pending_writes and re.search(r"\[\[\s*SCHREIBE", display, re.IGNORECASE):
                # Lockerer Block (End-Tag fehlte) — Rest mit Badge ersetzen
                display = RE_WRITE_TAIL.sub("\n💾 *Notiz gespeichert (siehe Badge).*\n", display)
            # Übrig gebliebene Werkzeug-Direktiven nicht im Chat anzeigen
            display = RE_MOVE.sub("\n📁 *Datei verschoben (siehe Badge).*\n", display)
            display = RE_DELETE.sub("\n🗑 *Datei gelöscht (siehe Badge).*\n", display)
            display = RE_MCP_STRIP.sub("", display)
            display = RE_IMAGE.sub("", display)
            display = RE_SEARCH.sub("", display)
            display = RE_READ.sub("", display)
            if generated and not display.strip():
                display = "🎨 Dein Bild ist fertig – lokal mit ComfyUI generiert."
            if image_errors and not generated:
                warn = ("⚠ Bildgenerierung mit ComfyUI fehlgeschlagen: %s"
                        % image_errors[-1][:300])
                if "Bildgenerierung mit ComfyUI fehlgeschlagen" not in display:
                    display = (display + "\n\n" + warn).strip()
            display = display.strip()

            # ---------------- Fertig! (Stimme zuerst erzeugen -> im Chat speichern)
            audio = None
            engine = None
            tts_job = None
            tts_provider = None
            tts_error = None
            tts_warning = None
            if cfg_of_s.get("voice_enabled", True) and kept_text and not live:
                speech_text = clean_for_speech(kept_text)
                provider = str(cfg_of_s.get("tts_provider") or "edge").lower()
                if not speech_text:
                    tts_warning = "Die Antwort enthielt keinen vorlesbaren Text."
                elif provider == "ttsforfree" and not ttsforfree_client().configured:
                    # No key: do not pretend a cloud job is being created.
                    tts_provider = "ttsforfree"
                    if cfg_of_s.get("ttsforfree_fallback_edge", True):
                        self.sse_event({"type": "status",
                                        "msg": "🎙 Cloud nicht konfiguriert – kostenlose edge-Stimme …"})
                        audio, engine = tts_generate(speech_text, cfg_of_s)
                        if audio:
                            tts_provider = engine or "edge"
                            tts_warning = ("TTSForFree ist nicht konfiguriert – "
                                           "die kostenlose edge-Stimme wurde verwendet.")
                        else:
                            tts_error = ("TTSForFree ist nicht konfiguriert und auch die "
                                         "kostenlose edge-Stimme konnte nicht erzeugt werden. "
                                         "Bitte Internetverbindung prüfen.")
                    else:
                        tts_error = ("TTSForFree ist nicht konfiguriert "
                                     "(TTSFORFREE_API_KEY fehlt).")
                elif provider == "ttsforfree":
                    tts_provider = "ttsforfree"
                    self.sse_event({"type": "status",
                                    "msg": "🎙 Cloud-Stimme wird beauftragt …"})
                    try:
                        result = create_chat_tts_job(
                            speech_text, cfg_of_s, sess["id"],
                            len(sess["messages"]))
                        tts_job = result["job"].get("id")
                    except Exception as error:
                        tts_error = safe_tts_error(error)
                        print("[ttsforfree] Chat-Auftrag fehlgeschlagen:", tts_error)
                        if cfg_of_s.get("ttsforfree_fallback_edge", True):
                            self.sse_event({
                                "type": "status",
                                "msg": "🎙 Cloud nicht verfügbar – kostenlose edge-Stimme …",
                            })
                            audio, engine = tts_generate(speech_text, cfg_of_s)
                            if audio:
                                tts_provider = engine or "edge"
                                tts_warning = ("Cloud-Stimme nicht verfügbar – "
                                               "die kostenlose edge-Stimme wurde verwendet.")
                            else:
                                tts_error += (" – auch die kostenlose edge-Stimme "
                                              "konnte nicht erzeugt werden.")
                else:
                    tts_provider = "edge"
                    self.sse_event({"type": "status",
                                    "msg": "🎙 Kostenlose Stimme wird generiert …"})
                    audio, engine = tts_generate(speech_text, cfg_of_s)
                    if audio:
                        tts_provider = engine or "edge"
                    else:
                        tts_error = ("Die kostenlose Sprachausgabe ist fehlgeschlagen. "
                                     "Bitte Internetverbindung prüfen "
                                     "(offline: espeak-ng installieren).")

            reply_msg = {
                "role": "assistant", "text": display,
                "ts": time.strftime("%H:%M"),
                "raw": kept_text,
                "audio": ("/api/audio/" + audio) if audio else None,
                "tts_job": tts_job,
                "tts_provider": tts_provider,
                "tts_status": "PENDING" if tts_job else None,
                "tts_error": (tts_error if (tts_error and not audio) else None),
                "tts_warning": tts_warning,
            }
            if generated:
                reply_msg["images"] = [g["url"] for g in generated]
                reply_msg["image_meta"] = [
                    {k: g.get(k) for k in ("prompt", "seed", "width", "height",
                                           "checkpoint", "elapsed", "created")}
                    for g in generated
                ]
            sess["messages"].append(reply_msg)
            save_session(sess)
            saved_reply = True
            done_event = {
                "type": "done", "text": display,
                "audio": ("/api/audio/" + audio if audio else None),
                "engine": engine,
                "tts_job": tts_job,
                "tts_provider": tts_provider,
                "tts_error": (tts_error if (tts_error and not audio) else None),
                "tts_warning": tts_warning,
                "session": {"id": sess["id"], "title": sess["title"],
                            "agent_id": sess.get("agent_id")},
            }
            if generated:
                done_event["images"] = [g["url"] for g in generated]
            self.sse_event(done_event)
            # Einmalige Chat-Antwort: Verbindung nach dem Abschluss schließen,
            # damit Clients (curl, Skripte) nicht auf ein EOF warten müssen.
            self.close_connection = True
        except (BrokenPipeError, ClientGone):
            # Nutzer hat gestoppt -> Modellschleife abbrechen und den bisherigen
            # Text speichern. sse_event wirft ClientGone, sobald die Verbindung weg ist.
            print("[chat] gestoppt vom Nutzer")
            for blk in extract_write_directives(kept_text):
                if blk not in pending_writes:
                    pending_writes.append(blk)
            collect_file_ops(kept_text, pending_fileops)
            ws_stop = file_workspace(self.cfg)
            execute_write_directives(pending_writes, self.sse_event, ws_stop)
            execute_file_ops(pending_fileops, ws_stop, self.sse_event)
            if kept_text and not saved_reply:
                sess["messages"].append({"role": "assistant", "text": kept_text + "\n\n_(gestoppt)_",
                                         "ts": time.strftime("%H:%M")})
                save_session(sess)
        except Exception as e:
            try:
                self.sse_event({"type": "error", "msg": "Interner Fehler: %s" % e})
            except Exception:
                pass


def build_image_prompt_request(user_text, reference_prompt=None):
    """Kleiner Übersetzer-Auftrag: deutschen Bildwunsch → englischer SDXL-Prompt."""
    user = str(user_text or "")[:1200]
    if reference_prompt:
        user = ("Previous image prompt (reference for consistency only; reuse "
                "its person/subject/outfit/style when the new request refers "
                "to it, and change only what is explicitly changed):\n"
                + str(reference_prompt).strip()[:700]
                + "\n\nNew request:\n" + user)
    return [
        {"role": "system", "content": (
            "You write prompts for Stable Diffusion XL image generation. "
            "Convert the user's image wish into ONE concise, vivid English "
            "prompt (maximum 65 words). Include subject, appearance, setting, "
            "lighting, mood and style when mentioned. If a previous image "
            "prompt is given and the user asks for the same person, a "
            "variation, another pose or 'weiter', keep the same identifying "
            "traits and style and apply only the requested change. Never "
            "mention the previous prompt or the words 'reference', 'same as "
            "before' in the output. Output ONLY the English prompt text — no "
            "quotes, no markdown, no explanation, no preamble."
        )},
        {"role": "user", "content": user},
    ]


def _clean_ai_prompt(raw):
    s = str(raw or "").strip()
    s = re.sub(r"^```[a-zA-Z0-9_-]*\s*|\s*```$", "", s).strip()
    s = re.sub(r"(?im)^(?:prompt|image prompt|englischer prompt)\s*:\s*", "", s).strip()
    s = re.sub(r"^(?:here is|hier ist)[^:\n]{0,50}:\s*", "", s, flags=re.I).strip()
    s = re.sub(r"\s+", " ", s).strip().strip("\"'`")
    return s[:1200]


def describe_reference_image(cfg, images):
    """Kurze englische Beschreibung angehängter Referenzbilder für den Prompt."""
    try:
        raw = ai_call(
            cfg,
            build_vision_messages(
                "Describe this reference image briefly in English for use as "
                "an image-generation reference: subject, face/hair, body, "
                "clothing, pose, setting, lighting, style. No ratings, no "
                "opinions, no judgments.", images),
            port=int(cfg.get("ai_port", 8080) or 8080),
            max_tokens=220, temperature=0.2)
        return _clean_ai_prompt(raw)[:600]
    except Exception:
        return ""


_REF_IMAGE_CUE_RE = re.compile(
    r"\b(?:selbe[nmsr]?|selben|gleich(?:e[nmsr]?|en)?|"
    r"weiter(?:e[snm]?)?|noch\s*(?:ein(?:mal|s)?|mal)|"
    r"dieselbe[n]?|davon|dazu|"
    r"ander(?:e[snm]?|es)?\s+"
    r"(?:pose|stellung|ansicht|winkel|perspektive|outfit|kleidung|szene)|"
    r"(?:die|diese[rmn]?|der|den)\s+"
    r"(?:frau|mann|person|mädchen|maedchen|kerl|typen))\b",
    re.IGNORECASE,
)


def build_image_prompt(cfg, user_text, reference_prompt=None):
    """Bildwunsch per Modell ins Englische übersetzen; Fallback: Rohtext."""
    text = str(user_text or "").strip()
    ref = str(reference_prompt or "").strip() or None
    candidates = []
    if text_model_online(cfg):
        candidates.append(int(cfg.get("text_port", 8081) or 8081))
    candidates.append(int(cfg.get("ai_port", 8080) or 8080))
    for port in candidates:
        try:
            raw = ai_call(cfg, build_image_prompt_request(text, ref), port=port,
                          max_tokens=180, temperature=0.4)
        except Exception:
            continue
        prompt = _clean_ai_prompt(raw)
        if len(prompt) >= 4 and "[[BILD" not in prompt.upper():
            return prompt
    extracted = comfyui_client.extract_image_prompt(text)
    if ref and _REF_IMAGE_CUE_RE.search(text):
        # Nur den alten Prompt voranstellen, wenn der neue Wunsch keinen
        # eigenen vollständigen Bildinhalt liefert (z. B. „noch eins“).
        if len(extracted) < 24 or _REF_IMAGE_CUE_RE.search(extracted):
            combined = (ref.rstrip(" ,.") + ", " + extracted).strip(" ,")
            return combined[:1200]
    return extracted


def _sse_status_safe(sse_handler, msg):
    if getattr(sse_handler, "_client_gone", False):
        return
    try:
        sse_handler.sse_event({"type": "status", "msg": msg})
    except ClientGone:
        pass


def run_directive(stream_text, cfg, sse_handler, mcp_called=None,
                  generated=None, image_errors=None):
    """Führt [[BILD]] / [[MCP]] / [[SUCHE]] / [[LESE]] in der Modellantwort aus.
    Rückgabe: (ergebnis_text, nächste_anweisung_oder_None)."""
    if mcp_called is None:
        mcp_called = set()
    if generated is None:
        generated = []
    if image_errors is None:
        image_errors = []

    m = RE_IMAGE.search(stream_text)
    if m and cfg.get("comfyui_enabled", True):
        prompt = re.sub(r"\s+", " ", (m.group(1) or "")).strip()
        if generated:
            return ("(BILD-Hinweis: Für diese Anfrage wurde bereits ein Bild "
                    "erstellt und angezeigt. Antworte jetzt kurz auf Deutsch, "
                    "ohne weitere Bild-Direktive.)"), m.group(0)
        key = "bild:" + prompt.lower()
        if key in mcp_called:
            return ("(BILD-Hinweis: Dieser Bildauftrag wurde bereits ausgeführt. "
                    "Antworte jetzt kurz auf Deutsch, ohne weitere Direktive.)"), m.group(0)
        mcp_called.add(key)
        _sse_status_safe(sse_handler, "🎨 ComfyUI: Bild wird erzeugt …")
        try:
            meta = comfyui_client.generate_txt2img(
                cfg, prompt, on_status=lambda msg: _sse_status_safe(sse_handler, msg),
                out_dir=GENERATED)
        except Exception as error:
            msg = str(error)
            image_errors.append(msg)
            _sse_status_safe(sse_handler, "")
            return ("BILD-ERGEBNIS: Die Bildgenerierung mit ComfyUI ist "
                    "fehlgeschlagen (%s). Sage dem Nutzer kurz auf Deutsch, "
                    "dass es nicht geklappt hat und warum — ohne weitere "
                    "Direktiven." % msg[:300]), m.group(0)
        generated.append(meta)
        _sse_status_safe(sse_handler, "")
        return ("BILD-ERGEBNIS: Das Bild wurde lokal mit ComfyUI erstellt und "
                "wird dem Nutzer direkt unter deiner Antwort angezeigt "
                "(Datei: %s). Bestätige es jetzt kurz auf Deutsch in 1–2 "
                "Sätzen, ohne weitere Direktive und ohne den Prompt zu "
                "wiederholen." % meta["file"]), m.group(0)

    m = RE_MCP.search(stream_text)
    if m:
        spec = (m.group(1) + " " + (m.group(2) or "")).strip()
        key = re.sub(r"\s+", " ", spec)
        if key in mcp_called:
            return ("(MCP-Hinweis: '%s' wurde in dieser Anfrage bereits "
                    "ausgeführt — das Ergebnis steht oben. Nutze es und "
                    "antworte jetzt endgültig, ohne Werkzeug-Aufruf.)" % m.group(1)), m.group(0)
        mcp_called.add(key)
        sse_handler.sse_event({"type": "status",
                               "msg": "🔌 MCP-Werkzeug: %s …" % m.group(1)})
        res = mcp_client.parse_and_call(spec)
        sse_handler.sse_event({"type": "status", "msg": ""})
        return res, m.group(0)
    m = RE_SEARCH.search(stream_text)
    if m:
        q = m.group(1).strip()
        sse_handler.sse_event({"type": "status", "msg": "🔎 Suche: %s" % q})
        try:
            res = web_search(q, int(cfg.get("search_results", 5)))
            sse_handler.sse_event({"type": "sources", "items": res})
            return format_search(res), q
        except Exception as e:
            return "Suche fehlgeschlagen (%s)." % e, q
    m = RE_READ.search(stream_text)
    if m:
        url = m.group(1).strip()
        sse_handler.sse_event({"type": "status", "msg": "📄 Lese Webseite …"})
        return (fetch_page(url) or "Seite nicht erreichbar."), url
    return None, None

# ---------------------------------------------------------------- Hilfsfunktionen
def format_search(results):
    if not results:
        return "Keine Suchergebnisse."
    lines = []
    for i, r in enumerate(results, 1):
        lines.append("[%d] %s\n    URL: %s\n    Text: %s" % (i, r["title"], r["url"], r["snippet"][:400]))
    return ("WEBSUCHE-ERGEBNISSE (nutze sie, nenne Quellen mit [n]):\n" + "\n".join(lines))


def cfg_defaults_flag(cfg):
    return bool(cfg.get("search_default", False))


def pick_title(sess, text):
    if sess.get("title") not in (None, "", "Neue Unterhaltung"):
        return sess["title"]
    if text:
        return (text[:48] + ("…" if len(text) > 48 else ""))
    if sess.get("messages") and sess["messages"][0].get("images"):
        return "Bild-Gespräch"
    return "Neue Unterhaltung"


def list_notes(ws=None):
    ws = os.path.abspath(ws) if ws else os.path.abspath(NOTES)
    out = []
    for root, _dirs, files in os.walk(ws):
        for f in files:
            fp = os.path.join(root, f)
            rel = os.path.relpath(fp, ws).replace(os.sep, "/")
            try:
                st = os.stat(fp)
            except OSError:
                continue
            out.append({"name": rel, "bytes": st.st_size,
                        "mtime": time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime))})
    out.sort(key=lambda x: x["name"])
    return out


# ---------------------------------------------------------------- Live-Kamera (Iriun)
CAMERA_LOCK = threading.Lock()


def _iriun_pids():
    """PIDs des Iriun-Empfängers über die echte Programmdatei finden."""
    pids = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            exe = os.path.basename(os.readlink("/proc/%s/exe" % name))
        except OSError:
            continue
        if exe == "iriunwebcam":
            pids.append(int(name))
    return sorted(pids)


def _v4l2_caps(path):
    """VIDIOC_QUERYCAP lesen: erkennt, ob das Gerät gerade Capture liefert."""
    fd = None
    for flags in (os.O_RDONLY | os.O_NONBLOCK, os.O_RDWR | os.O_NONBLOCK):
        try:
            fd = os.open(path, flags)
            break
        except OSError:
            continue
    if fd is None:
        return None
    try:
        buf = fcntl.ioctl(fd, 0x80685600, b"\x00" * 104)
    except OSError:
        return None
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    _version, caps, device_caps = struct.unpack_from("=III", buf, 80)
    effective = device_caps or caps
    return {
        "card": buf[16:48].split(b"\x00", 1)[0].decode("utf-8", "replace"),
        "driver": buf[:16].split(b"\x00", 1)[0].decode("utf-8", "replace"),
        "capture": bool(effective & 0x00000001),
        "output": bool(effective & 0x00000002),
    }


def _video_devices():
    out = []
    root = "/sys/class/video4linux"
    if not os.path.isdir(root):
        return out
    for name in sorted(os.listdir(root)):
        path = "/dev/" + name
        label = name
        try:
            with open(os.path.join(root, name, "name"), encoding="utf-8") as f:
                label = f.read().strip() or name
        except OSError:
            pass
        caps = _v4l2_caps(path) or {}
        out.append({
            "path": path,
            "name": caps.get("card") or label,
            "sysfs_name": label,
            "capture": bool(caps.get("capture")),
            "output": bool(caps.get("output")),
            "iriun": "iriun" in (caps.get("card") or label).lower(),
        })
    return out


def camera_status():
    installed = shutil.which("iriunwebcam") is not None
    pids = _iriun_pids()
    devices = _video_devices()
    iriun_devices = [d for d in devices if d["iriun"]]
    iriun_ready = any(d["capture"] for d in iriun_devices)
    ready = iriun_ready or any(d["capture"] for d in devices)
    if not installed:
        hint = "Iriun Webcam ist auf diesem System nicht installiert."
    elif not pids:
        hint = "Iriun-Empfänger ist nicht gestartet. Starte ihn hier und öffne dann die Iriun-App auf dem Handy."
    elif iriun_ready:
        hint = "Iriun läuft. Öffne die Iriun-App auf dem Handy und verbinde sie mit diesem PC."
    elif ready:
        hint = "Eine Webcam ist verfügbar. Iriun-Empfänger starten, um das Handy zu verbinden."
    else:
        hint = "Iriun läuft, wartet aber noch auf das Handy. Handy und PC müssen im selben WLAN sein."
    return {
        "ok": True,
        "iriun_installed": installed,
        "iriun_running": bool(pids),
        "iriun_pids": pids,
        "iriun_port": 4698,
        "v4l2loopback": os.path.isdir("/sys/module/v4l2loopback"),
        "devices": devices,
        "iriun_device": bool(iriun_ready),
        "capture_ready": bool(ready),
        "hint": hint,
    }


def start_iriun():
    with CAMERA_LOCK:
        status = camera_status()
        if not status["iriun_installed"]:
            return {**status, "ok": False, "started": False,
                    "error": "Iriun Webcam ist nicht installiert."}
        if status["iriun_running"]:
            return {**status, "ok": True, "started": False}
        exe = shutil.which("iriunwebcam") or "/usr/local/bin/iriunwebcam"
        env = os.environ.copy()
        if not env.get("DISPLAY") and os.environ.get("WAYLAND_DISPLAY"):
            env.setdefault("XDG_SESSION_TYPE", "wayland")
        log_path = os.path.join(DATA, "iriun.log")
        try:
            log = open(log_path, "ab", buffering=0)
            subprocess.Popen([exe], cwd=BASE, env=env, stdin=subprocess.DEVNULL,
                             stdout=log, stderr=log, start_new_session=True,
                             close_fds=True)
            log.close()
        except OSError as error:
            return {**status, "ok": False, "started": False,
                    "error": "Iriun konnte nicht gestartet werden: %s" % error}
        deadline = time.time() + 2.5
        while time.time() < deadline:
            if _iriun_pids():
                break
            time.sleep(0.12)
        after = camera_status()
        return {**after, "ok": True, "started": bool(after["iriun_running"])}


def stop_iriun():
    with CAMERA_LOCK:
        pids = _iriun_pids()
        for pid in pids:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
        deadline = time.time() + 1.5
        while time.time() < deadline:
            if not _iriun_pids():
                break
            time.sleep(0.1)
        return {"ok": True, "stopped": not bool(_iriun_pids()), **camera_status()}

# ---------------------------------------------------------------- Start
def main():
    cfg = load_config()
    MCP.configure(cfg.get("mcp_servers") or [])
    host = "127.0.0.1"
    port = int(cfg.get("web_port", 8090))
    httpd = ThreadingHTTPServer((host, port), Handler)
    print("KI-Chat läuft:  http://%s:%d   (Daten: %s)" % (host, port, DATA))
    print("Schließe dieses Fenster NICHT, während du chattest.")
    # .env may be the only place the key exists; load it before deciding
    # whether to select the default cloud voice at startup.
    load_env_file(ENV_FILE)
    if str(cfg.get("tts_provider") or "edge").lower() == "ttsforfree" \
            and ttsforfree_client().configured:
        threading.Thread(target=warm_default_voice, daemon=True).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()

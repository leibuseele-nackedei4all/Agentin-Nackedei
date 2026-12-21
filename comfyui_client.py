#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Lokale ComfyUI-Anbindung für KI-Chat (txt2img).

Es wird ausschließlich ein lokaler ComfyUI-Server auf 127.0.0.1/localhost
angesprochen — niemals ein Cloud-Endpunkt. Ist ComfyUI nicht gestartet, kann
der Client den vorhandenen lokalen ComfyUI-Ordner bei Bedarf selbst starten.
"""

import json
import os
import re
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_URL = "http://127.0.0.1:8188"
DEFAULT_COMFY_DIR = "/pfad/zu/ComfyUI"
DEFAULT_COMFY_PYTHON = "/pfad/zu/venv/bin/python3"
DEFAULT_NEGATIVE = "ugly, deformed, blurry, low quality, watermark, text, logo"
DEFAULT_CHECKPOINT = "CyberRealisticXLPlay_V10.0_FP16.safetensors"
LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
UA = "KI-Chat-ComfyUI/1.0"

_GEN_LOCK = threading.RLock()
_SPAWN_LOCK = threading.Lock()
_AUTOSTART_PROC = None


class ComfyUIError(Exception):
    """Fehler bei der Kommunikation mit dem lokalen ComfyUI."""


def _as_bool(value, default=False):
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "no", "off", "")
    if value is None:
        return default
    return bool(value)


def _clamp(value, lo, hi, cast, default):
    try:
        v = cast(value)
    except Exception:
        v = default
    return max(lo, min(hi, v))


def normalize_base_url(value):
    """Nur lokale http(s)-Adressen erlauben; Cloud-URLs werden abgelehnt."""
    raw = str(value or DEFAULT_URL).strip().rstrip("/")
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https"):
        raise ComfyUIError("ComfyUI-URL muss mit http:// beginnen.")
    host = (parsed.hostname or "").lower()
    if host not in LOCAL_HOSTS:
        raise ComfyUIError(
            "Nur lokale ComfyUI-Adressen (127.0.0.1/localhost) sind erlaubt — "
            "Cloud-ComfyUI wird nicht verwendet."
        )
    if parsed.username or parsed.password:
        raise ComfyUIError("ComfyUI-URL darf keine Zugangsdaten enthalten.")
    try:
        _ = parsed.port
    except ValueError:
        raise ComfyUIError("ComfyUI-URL hat einen ungültigen Port.")
    return raw


def comfy_settings(cfg):
    """Konfiguration lesen und begrenzen (ohne config.json zu verändern)."""
    c = cfg if isinstance(cfg, dict) else {}
    url = normalize_base_url(c.get("comfyui_url") or DEFAULT_URL)
    prompt = c.get("comfyui_negative")
    if prompt is None:
        prompt = DEFAULT_NEGATIVE
    return {
        "enabled": _as_bool(c.get("comfyui_enabled"), True),
        "url": url,
        "checkpoint": str(c.get("comfyui_checkpoint") or DEFAULT_CHECKPOINT).strip(),
        "steps": _clamp(c.get("comfyui_steps"), 4, 60, int, 18),
        "cfg": _clamp(c.get("comfyui_cfg"), 1.0, 20.0, float, 6.0),
        "sampler": str(c.get("comfyui_sampler") or "dpmpp_2m").strip() or "dpmpp_2m",
        "scheduler": str(c.get("comfyui_scheduler") or "karras").strip() or "karras",
        "width": _clamp(c.get("comfyui_width"), 256, 2048, int, 768),
        "height": _clamp(c.get("comfyui_height"), 256, 2048, int, 768),
        "negative": str(prompt).strip(),
        "timeout": _clamp(c.get("comfyui_timeout"), 30, 900, int, 300),
        "autostart": _as_bool(c.get("comfyui_autostart"), True),
        "comfy_dir": str(c.get("comfyui_dir") or DEFAULT_COMFY_DIR).strip(),
        "comfy_python": str(c.get("comfyui_python") or DEFAULT_COMFY_PYTHON).strip(),
    }


def _request(url, data=None, timeout=10, max_bytes=60_000_000):
    headers = {"User-Agent": UA}
    if data is not None:
        body = json.dumps(data).encode("utf-8")
        headers["Content-Type"] = "application/json"
    else:
        body = None
    req = urllib.request.Request(url, data=body, headers=headers,
                                 method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise ComfyUIError("ComfyUI-Antwort ist zu groß.")
        return raw


def _json(url, data=None, timeout=10):
    raw = _request(url, data=data, timeout=timeout)
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except Exception as error:
        raise ComfyUIError("Ungültige JSON-Antwort von ComfyUI: %s" % error)


def _online(url, timeout=2):
    try:
        d = _json(url + "/system_stats", timeout=timeout)
        return isinstance(d, dict) and "system" in d
    except Exception:
        return False


def _read_log_tail(path, lines=6):
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - 4000))
            text = fh.read().decode("utf-8", "replace")
        clean = re.sub(r"\x1b\[[0-9;]*m", "", text)
        tail = [ln.strip() for ln in clean.splitlines() if ln.strip()][-lines:]
        return " | ".join(tail)[-400:]
    except Exception:
        return ""


def _emit(on_status, text):
    if not callable(on_status) or not text:
        return
    try:
        on_status(text)
    except Exception:
        pass


def ensure_server(cfg, on_status=None, log_path=None):
    """ComfyUI bei Bedarf lokal starten und warten, bis /system_stats antwortet."""
    global _AUTOSTART_PROC
    settings = comfy_settings(cfg)
    url = settings["url"]
    if _online(url):
        return True
    if not settings["autostart"]:
        raise ComfyUIError(
            "ComfyUI ist nicht erreichbar (%s). Bitte lokal starten; "
            "Autostart ist in config.json deaktiviert." % url
        )

    with _SPAWN_LOCK:
        if _online(url):
            return True
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        comfy_dir = settings["comfy_dir"]
        python_bin = settings["comfy_python"]
        main_py = os.path.join(comfy_dir, "main.py")
        if not os.path.isdir(comfy_dir) or not os.path.isfile(main_py):
            raise ComfyUIError("ComfyUI-Ordner nicht gefunden: %s" % comfy_dir)
        if not os.path.isfile(python_bin):
            raise ComfyUIError("ComfyUI-Python nicht gefunden: %s" % python_bin)
        log_path = log_path or os.path.join(BASE_DIR, "data", "comfyui.log")
        os.makedirs(os.path.dirname(log_path), exist_ok=True)

        proc = _AUTOSTART_PROC
        if proc is None or proc.poll() is not None:
            _emit(on_status, "🎨 ComfyUI wird lokal gestartet …")
            cmd = [
                python_bin, "main.py",
                "--enable-manager", "--lowvram", "--reserve-vram", "0.8",
                "--listen", host, "--port", str(port),
            ]
            env = os.environ.copy()
            env.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
            try:
                with open(log_path, "ab") as logf:
                    proc = subprocess.Popen(
                        cmd, cwd=comfy_dir, env=env,
                        stdin=subprocess.DEVNULL, stdout=logf,
                        stderr=subprocess.STDOUT, start_new_session=True,
                    )
            except Exception as error:
                raise ComfyUIError("ComfyUI konnte nicht gestartet werden: %s" % error)
            _AUTOSTART_PROC = proc

        deadline = time.time() + 180
        last_note = 0.0
        while time.time() < deadline:
            if _online(url):
                _emit(on_status, "🎨 ComfyUI ist bereit.")
                return True
            if proc is not None and proc.poll() is not None:
                tail = _read_log_tail(log_path)
                raise ComfyUIError(
                    "ComfyUI-Start fehlgeschlagen (Prozess beendet)%s"
                    % (": " + tail if tail else ".")
                )
            now = time.time()
            if now - last_note >= 8:
                last_note = now
                _emit(on_status, "🎨 ComfyUI startet noch …")
            time.sleep(1.0)
        raise ComfyUIError(
            "ComfyUI antwortet nach 180 s nicht (%s). Log: %s" % (url, log_path)
        )


def build_txt2img_workflow(settings, prompt, seed=None, batch_size=1):
    """Standard-txt2img-Workflow im ComfyUI-API-Format bauen."""
    if seed is None:
        seed = int.from_bytes(os.urandom(4), "big") % 2147483647
    return {
        "1": {
            "class_type": "CheckpointLoaderSimple",
            "inputs": {"ckpt_name": settings["checkpoint"]},
        },
        "2": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": prompt, "clip": ["1", 1]},
        },
        "3": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": settings["negative"], "clip": ["1", 1]},
        },
        "4": {
            "class_type": "EmptyLatentImage",
            "inputs": {
                "width": settings["width"],
                "height": settings["height"],
                "batch_size": batch_size,
            },
        },
        "5": {
            "class_type": "KSampler",
            "inputs": {
                "seed": int(seed),
                "steps": settings["steps"],
                "cfg": settings["cfg"],
                "sampler_name": settings["sampler"],
                "scheduler": settings["scheduler"],
                "denoise": 1.0,
                "model": ["1", 0],
                "positive": ["2", 0],
                "negative": ["3", 0],
                "latent_image": ["4", 0],
            },
        },
        "6": {
            "class_type": "VAEDecode",
            "inputs": {"samples": ["5", 0], "vae": ["1", 2]},
        },
        "7": {
            "class_type": "SaveImage",
            "inputs": {"filename_prefix": "ki-chat", "images": ["6", 0]},
        },
    }


def _clean_prompt(prompt):
    text = re.sub(r"\s+", " ", str(prompt or "")).strip()
    text = text.strip("\"'`")
    if not text:
        raise ComfyUIError("Der Bild-Prompt ist leer.")
    return text[:1500]


def _node_error_text(resp):
    errs = resp.get("node_errors") if isinstance(resp, dict) else None
    parts = []
    if isinstance(errs, dict):
        for node, info in errs.items():
            for e in (info.get("errors") or []) if isinstance(info, dict) else []:
                msg = e.get("message") or e.get("details") or str(e)
                parts.append("Knoten %s: %s" % (node, msg))
    if resp.get("error"):
        err = resp["error"]
        if isinstance(err, dict):
            parts.insert(0, err.get("message") or err.get("type") or str(err))
        else:
            parts.insert(0, str(err))
    return "; ".join(parts)[:400]


def _error_from_history(entry):
    st = entry.get("status") if isinstance(entry, dict) else None
    msgs = []
    for item in (st or {}).get("messages") or []:
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            name, payload = item[0], item[1]
            if name == "execution_error" and isinstance(payload, dict):
                msg = payload.get("exception_message") or payload.get("exception_type")
                if msg:
                    msgs.append(str(msg))
    return "; ".join(msgs)[:400] or "Unbekannter ComfyUI-Ausführungsfehler"


def _image_extension(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def _prune_generated(out_dir, keep=300):
    try:
        names = [n for n in os.listdir(out_dir)
                 if n.startswith("gen-") and os.path.splitext(n)[1].lower()
                 in (".png", ".jpg", ".jpeg", ".webp")]
        if len(names) <= keep:
            return
        full = [os.path.join(out_dir, n) for n in names]
        full.sort(key=lambda p: os.path.getmtime(p))
        for path in full[:-keep]:
            try:
                os.remove(path)
            except OSError:
                pass
    except Exception:
        pass


def _save_generated(data, out_dir):
    ext = _image_extension(data)
    if not ext:
        raise ComfyUIError("ComfyUI lieferte kein gültiges Bild (PNG/JPEG/WebP).")
    os.makedirs(out_dir, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    name = "gen-%s-%s%s" % (stamp, os.urandom(2).hex(), ext)
    dest = os.path.join(out_dir, name)
    tmp = dest + ".part"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, dest)
    _prune_generated(out_dir)
    return name


def _find_output_image(outputs):
    if not isinstance(outputs, dict):
        return None
    for node_out in outputs.values():
        if not isinstance(node_out, dict):
            continue
        for img in node_out.get("images") or []:
            if isinstance(img, dict) and img.get("filename"):
                return img
    return None


_OOM_RE = re.compile(
    r"allocation on device|out of memory|outofmemory|cuda error: out of memory|"
    r"cudamalloc|\boom\b",
    re.IGNORECASE,
)


def _is_oom_error(message):
    return bool(_OOM_RE.search(str(message or "")))


def _proc_argv(pid):
    try:
        with open("/proc/%d/cmdline" % int(pid), "rb") as fh:
            raw = fh.read(65536)
        return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]
    except Exception:
        return []


def _listener_pids(port):
    """PIDs, die lokal auf dem angegebenen TCP-Port lauschen (via ss)."""
    try:
        out = subprocess.run(["ss", "-ltnp"], stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, text=True, timeout=5).stdout
    except Exception:
        return set()
    pids = set()
    for line in (out or "").splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        if parts[3].rsplit(":", 1)[-1] != str(port):
            continue
        for match in re.finditer(r"pid=(\d+)", line):
            pids.add(int(match.group(1)))
    return pids


def prune_duplicate_model_processes(cfg, on_status=None):
    """Verwaiste Doppelstarts des eigenen llama-servers beenden.

    Auf einer 6-GB-Karte lassen mehrere Modellprozesse ComfyUI keinen VRAM
    mehr übrig. Der Prozess, der auf ``ai_port`` lauscht, bleibt unangetastet;
    nur weitere Prozesse derselben Binary werden beendet (erst SIGTERM, dann
    SIGKILL). Läuft gar kein Listener, wird nichts angefasst (Modellstart).
    """
    c = cfg if isinstance(cfg, dict) else {}
    port = int(c.get("ai_port") or 8080)
    keep = _listener_pids(port)
    if not keep:
        return []
    bin_rel = str(c.get("llamafile_bin") or "bin/llama-b12110/llama-server").strip()
    bin_path = os.path.realpath(
        bin_rel if os.path.isabs(bin_rel) else os.path.join(BASE_DIR, bin_rel))
    victims = []
    try:
        names = os.listdir("/proc")
    except Exception:
        return []
    for name in names:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid in keep or pid == os.getpid():
            continue
        argv = _proc_argv(pid)
        if not argv:
            continue
        exe = argv[0]
        if not os.path.isabs(exe):
            try:
                exe = os.path.join(os.readlink("/proc/%d/cwd" % pid), exe)
            except Exception:
                continue
        try:
            if os.path.realpath(exe) != bin_path:
                continue
        except Exception:
            continue
        victims.append(pid)
    if not victims:
        return []
    _emit(on_status, "🧹 Doppelten Modellprozess beendet – GPU-Speicher wird frei.")
    for pid in victims:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.time() + 1.2
    while time.time() < deadline:
        if not any(os.path.exists("/proc/%d" % pid) for pid in victims):
            break
        time.sleep(0.1)
    for pid in victims:
        if os.path.exists("/proc/%d" % pid):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
    time.sleep(0.5)
    return victims


def _run_comfy_prompt(url, workflow, timeout, started, on_status):
    """Workflow an /prompt schicken und auf das Ergebnis in /history warten."""
    try:
        queued = _json(url + "/prompt", data={"prompt": workflow}, timeout=30)
    except urllib.error.HTTPError as error:
        detail = ""
        try:
            detail = error.read(2000).decode("utf-8", "replace")
            try:
                detail = _node_error_text(json.loads(detail)) or detail
            except Exception:
                pass
        except Exception:
            pass
        raise ComfyUIError("ComfyUI lehnte den Auftrag ab (HTTP %s)%s"
                           % (error.code, ": " + detail[:300] if detail else ""))
    except Exception as error:
        raise ComfyUIError("ComfyUI nicht erreichbar: %s" % error)
    if not isinstance(queued, dict):
        raise ComfyUIError("Unerwartete Antwort von ComfyUI /prompt.")
    if queued.get("node_errors") or queued.get("error"):
        raise ComfyUIError("ComfyUI-Workflow fehlerhaft: %s"
                           % (_node_error_text(queued) or "unbekannter Fehler"))
    prompt_id = queued.get("prompt_id")
    if not prompt_id:
        raise ComfyUIError("ComfyUI lieferte keine prompt_id.")

    deadline = started + timeout
    last_note = 0.0
    while time.time() < deadline:
        elapsed = time.time() - started
        if elapsed - last_note >= 8:
            last_note = elapsed
            _emit(on_status, "🎨 ComfyUI generiert das Bild … %d s" % int(elapsed))
        try:
            hist = _json(url + "/history/" + urllib.parse.quote(prompt_id), timeout=10)
        except Exception:
            hist = {}
        entry = hist.get(prompt_id) if isinstance(hist, dict) else None
        if isinstance(entry, dict):
            st = entry.get("status") or {}
            if st.get("status_str") == "error":
                raise ComfyUIError("ComfyUI-Fehler: %s" % _error_from_history(entry))
            image_info = _find_output_image(entry.get("outputs") or {})
            if image_info:
                return image_info
            if st.get("completed"):
                raise ComfyUIError("ComfyUI hat kein Bild ausgegeben.")
        time.sleep(1.0)
    raise ComfyUIError(
        "ComfyUI-Bildgenerierung hat das Zeitlimit (%d s) überschritten." % timeout)


def generate_txt2img(cfg, prompt, negative=None, on_status=None, out_dir=None):
    """Bild lokal über ComfyUI erzeugen, in data/generated speichern.

    Bei GPU-Speichermangel (OOM) wird automatisch einmal mit reduzierter
    Auflösung (max. 512×512, max. 12 Schritte) erneut versucht.
    Rückgabe: Metadaten-Dict mit url '/api/generated/<datei>'.
    """
    with _GEN_LOCK:
        settings = comfy_settings(cfg)
        if not settings["enabled"]:
            raise ComfyUIError("Bildgenerierung (ComfyUI) ist in config.json deaktiviert.")
        if negative is not None:
            settings["negative"] = str(negative).strip()
        prompt = _clean_prompt(prompt)
        url = settings["url"]
        out_dir = out_dir or os.path.join(BASE_DIR, "data", "generated")
        log_path = os.path.join(os.path.dirname(out_dir), "comfyui.log")

        try:
            prune_duplicate_model_processes(cfg, on_status=on_status)
        except Exception:
            pass
        ensure_server(cfg, on_status=on_status, log_path=log_path)

        first = (settings["width"], settings["height"], settings["steps"])
        attempts = [first]
        small = (min(settings["width"], 512),
                 min(settings["height"], 512),
                 min(settings["steps"], 12))
        if small != first:
            attempts.append(small)
        started = time.time()
        image_info = None
        used = None
        seed = None
        for idx, (width, height, steps) in enumerate(attempts):
            run_cfg = dict(settings, width=width, height=height, steps=steps)
            seed = int.from_bytes(os.urandom(4), "big") % 2147483647
            workflow = build_txt2img_workflow(run_cfg, prompt, seed=seed)
            if idx == 0:
                _emit(on_status, "🎨 ComfyUI erzeugt das Bild …")
            else:
                _emit(on_status, "🎨 Zu wenig VRAM – neuer Versuch mit %d×%d (%d Schritte) …"
                      % (width, height, steps))
                time.sleep(2.0)
            try:
                image_info = _run_comfy_prompt(
                    url, workflow, settings["timeout"], started, on_status)
                used = run_cfg
                break
            except ComfyUIError as error:
                if not _is_oom_error(str(error)):
                    raise
                if idx + 1 < len(attempts):
                    continue
                raise ComfyUIError(
                    "Zu wenig freier GPU-Speicher (VRAM) für ComfyUI. Bitte andere "
                    "GPU-Programme schließen und ./start.sh neu ausführen. (%s)"
                    % str(error)[:180]
                )
        if not image_info or not used:
            raise ComfyUIError("ComfyUI hat kein Bild ausgegeben.")

        q = urllib.parse.urlencode({
            "filename": image_info.get("filename") or "",
            "subfolder": image_info.get("subfolder") or "",
            "type": image_info.get("type") or "output",
        })
        try:
            data = _request(url + "/view?" + q, timeout=60)
        except Exception as error:
            raise ComfyUIError("Bild konnte nicht von ComfyUI geladen werden: %s" % error)
        filename = _save_generated(data, out_dir)
        elapsed = round(time.time() - started, 1)
        _emit(on_status, "🎨 Bild fertig (%s s)." % int(elapsed))
        return {
            "file": filename,
            "url": "/api/generated/" + filename,
            "prompt": prompt,
            "negative": settings["negative"],
            "seed": seed,
            "width": used["width"],
            "height": used["height"],
            "steps": used["steps"],
            "checkpoint": settings["checkpoint"],
            "elapsed": elapsed,
            "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }


def status(cfg):
    """Kurzer Status für /api/comfyui/status und Diagnose."""
    try:
        settings = comfy_settings(cfg)
    except ComfyUIError as error:
        return {"ok": False, "online": False, "error": str(error)}
    out = {
        "ok": True,
        "online": False,
        "url": settings["url"],
        "checkpoint": settings["checkpoint"],
        "steps": settings["steps"],
        "width": settings["width"],
        "height": settings["height"],
        "autostart": settings["autostart"],
        "enabled": settings["enabled"],
    }
    try:
        d = _json(settings["url"] + "/system_stats", timeout=2)
        out["online"] = isinstance(d, dict) and "system" in d
        system = (d or {}).get("system") or {}
        out["comfyui_version"] = system.get("comfyui_version") or ""
    except Exception as error:
        out["error"] = str(error)[:160]
    return out


# ---------------------------------------------------------------- Bild-Auftrag erkennen
_GEN_VERB = (
    r"(?:generier\w*|erstell\w*|erzeug\w*|zeichne\w*|zeichnen|male\w*|mal|"
    r"kreiere\w*|kreatier\w*|kreier\w*|render\w*|produzier\w*|bastel\w*|"
    r"mach\w*|entwerf\w*|entwirf\w*|design\w*|visualisier\w*|"
    r"generate|create|make|draw|paint|render|produce|design|imagine)"
)
_IMG_NOUN = (
    r"(?:bild\w*|foto\w*|fotografie\w*|grafik\w*|illustration\w*|kunstwerk\w*|"
    r"gemälde\w*|gemaelde\w*|zeichnung\w*|porträt\w*|portrait\w*|szene\w*|"
    r"motiv\w*|wandbild\w*|hintergrundbild\w*|wallpaper\w*|"
    r"image|images|picture|pictures|photo\w*|artwork|painting|drawing|"
    r"illustration|portrait|wallpaper)"
)
_IMG_REQ_RE = re.compile(
    r"\b" + _GEN_VERB + r"\b[^.!?\n]{0,90}?\b" + _IMG_NOUN + r"\b"
    r"|\b" + _IMG_NOUN + r"\b[^.!?\n]{0,90}?\b" + _GEN_VERB + r"\b",
    re.IGNORECASE,
)
_IMG_WISH_RE = re.compile(
    r"\b(?:ich\s+(?:will|möchte|moechte|hätte\s+gern|haette\s+gern|bräuchte|brauche)|"
    r"kannst\s+du\s+mir|könntest\s+du\s+mir)\b[^.!?\n]{0,50}?\b"
    r"(?:bild|foto|image|picture|photo)\b[^.!?\n]{0,24}?\b(?:von|mit|zeigend)\b",
    re.IGNORECASE,
)
_IMG_EXCLUDE_RE = re.compile(
    r"\b(?:beschreibung|beschreib\w*|analyse|analysier\w*|bewert\w*|"
    r"liste|tabelle|zusammenfassung|code|notiz|datei|text|übersetz\w*|"
    r"erklär\w*)\b",
    re.IGNORECASE,
)
_IMG_STRONG_VERB_RE = re.compile(
    r"\b(?:generier\w*|erzeug\w*|zeichne\w*|kreiere\w*|render\w*|male\b|generate|draw|paint)\b",
    re.IGNORECASE,
)
_IMG_HOWTO_RE = re.compile(
    r"\b(?:wie\s+(?:erstelle|mache|generiere|zeichne|bekomme)|"
    r"how\s+(?:to|do|can|does)|anleitung|tutorial|funktioniert)\b",
    re.IGNORECASE,
)
# Folgeaufträge wie „noch eins“, „ein weiteres von der selben Frau“,
# „mach mir noch ein Bild“ oder „zeichne mir die Frau“. „Mach weiter“ oder
# „noch ein Tipp“ dürfen NICHT als Bildauftrag gelten.
_IMG_FOLLOWUP_RE = re.compile(
    r"\b" + _GEN_VERB + r"\b[^.!?\n]{0,60}?\b(?:"
    r"ein(?:e[nms]?)?\s+weiter(?:e[snm]?)?|"
    r"weiter(?:e[snm]?)?\s+(?:bild|foto|version|variante|motiv|szene|pose)|"
    r"noch\s+(?:ein(?:mal|s)|ein(?:e[nms]?)?)|"
    r"ein(?:e[nms]?)?\s+ander(?:e[snm]?|es)|"
    r"(?:zweit|dritt|nächst|naechst|letzt)(?:e[snm]?|es)\s+"
    r"(?:bild|foto|version|variante|motiv|szene|pose)"
    r")\b"
    r"|\bnoch\s+(?:einmal|eins|ein)\s+(?:bitte\s+)?"
    r"(?:bild|foto|motiv|szene|version|variante|pose)\b"
    r"|\b(?:zeichne|male|generiere|erstelle|erzeuge)\b[^.!?\n]{0,40}?\b"
    r"(?:die|diese|den|der|das)\s+"
    r"(?:frau|mann|mädchen|maedchen|kerl|typen|person|figur)\b"
    r"|\bnoch(?:mal|mal)?\b[^.!?\n]{0,30}?\b"
    r"(?:bild|foto|motiv|szene|version|variante|pose)\b"
    r"|\b(?:bild|foto|motiv|szene|version|variante|pose)\b"
    r"[^.!?\n]{0,30}?\bnoch(?:mal|mal)\b",
    re.IGNORECASE,
)
# Kurze Folgeaufträge ohne Bild-Noun, nur mit Bildkontext der Sitzung
# (z. B. „noch eins“, „ein weiteres bitte“).
_IMG_SHORT_FOLLOWUP_RE = re.compile(
    r"^\s*(?:bitte\s+)?(?:noch\s*(?:eins|einmal|mal)|nochmal|"
    r"ein\s+weiter(?:e[snm]?)?|weiter(?:e[snm]?)?)"
    r"(?:\s*,?\s*bitte)?\s*[.!?]*\s*$",
    re.IGNORECASE,
)


def looks_like_image_request(text, context=False):
    """Erkennt Chat-Aufträge wie 'Erstelle mir ein Bild von …'.

    context=True bedeutet: In der Sitzung gibt es bereits ein erzeugtes Bild
    oder ein Referenzbild, sodass auch kurze Folgeaufträge wie „noch eins“
    oder „ein weiteres bitte“ als Bildauftrag zählen.
    """
    low = str(text or "").strip()
    if not low or _IMG_HOWTO_RE.search(low):
        return False
    if context and _IMG_SHORT_FOLLOWUP_RE.match(low):
        return True
    for regex in (_IMG_REQ_RE, _IMG_FOLLOWUP_RE):
        for match in regex.finditer(low):
            seg = match.group(0)
            if _IMG_EXCLUDE_RE.search(seg) and not _IMG_STRONG_VERB_RE.search(seg):
                continue
            return True
    if _IMG_WISH_RE.search(low) and not _IMG_EXCLUDE_RE.search(low):
        return True
    return False


def extract_image_prompt(text):
    """Fallback: Bildwunsch aus dem Chat-Text grob als Prompt extrahieren."""
    t = str(text or "").strip()
    lead = [
        r"^(?:bitte\s+)?(?:kannst\s+du|könntest\s+du|würdest\s+du|willst\s+du|would\s+you|could\s+you)\s+(?:mir\s+|for\s+me\s+)?",
        r"^(?:bitte\s+)?(?:generiere|erstelle|erzeuge|zeichne|male|kreiere|render|"
        r"mach|bastel|produziere|entwerfe|entwirf|design|visualisiere|"
        r"generate|create|make|draw|paint|render|produce|design|imagine)\s+"
        r"(?:mir|uns|bitte|for\s+me)?\s*(?:mal\s+)?(?:noch\s+)?"
        r"(?:ein|eine|einen|einmal|an|a|the)?\s*(?:neues\s+|new\s+)?"
        r"(?:bild|foto|fotografie|grafik|illustration|kunstwerk|gemälde|zeichnung|"
        r"porträt|szene|motiv|image|picture|photo|artwork|painting|drawing|illustration|portrait|wallpaper)\s*",
        # Folgeaufträge ohne Bild-Noun: „erstelle ein weiter(es) …“,
        # „mach noch eins“, „nochmal ein Bild“, „zeichne mir noch eine …“.
        r"^(?:bitte\s+)?(?:generiere|erstelle|erzeuge|zeichne|male|kreiere|render|"
        r"mach|bastel|produziere|entwerfe|entwirf|design|visualisiere|"
        r"generate|create|make|draw|paint|render|produce|design|imagine)\s+"
        r"(?:mir|uns|bitte|for\s+me)?\s*(?:mal\s+)?(?:noch\s+)?"
        r"(?:ein(?:e[nms]?)?\s+)?"
        r"(?:weiter(?:e[snm]?)?|nächst(?:e[snm]?|es)|naechst(?:e[snm]?|es)|"
        r"zweit(?:e[snm]?|es)|dritt(?:e[snm]?|es)|ander(?:e[snm]?|es)|"
        r"noch\s*(?:ein(?:mal|s)?)?)\s*"
        r"(?:bild|foto|fotografie|grafik|illustration|kunstwerk|gemälde|"
        r"zeichnung|porträt|szene|motiv|image|picture|photo|artwork|"
        r"painting|drawing|portrait|wallpaper)?\s*",
        r"^(?:bitte\s+)?noch\s+(?:einmal|eins|ein)\s+(?:bitte\s+)?"
        r"(?:bild|foto|motiv|szene|version|variante|pose)?\s*",
        r"^(?:bitte\s+)?nochmal\s+(?:ein(?:e[nms]?)?\s+)?"
        r"(?:bild|foto|motiv|szene|version|variante|pose)?\s*",
    ]
    prev = None
    while prev != t:
        prev = t
        for pat in lead:
            t = re.sub(pat, "", t, count=1, flags=re.IGNORECASE).strip()
    t = re.sub(r"^(?:von|über|ueber|mit|zeigend|darstellend|of|showing|with)\s+",
               "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"^(?:der\s+|dem\s+|die\s+|das\s+)?"
               r"(?:selben|gleichen|gleiche[n]?)\s+"
               r"(?:frau|mann|person|mädchen|maedchen|kerl|typen)\s*,?\s*",
               "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"^(?:einem|einer|einen|ein|eine|das|der|die|dem|den|"
               r"dieser|diese|diesem|diesen|a|an|the)\s+",
               "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"(?:^|\s)(?:bitte|mal)\s*[.!?]*$", "", t, flags=re.IGNORECASE).strip()
    t = t.strip(" .!?\"'`")
    return (t or str(text or "")).strip()[:1200]

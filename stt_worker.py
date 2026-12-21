#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Lokale Spracherkennung (faster-whisper) als Hilfsprozess.

Läuft mit dem Python des vorhandenen venv (faster-whisper + CTranslate2) und
wird vom Chat-Server über stdin/stdout als JSON-Zeilen angesteuert:

    {"id": 1, "pcm": "<base64 s16le mono 16 kHz>", "lang": "de",
     "model": "base", "hotwords": "Schatzie"}
    -> {"id": 1, "ok": true, "text": "...", "ms": 812}

Kein Cloud-Dienst, kein Download: Modelle werden nur aus dem lokalen
HuggingFace-Cache geladen (local_files_only=True).
"""
import base64
import json
import sys
import time

try:
    import numpy as np
    from faster_whisper import WhisperModel
except Exception as exc:  # pragma: no cover - nur wenn venv unvollständig ist
    print(json.dumps({"id": None, "ok": False,
                      "error": "faster-whisper fehlt: %s" % exc}), flush=True)
    sys.exit(2)

ALLOWED_MODELS = ("base", "small")
MAX_PCM_SECONDS = 45
PCM_RATE = 16000
MODELS = {}


def get_model(name):
    name = (name or "base").strip().lower()
    if name not in ALLOWED_MODELS:
        name = "base"
    if name not in MODELS:
        MODELS[name] = WhisperModel(
            name,
            device="cpu",
            compute_type="int8",
            cpu_threads=4,
            local_files_only=True,
        )
    return name, MODELS[name]


def transcribe(req):
    model_name, model = get_model(req.get("model"))
    raw = base64.b64decode(req.get("pcm") or "")
    max_bytes = MAX_PCM_SECONDS * PCM_RATE * 2
    if len(raw) > max_bytes:
        raw = raw[:max_bytes]
    # Gerade Byteanzahl sicherstellen (Int16).
    if len(raw) % 2:
        raw = raw[:-1]
    if len(raw) < PCM_RATE // 100:  # < 100 ms -> nichts zu erkennen
        return {"id": req.get("id"), "ok": True, "text": "", "ms": 0,
                "model": model_name}
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    lang = str(req.get("lang") or "de").strip().lower() or "de"
    if "-" in lang:
        lang = lang.split("-", 1)[0]
    hotwords = str(req.get("hotwords") or "").strip() or None
    try:
        max_tokens = int(req.get("max_tokens") or 96)
    except Exception:
        max_tokens = 96
    max_tokens = max(16, min(256, max_tokens))

    started = time.time()
    segments, _info = model.transcribe(
        audio,
        language=lang,
        task="transcribe",
        beam_size=1,
        best_of=1,
        temperature=0.0,
        condition_on_previous_text=False,
        without_timestamps=True,
        max_new_tokens=max_tokens,
        no_repeat_ngram_size=3,
        vad_filter=False,
        hotwords=hotwords,
    )
    parts = []
    chars = 0
    for seg in segments:
        text = (seg.text or "").strip()
        if not text:
            continue
        parts.append(text)
        chars += len(text)
        # Kleine lokale Modelle neigen bei Stille/Störgeräuschen zu Endlosschleifen.
        if chars > 600 or time.time() - started > 12:
            break
    return {
        "id": req.get("id"),
        "ok": True,
        "text": " ".join(parts)[:1000],
        "ms": int((time.time() - started) * 1000),
        "model": model_name,
    }


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "ping":
                print(json.dumps({"id": req_id, "ok": True, "pong": True}), flush=True)
                continue
            result = transcribe(req)
            # Modellname mitgeben, auch bei leerem Text.
            result.setdefault("id", req_id)
            print(json.dumps(result, ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({
                "id": req_id, "ok": False,
                "error": ("%s: %s" % (type(exc).__name__, exc))[:400],
            }, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()

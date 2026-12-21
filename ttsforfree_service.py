#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Server-side job ledger, idempotent CreateBy service and local audio cache.

Why this exists
---------------
TTSForFree jobs are paid.  A double click, a lost response or a page refresh
must never create a second paid job.  The browser sends a stable
``client_request_id``; this module persists the resulting job id and returns the
same job for every duplicate request.

The ledger stores successfully created jobs and unresolved "unknown" entries.
An unknown entry blocks automatic retries until the user explicitly forgets it,
because the upstream service may already have created a paid job.
"""

from __future__ import annotations

import glob
import json
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Optional, Tuple

from ttsforfree_client import TTSForFreeError

LEDGER_MAX_ENTRIES = 500
LEDGER_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
MAX_TEXT_CHARS = 20_000


# A stuck creator must not make every duplicate request wait forever.
CREATE_WAIT_SECONDS = 60.0
CREATE_WAIT_LIMIT = 3


class JobLedger:
    """Thread-safe, crash-safe idempotency ledger (JSON on disk)."""

    def __init__(self, path: str, *, max_entries: int = LEDGER_MAX_ENTRIES) -> None:
        self.path = path
        self.max_entries = max(1, int(max_entries))
        self._lock = threading.RLock()
        self._events: Dict[str, threading.Event] = {}
        self._data: Dict[str, Dict[str, Any]] = self._load()

    # -- persistence ---------------------------------------------------
    def _load(self) -> Dict[str, Dict[str, Any]]:
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return {}
            out: Dict[str, Dict[str, Any]] = {}
            for key, entry in data.items():
                if not isinstance(key, str) or not isinstance(entry, dict):
                    continue
                job = entry.get("job")
                if (isinstance(job, dict) and job.get("id")) or \
                        entry.get("state") == "unknown":
                    out[key] = entry
            return out
        except FileNotFoundError:
            return {}
        except Exception:
            # Do not destroy evidence silently: move a corrupt ledger aside.
            try:
                os.replace(self.path, self.path + ".corrupt-%d" % int(time.time()))
            except OSError:
                pass
            return {}

    def _prune_locked(self) -> None:
        now = time.time()
        for key in list(self._data.keys()):
            entry = self._data[key]
            updated = float(entry.get("updated") or entry.get("created") or 0)
            if updated and now - updated > LEDGER_MAX_AGE_SECONDS:
                self._data.pop(key, None)
        if len(self._data) > self.max_entries:
            ordered = sorted(
                self._data.items(),
                key=lambda kv: float(kv[1].get("updated") or kv[1].get("created") or 0),
                reverse=True,
            )
            self._data = dict(ordered[: self.max_entries])

    def _save_locked(self) -> None:
        self._prune_locked()
        directory = os.path.dirname(os.path.abspath(self.path)) or "."
        os.makedirs(directory, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".ttsforfree-ledger-", suffix=".tmp", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(self._data, f, ensure_ascii=False, indent=1)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        finally:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass

    # -- ledger API ----------------------------------------------------
    def get(self, key: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            entry = self._data.get(key)
            if not entry:
                return None
            out = dict(entry)
            if isinstance(out.get("job"), dict):
                out["job"] = dict(out["job"])
            return out

    def begin(self, key: str) -> Tuple[str, Optional[threading.Event], Optional[Dict[str, Any]]]:
        """Return ``(state, event, entry)``.

        state is one of:
          ``done``   -> entry contains the existing job
          ``wait``   -> another thread is creating; wait on event
          ``create`` -> caller is responsible for creating the job
        """
        with self._lock:
            entry = self._data.get(key)
            if entry and entry.get("job", {}).get("id"):
                return "done", None, self.get(key)

            if entry and entry.get("state") == "unknown":
                return "unknown", None, dict(entry)

            event = self._events.get(key)
            if entry and entry.get("state") == "creating":
                if event is None:
                    event = threading.Event()
                    self._events[key] = event
                return "wait", event, dict(entry)

            event = threading.Event()
            self._events[key] = event
            # Intentionally not persisted: a crash leaves no half-created job
            # marker that would block retries forever.
            self._data[key] = {"state": "creating", "created": time.time()}
            return "create", event, dict(self._data[key])

    def complete(self, key: str, job: Dict[str, Any]) -> None:
        with self._lock:
            now = time.time()
            self._data[key] = {
                "state": "done",
                "job": dict(job),
                "job_id": job.get("id"),
                "created": self._data.get(key, {}).get("created", now),
                "updated": now,
            }
            self._save_locked()
            event = self._events.pop(key, None)
        if event:
            event.set()

    def fail(self, key: str) -> None:
        with self._lock:
            entry = self._data.get(key)
            if entry and entry.get("state") == "creating":
                self._data.pop(key, None)
            event = self._events.pop(key, None)
            self._save_locked()
        if event:
            event.set()

    def mark_unknown(self, key: str, message: str) -> None:
        """Persist an ambiguous create result until the user resolves it.

        This is deliberately not treated as a normal failure: the upstream
        service may already have created a paid job even though we never saw
        the response.  A later automatic retry would risk a duplicate charge.
        """
        with self._lock:
            now = time.time()
            entry = self._data.get(key) or {}
            self._data[key] = {
                "state": "unknown",
                "error": str(message or "CreateBy-Ergebnis unklar."),
                "created": entry.get("created", now),
                "updated": now,
            }
            self._save_locked()
            event = self._events.pop(key, None)
        if event:
            event.set()

    def forget(self, key: str) -> bool:
        """Remove an unresolved/failed entry after explicit user confirmation.

        Successfully created jobs are never removed here, so idempotency for
        real paid jobs survives a reset click.
        """
        with self._lock:
            entry = self._data.get(key)
            if not entry:
                return False
            if entry.get("state") == "done" or entry.get("job", {}).get("id"):
                return False
            self._data.pop(key, None)
            event = self._events.pop(key, None)
            self._save_locked()
        if event:
            event.set()
        return True

    def recent(self, limit: int = 20) -> list:
        with self._lock:
            items = []
            for entry in self._data.values():
                job = entry.get("job")
                if isinstance(job, dict) and job.get("id"):
                    copy = dict(job)
                    copy["_updated"] = entry.get("updated")
                    items.append(copy)
            items.sort(key=lambda x: float(x.get("_updated") or 0), reverse=True)
            return items[: max(1, int(limit))]


class JobService:
    """Validates limits and creates at most one job per client_request_id."""

    def __init__(
        self,
        client: Any,
        ledger: JobLedger,
        *,
        max_text_chars: int = MAX_TEXT_CHARS,
    ) -> None:
        self.client = client
        self.ledger = ledger
        self.max_text_chars = max(1, int(max_text_chars))

    def _validate_limits(self, text: str) -> Dict[str, Any]:
        info = self.client.max_length()
        max_length = int(info.get("max_length") or 0)
        if max_length > 0 and len(text) > max_length:
            raise TTSForFreeError(
                "Der Text ist zu lang: %d Zeichen, erlaubt sind aktuell %d."
                % (len(text), max_length),
                status=400,
                code="text_too_long",
                payload={"max_length": max_length, "length": len(text)},
            )
        remaining = info.get("remaining_characters")
        if isinstance(remaining, int) and remaining > 0 and len(text) > remaining:
            raise TTSForFreeError(
                "Das Zeichenkontingent reicht nicht: %d Zeichen übrig, Text hat %d."
                % (remaining, len(text)),
                status=400,
                code="quota_exceeded",
                payload={"remaining_characters": remaining, "length": len(text)},
            )
        return info

    def create_job(
        self,
        text: str,
        voice: str,
        *,
        pitch: Optional[float] = None,
        client_request_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        text = str(text or "").strip()
        voice = str(voice or "").strip()
        if not text:
            raise TTSForFreeError(
                "Bitte einen Text für die Sprachausgabe angeben.",
                status=400,
                code="empty_text",
            )
        if not voice:
            raise TTSForFreeError(
                "Bitte eine Stimme auswählen.",
                status=400,
                code="empty_voice",
            )
        if len(text) > self.max_text_chars:
            raise TTSForFreeError(
                "Der Text ist zu lang für einen einzelnen Auftrag.",
                status=400,
                code="text_too_long",
                payload={"length": len(text), "max_length": self.max_text_chars},
            )

        key = str(client_request_id or "").strip()[:200]
        if not key:
            # The browser always sends one.  For direct API callers without an
            # id we deliberately do not deduplicate unrelated jobs.
            key = "anon-%d-%d" % (int(time.time() * 1000), id(text) & 0xFFFFFF)

        # Fast path: an identical request already produced a paid job.
        existing = self.ledger.get(key)
        if existing and isinstance(existing.get("job"), dict) and existing["job"].get("id"):
            return {"job": existing["job"], "deduplicated": True}

        # Max length is a live value.  It is re-queried for every new job.
        info = self._validate_limits(text)

        waits = 0
        while True:
            state, event, entry = self.ledger.begin(key)
            if state == "done" and entry and isinstance(entry.get("job"), dict):
                return {"job": entry["job"], "deduplicated": True}
            if state == "unknown":
                previous = (entry or {}).get("error") or "CreateBy-Ergebnis unklar."
                raise TTSForFreeError(
                    "Der vorherige CreateBy-Auftrag konnte nicht eindeutig "
                    "geklärt werden. Bitte die letzten Aufträge prüfen oder "
                    "den Auftrag in den Einstellungen ausdrücklich vergessen. "
                    "Details: %s" % previous,
                    status=409,
                    code="ambiguous_previous_job",
                    ambiguous=True,
                )
            if state == "wait" and event is not None:
                waits += 1
                if waits > CREATE_WAIT_LIMIT:
                    raise TTSForFreeError(
                        "Ein anderer Auftrag mit derselben Anfrage hängt noch. "
                        "Bitte kurz warten und es dann erneut versuchen.",
                        status=409,
                        code="create_wait_timeout",
                    )
                event.wait(timeout=CREATE_WAIT_SECONDS)
                continue
            if state != "create":
                # Defensive: a malformed entry should not loop forever.
                raise TTSForFreeError(
                    "Der TTSForFree-Auftrag konnte nicht vorbereitet werden.",
                    status=500,
                    code="ledger_error",
                )

            try:
                job = self.client.create(text, voice, pitch=pitch)
                if not isinstance(job, dict) or not job.get("id") or int(job["id"]) <= 0:
                    raise TTSForFreeError(
                        (job or {}).get("message") or "Keine gültige TTSForFree-Job-ID.",
                        status=502,
                        code="job_rejected",
                    )
            except TTSForFreeError as error:
                if getattr(error, "ambiguous", False):
                    self.ledger.mark_unknown(key, str(error))
                else:
                    self.ledger.fail(key)
                raise
            except Exception:
                self.ledger.fail(key)
                raise

            job = dict(job)
            job["max_length"] = info.get("max_length")
            job["remaining_characters"] = info.get("remaining_characters")
            self.ledger.complete(key, job)
            return {"job": job, "deduplicated": False}


class AudioCache:
    """Download the final MP3 once and serve it from the app's audio folder."""

    ALLOWED_EXT = (".mp3", ".wav", ".ogg", ".m4a", ".webm")

    def __init__(
        self,
        directory: str,
        *,
        max_bytes: int = 64 * 1024 * 1024,
        fetcher: Optional[Callable[[str, int], Tuple[str, bytes]]] = None,
    ) -> None:
        self.directory = directory
        self.max_bytes = max(1024, int(max_bytes))
        self._fetcher = fetcher or self._default_fetcher
        self._guard = threading.Lock()
        self._locks: Dict[str, threading.Lock] = {}
        os.makedirs(self.directory, exist_ok=True)

    def _lock_for(self, job_id: str) -> threading.Lock:
        with self._guard:
            lock = self._locks.get(job_id)
            if lock is None:
                lock = threading.Lock()
                self._locks[job_id] = lock
            return lock

    def _existing(self, job_id: str) -> Optional[str]:
        for ext in self.ALLOWED_EXT:
            path = os.path.join(self.directory, "ttsforfree-%s%s" % (job_id, ext))
            try:
                if os.path.isfile(path) and os.path.getsize(path) > 0:
                    return os.path.basename(path)
            except OSError:
                continue
        return None

    def _default_fetcher(self, url: str, max_bytes: int) -> Tuple[str, bytes]:
        request = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Nacke*Dei/1.0",
                "Accept": "audio/*,application/octet-stream;q=0.5",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                content_type = response.headers.get("Content-Type", "") or ""
                chunks = []
                total = 0
                while True:
                    chunk = response.read(65_536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise TTSForFreeError(
                            "Die Audiodatei ist größer als erlaubt.",
                            status=502,
                            code="audio_too_large",
                        )
                    chunks.append(chunk)
                return content_type, b"".join(chunks)
        except urllib.error.HTTPError as error:
            raise TTSForFreeError(
                "Audio-Download fehlgeschlagen (HTTP %d)." % int(error.code),
                status=502,
                code="audio_download_failed",
            ) from error
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise TTSForFreeError(
                "Audio-Download fehlgeschlagen.",
                status=502,
                code="audio_download_failed",
            ) from error

    def _extension(self, content_type: str, url: str, data: bytes) -> str:
        ctype = (content_type or "").lower()
        if "mpeg" in ctype or "mp3" in ctype:
            return ".mp3"
        if "wav" in ctype or "wave" in ctype:
            return ".wav"
        if "ogg" in ctype:
            return ".ogg"
        if "mp4" in ctype or "m4a" in ctype or "aac" in ctype:
            return ".m4a"
        if "webm" in ctype:
            return ".webm"

        path = urllib.parse.urlparse(url).path.lower()
        for ext in self.ALLOWED_EXT:
            if path.endswith(ext):
                return ext

        if data.startswith(b"ID3") or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
            return ".mp3"
        if data.startswith(b"RIFF"):
            return ".wav"
        if data.startswith(b"OggS"):
            return ".ogg"
        if len(data) >= 12 and data[4:8] == b"ftyp":
            return ".m4a"
        return ".mp3"

    def ensure(self, job_id: Any, url: str) -> Optional[str]:
        """Return the local filename, downloading only once.  Raises on failure."""
        jid = re.sub(r"\D", "", str(job_id or ""))
        if not jid:
            raise TTSForFreeError(
                "Ungültige Job-ID für den Audio-Download.",
                status=400,
                code="bad_job_id",
            )
        if not url or not str(url).lower().startswith(("http://", "https://")):
            raise TTSForFreeError(
                "Keine gültige Audio-URL erhalten.",
                status=502,
                code="audio_download_failed",
            )

        existing = self._existing(jid)
        if existing:
            return existing

        lock = self._lock_for(jid)
        with lock:
            existing = self._existing(jid)
            if existing:
                return existing

            content_type, data = self._fetcher(str(url), self.max_bytes)
            if not data:
                raise TTSForFreeError(
                    "Die Audio-Datei ist leer.",
                    status=502,
                    code="audio_download_failed",
                )
            if len(data) > self.max_bytes:
                raise TTSForFreeError(
                    "Die Audiodatei ist größer als erlaubt.",
                    status=502,
                    code="audio_too_large",
                )

            ext = self._extension(content_type, str(url), data)
            final = os.path.join(self.directory, "ttsforfree-%s%s" % (jid, ext))
            fd, tmp = tempfile.mkstemp(
                prefix=".ttsforfree-audio-", suffix=".part", dir=self.directory
            )
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, final)
            finally:
                try:
                    if os.path.exists(tmp):
                        os.remove(tmp)
                except OSError:
                    pass
            return os.path.basename(final)

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
TTSForFree API client (server-side only)
========================================
This module is deliberately dependency-free (Python standard library only) and
is used by ``server.py``.  The browser never sees ``TTSFORFREE_API_KEY``.

Public API (selected methods):
    TTSForFreeClient.languages()
    TTSForFreeClient.max_length()
    TTSForFreeClient.voices(language, voice_type="singlevoice")
    TTSForFreeClient.favorites()
    TTSForFreeClient.custom_voices()
    TTSForFreeClient.voice_detail(voice)
    TTSForFreeClient.create(text, voice, pitch=None)
    TTSForFreeClient.status(job_id)
    TTSForFreeClient.history(job_type="Tts")
    TTSForFreeClient.job_detail(job_id)

The client parses the real response envelopes defensively.  It does not invent
fields: if a field is absent, the normalised result simply omits/returns None.
"""

from __future__ import annotations

import datetime as _dt
import email.utils
import json
import math
import os
import random
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

DEFAULT_BASE_URL = "https://api.ttsforfree.com"
DEFAULT_TIMEOUT = 25.0
DEFAULT_MAX_RETRIES = 3
DEFAULT_MAX_RETRY_DELAY = 30.0

SUCCESS_STATUSES = {
    "SUCCESS", "SUCCEEDED", "COMPLETED", "COMPLETE", "DONE", "FINISHED",
}
ERROR_STATUSES = {
    "ERROR", "FAILED", "FAILURE", "CANCELLED", "CANCELED", "REJECTED",
    "ABORTED", "TIMEOUT", "TIMED_OUT",
}
PENDING_STATUSES = {
    "PENDING", "QUEUED", "QUEUE", "PROCESSING", "RUNNING", "GENERATING",
    "MERGING", "MERGE", "WAITING", "IN_PROGRESS", "INPROGRESS", "CREATED",
    "STARTED", "REQUESTED", "SUBMITTED",
}


class TTSForFreeError(Exception):
    """Safe, user-facing error.  Never contains the API key."""

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        code: str = "ttsforfree_error",
        retry_after: Optional[float] = None,
        payload: Optional[dict] = None,
        ambiguous: bool = False,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.retry_after = retry_after
        self.payload = payload or {}
        # True when a POST may have reached the upstream service but we do not
        # know whether it created a paid job (network loss / 5xx after send).
        self.ambiguous = bool(ambiguous)

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"ok": False, "error": str(self), "code": self.code}
        if self.status is not None:
            out["status"] = int(self.status)
        if self.retry_after is not None:
            out["retry_after"] = max(0.0, float(self.retry_after))
        if self.ambiguous:
            out["ambiguous"] = True
        return out


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def load_env_file(path: str) -> None:
    """Load KEY=VALUE pairs from ``.env`` without overriding the environment.

    The file is optional.  We intentionally do not log values; the API key must
    never end up in logs or browser responses.
    """
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return

    key_re = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        key, sep, value = line.partition("=")
        if not sep:
            continue
        key = key.strip()
        if not key_re.match(key):
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        # Existing environment variables always win.  This makes it possible to
        # override a file value from systemd/docker without editing the file.
        os.environ.setdefault(key, value)


def redact_secret(text: str, secret: Optional[str]) -> str:
    text = str(text or "")
    if secret:
        text = text.replace(secret, "[redacted]")
    # Also redact common header/query spellings even if the exact key changed.
    text = re.sub(r"(?i)(x-api-key\s*[:=]\s*)\S+", r"\1[redacted]", text)
    text = re.sub(r"(?i)(api[_-]?key\s*[:=]\s*)\S+", r"\1[redacted]", text)
    return text


def parse_retry_after(value: Any) -> Optional[float]:
    """Parse Retry-After seconds or an HTTP date.  Returns seconds >= 0."""
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        pass
    try:
        dt = email.utils.parsedate_to_datetime(raw)
        if dt is None:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_dt.timezone.utc)
        return max(0.0, (dt - _dt.datetime.now(_dt.timezone.utc)).total_seconds())
    except Exception:
        return None


def _first_str(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _to_int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        try:
            return int(value)
        except (OverflowError, ValueError):
            return None
    text = str(value).strip().replace(",", "")
    if not text:
        return None
    try:
        # Accept "200", "200.0" and signed values.
        return int(float(text))
    except (TypeError, ValueError):
        return None


def _to_float(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(str(value).strip().replace(",", "."))
        if math.isnan(number) or math.isinf(number):
            return None
        return number
    except (TypeError, ValueError):
        return None


def _to_bool(value: Any, default: Optional[bool] = None) -> Optional[bool]:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("1", "true", "yes", "ja", "on"):
        return True
    if text in ("0", "false", "no", "nein", "off", ""):
        return False
    return default


def _http_url(value: Any) -> str:
    text = _first_str(value)
    if not text:
        return ""
    lower = text.lower()
    if lower.startswith("https://") or lower.startswith("http://"):
        return text
    return ""


def _as_list(value: Any) -> List[Any]:
    return value if isinstance(value, list) else []


def envelope_items(payload: Any) -> List[dict]:
    """Return the item list from the many envelopes used by the API.

    Examples seen in the wild / Swagger:
      {"Id":1,"Data":[{...}]}
      {"Data":{"Voices":[{...}],"Quota":...}}
      {"Data":{"Items":[{...}]}}
      [{...}]
    """
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    if not isinstance(payload, dict):
        return []

    for key in ("Data", "data", "Result", "result"):
        data = payload.get(key)
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict)]
        if isinstance(data, dict):
            for sub in ("Voices", "voices", "Items", "items", "Results", "results", "List", "list"):
                items = data.get(sub)
                if isinstance(items, list):
                    return [x for x in items if isinstance(x, dict)]
            # A single object inside Data (e.g. detail endpoint).
            if any(k in data for k in ("VoiceName", "Voice", "VoiceShortName", "Id")):
                return [data]

    for key in ("Voices", "voices", "Items", "items", "Results", "results", "List", "list"):
        items = payload.get(key)
        if isinstance(items, list):
            return [x for x in items if isinstance(x, dict)]
    return []


def message_from_payload(payload: Any) -> str:
    if isinstance(payload, dict):
        for key in ("Message", "message", "error_description", "error", "title"):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        data = payload.get("Data")
        if isinstance(data, str) and data.strip() and not _http_url(data):
            return data.strip()
    if isinstance(payload, str) and payload.strip():
        return payload.strip()
    return ""


def normalise_status(status_text: Any, status_id: Any = None) -> str:
    """Return one of: pending, success, error."""
    sid = _to_int(status_id)
    if sid == 200:
        return "success"
    if sid is not None and sid < 0:
        return "error"

    text = _first_str(status_text).upper().replace("-", "_").replace(" ", "_")
    if text in SUCCESS_STATUSES:
        return "success"
    if text in ERROR_STATUSES:
        return "error"
    if text in PENDING_STATUSES:
        return "pending"
    if sid is not None:
        # Documented pending/merge states (100, 150) and any other positive
        # numeric state are treated as pending.  This is deliberately
        # conservative: only documented terminal markers stop polling.
        return "pending" if sid >= 0 else "error"
    # Unknown string: keep waiting.  The bounded timeout protects the UI.
    return "pending"


def normalise_job(payload: Any, *, created: bool = False) -> Dict[str, Any]:
    """Normalise GetStatusTTSResponse / CreateBy response."""
    if not isinstance(payload, dict):
        raise TTSForFreeError(
            "TTSForFree lieferte eine unerwartete Antwort.",
            code="invalid_response",
        )

    job_id = _to_int(payload.get("Id"))
    if job_id is None:
        job_id = _to_int(payload.get("JobId"))
    if job_id is None:
        job_id = _to_int(payload.get("jobId"))

    status_text = _first_str(
        payload.get("Status"), payload.get("StatusName"), payload.get("status")
    )
    status_id = _to_int(payload.get("StatusId"))
    if status_id is None:
        status_id = _to_int(payload.get("statusId"))
    if status_id is None and status_text and re.fullmatch(r"-?\d+", status_text):
        status_id = int(status_text)

    # A negative job id is the API's generic failure marker.  Treat it as a
    # terminal error even when no StatusId was supplied.
    if job_id is not None and job_id < 0 and status_id is None:
        status_id = -100

    message = _first_str(
        payload.get("Message"), payload.get("message"), payload.get("Error")
    )

    # Data is usually the final audio URL, but some endpoints wrap it.
    data = payload.get("Data")
    data_obj = data if isinstance(data, dict) else {}
    audio_url = _http_url(
        data if isinstance(data, str) else "",
    ) or _http_url(
        payload.get("FinalAudioUrl")
    ) or _http_url(
        payload.get("AudioUrl")
    ) or _http_url(
        payload.get("ExpectUrl")
    ) or _http_url(
        data_obj.get("FinalAudioUrl")
    ) or _http_url(
        data_obj.get("AudioUrl")
    ) or _http_url(
        data_obj.get("Url")
    )

    state = normalise_status(status_text, status_id)
    if created and not status_text and status_id is None:
        state = "pending"
        status_text = "PENDING"
    if state == "success" and not audio_url:
        # The job is complete but the API did not give us a usable URL.
        state = "error"
        if not message:
            message = "Auftrag abgeschlossen, aber keine Audio-URL erhalten."

    return {
        "id": job_id,
        "status": status_text or ("SUCCESS" if state == "success" else
                                  "ERROR" if state == "error" else "PENDING"),
        "status_id": status_id,
        "state": state,
        "message": message,
        "audio_url": audio_url or None,
        "remote_audio_url": audio_url or None,
        "expect_url": _http_url(payload.get("ExpectUrl")) or None,
        "share_key": _first_str(payload.get("ShareKey")) or None,
        "language": _first_str(payload.get("Language")) or None,
        "cached_audio_reuse": _to_bool(payload.get("CachedAudioReuse")),
        "cached_blocks": _to_int(payload.get("CachedBlocks")),
    }


def normalise_language(item: Any) -> Dict[str, Any]:
    if not isinstance(item, dict):
        return {}
    code = _first_str(
        item.get("Code"), item.get("LanguageCode"), item.get("Value"),
        item.get("value"), item.get("code"),
    )
    name = _first_str(
        item.get("Name"), item.get("name"), item.get("Description"),
    )
    return {
        "code": code,
        "name": name or code,
        "name_vi": _first_str(item.get("NameVi"), item.get("NameVI")) or None,
        "description": _first_str(item.get("Description")) or None,
    }


def normalise_voice(item: Any, *, source: str = "catalog") -> Dict[str, Any]:
    """Normalise a catalog/favorite/custom voice.

    The ``voice`` value is the exact opaque token returned by the API.  It is
    never parsed, shortened, rebuilt or cached across accounts.
    """
    if not isinstance(item, dict):
        return {}
    # FavoriteVoices/GetMyFavorites returns the opaque token in ``Voice``.
    # Catalog/custom endpoints use ``VoiceName``.  Do not let a display field
    # win over the documented token for the current source.
    if source == "favorite":
        token = _first_str(
            item.get("Voice"), item.get("VoiceName"), item.get("VoiceShortName"),
            item.get("VoiceId"), item.get("Token"), item.get("token"),
        )
    else:
        token = _first_str(
            item.get("VoiceName"), item.get("Voice"), item.get("VoiceShortName"),
            item.get("VoiceId"), item.get("Token"), item.get("token"),
        )
    if not token:
        return {}

    name = _first_str(
        item.get("FreindlyName"),  # Swagger contains this typo
        item.get("FriendlyName"),
        item.get("DisplayName"),
        item.get("Name"),
        item.get("VoiceName"),
    )
    tags = item.get("Tags")
    if isinstance(tags, str):
        tags = [x.strip() for x in re.split(r"[,;|]", tags) if x.strip()]
    elif not isinstance(tags, list):
        tags = []

    can_use = _to_bool(item.get("CanUse"), True)

    return {
        "voice": token,
        "name": name or "Unbenannte Stimme",
        "gender": _first_str(item.get("Gender"), item.get("gender")) or None,
        "language": _first_str(
            item.get("LanguageCode"), item.get("Language"), item.get("Lang"),
            item.get("Locale"),
        ) or None,
        "locale": _first_str(item.get("Locale")) or None,
        "country": _first_str(item.get("CountryCode")) or None,
        "accent": _first_str(item.get("Accent")) or None,
        "persona": _first_str(item.get("Persona")) or None,
        "use_case": _first_str(item.get("UseCase")) or None,
        "description": _first_str(item.get("Description")) or None,
        "style_list": _first_str(item.get("StyleList")) or None,
        "tags": tags,
        "review_audio": _http_url(item.get("ReviewAudio"))
        or _http_url(item.get("PreviewUrl"))
        or _http_url(item.get("AudioUrl"))
        or None,
        "can_use": can_use,
        "credits_per_character": _to_float(item.get("BaseCreditsPerCharacter")),
        "total_requests": _to_int(item.get("TotalRequests")) or 0,
        "source": source,
    }


def merge_voice_sources(*groups: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Merge groups by exact token, filling missing metadata.

    Later groups win for the ``source`` field, but missing fields from earlier
    groups are retained.  This lets a favorite voice (which often has less
    metadata) borrow catalog metadata without changing its opaque token.
    """
    merged: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for group in groups:
        for voice in group or []:
            if not isinstance(voice, dict):
                continue
            token = voice.get("voice")
            if not token:
                continue
            if token not in merged:
                merged[token] = dict(voice)
                order.append(token)
                continue
            existing = merged[token]
            for key, value in voice.items():
                if value not in (None, "", [], {}) and existing.get(key) in (None, "", [], {}):
                    existing[key] = value
            # Prefer the newest source label but keep the best metadata.
            if voice.get("source"):
                existing["source"] = voice["source"]
    return [merged[t] for t in order]


def _voice_language_matches(voice: Dict[str, Any], language: str) -> bool:
    code = (voice.get("language") or "").strip().lower()
    wanted = (language or "").strip().lower()
    if not code:
        return False
    if not wanted:
        return True
    if code == wanted:
        return True
    code_base = code.split("-")[0]
    wanted_base = wanted.split("-")[0]
    return bool(code_base and wanted_base and code_base == wanted_base)


def _voice_text(voice: Dict[str, Any]) -> str:
    # The opaque voice token is never part of ranking text: a token may
    # coincidentally contain words like "young" or "old", but it is not
    # metadata and must not influence the default-voice choice.
    name = voice.get("name")
    if str(name or "") == str(voice.get("voice") or ""):
        name = ""
    parts = [
        name, voice.get("gender"), voice.get("persona"),
        voice.get("use_case"), voice.get("description"), voice.get("accent"),
        voice.get("style_list"), " ".join(voice.get("tags") or []),
    ]
    return " ".join(str(p) for p in parts if p).lower()


def _contains_any_word(text: str, words: Iterable[str]) -> bool:
    """True when one of ``words`` appears as a whole word in ``text``."""
    if not text:
        return False
    pattern = r"(?<![a-zäöüß])(?:%s)(?![a-zäöüß])" % "|".join(
        re.escape(word.lower()) for word in words if word
    )
    return bool(pattern and re.search(pattern, text.lower()))


def score_voice_for_profile(
    voice: Dict[str, Any], language: str = "de-DE",
    profile: str = "young-german-woman",
) -> Optional[float]:
    """Score one voice for the requested default profile.

    Returns ``None`` when the voice must not be used for this profile.  The
    function never assumes that a missing field means a match.
    """
    if not isinstance(voice, dict) or not voice.get("voice"):
        return None
    if voice.get("can_use") is False:
        return None
    if not _voice_language_matches(voice, language):
        return None

    text = _voice_text(voice)
    gender = (voice.get("gender") or "").strip().lower()
    female_markers = ("female", "weiblich", "woman", "frau", "f", "w")
    is_female = any(marker == gender or gender.startswith(marker + " ")
                    or gender.startswith(marker + "/") for marker in female_markers)
    if not is_female:
        # The requested default profile is explicitly a woman.  Unknown or
        # neutral metadata must not silently select a male/neutral voice.
        return None

    score = 100.0  # language and female match are mandatory

    code = (voice.get("language") or "").lower()
    wanted = (language or "").lower()
    if wanted and code == wanted:
        score += 12.0
    elif wanted.startswith("de") and code.startswith("de-"):
        score += 6.0

    score += 50.0

    source = (voice.get("source") or "").lower()
    if source == "favorite":
        score += 12.0
    elif source == "custom":
        score += 9.0

    if profile == "young-german-woman":
        if any(k in text for k in (
            "young woman", "young female", "junge frau", "junge erwachsene",
            "junge erwachsener", "young adult", "young lady",
        )):
            score += 45.0
        if any(k in text for k in (
            "young", "youthful", "youth", "jung", "jugendlich", "teen",
            "teenager", "twenties", "20s",
        )):
            score += 28.0
        if any(k in text for k in ("girl", "mädchen", "maedchen")):
            score += 6.0
        # Word-boundary matching avoids penalising "female" because it
        # contains "male", or "gold" because it contains "old".
        if _contains_any_word(text, (
            "child", "kid", "kind", "kinder", "senior", "elderly", "old",
            "mature", "reif", "alt", "deep", "dark", "male",
        )):
            score -= 30.0
        if any(k in text for k in (
            "friendly", "freundlich", "warm", "soft", "sanft", "natural",
            "natürlich", "conversation", "chat", "assistant", "assistentin",
            "sweet", "süß", "suess", "clear", "klar",
        )):
            score += 7.0

    if voice.get("review_audio"):
        score += 1.0
    if voice.get("credits_per_character") is not None:
        score += 0.5
    try:
        total = max(1, int(voice.get("total_requests") or 1))
        score += min(4.0, math.log10(total + 1) * 1.5)
    except Exception:
        pass
    return score


def pick_default_voice(
    voices: Iterable[Dict[str, Any]],
    language: str = "de-DE",
    profile: str = "young-german-woman",
) -> Dict[str, Any]:
    """Pick the best live voice for the standard profile.

    Favorites/custom voices are part of the candidate set (and get a small
    bonus), but the language and female constraints are mandatory.  Raises a
    safe :class:`TTSForFreeError` if no suitable voice exists.
    """
    best: Optional[Dict[str, Any]] = None
    best_score: Optional[float] = None
    best_reason = ""
    candidates = 0
    for voice in voices or []:
        if not isinstance(voice, dict):
            continue
        score = score_voice_for_profile(voice, language=language, profile=profile)
        if score is None:
            continue
        candidates += 1
        if best_score is None or score > best_score:
            best = voice
            best_score = score
            gender = (voice.get("gender") or "").lower()
            young = any(k in _voice_text(voice) for k in (
                "young", "youthful", "youth", "jung", "jugendlich", "teen",
                "teenager", "young adult",
            ))
            reasons = []
            if gender:
                reasons.append("Geschlecht: %s" % voice.get("gender"))
            reasons.append("Sprache: %s" % (voice.get("language") or language))
            if young:
                reasons.append("Metadaten deuten auf eine junge Stimme")
            if voice.get("source") in ("favorite", "custom"):
                reasons.append("aus deinen %s" %
                               ("Favoriten" if voice.get("source") == "favorite"
                                else "eigenen Stimmen"))
            best_reason = " · ".join(reasons)

    if not best or best_score is None:
        raise TTSForFreeError(
            "Keine passende deutsche Frauenstimme in der Live-Stimmenliste gefunden. "
            "Bitte in den Einstellungen eine Stimme auswählen.",
            status=404,
            code="no_voice",
        )

    return {
        "voice": best,
        "score": round(best_score, 2),
        "reason": best_reason or "Beste verfügbare deutsche Frauenstimme",
        "candidates": candidates,
        "profile": profile,
        "language": language,
    }


def normalise_history_item(item: Any) -> Dict[str, Any]:
    if not isinstance(item, dict):
        return {}
    final_url = _http_url(item.get("FinalAudioUrl")) or _http_url(item.get("AudioUrl"))
    status_id = _to_int(item.get("StatusId"))
    status_name = _first_str(item.get("StatusName"))
    job = normalise_job({
        "Id": item.get("Id"),
        "Status": status_name,
        "StatusId": status_id,
        "Message": item.get("Message"),
        "Data": final_url,
        "FinalAudioUrl": final_url,
    })
    return {
        "id": job.get("id"),
        "status": status_name or job.get("status"),
        "status_id": status_id,
        "state": job.get("state"),
        "audio_url": final_url or None,
        "total_blocks": _to_int(item.get("TotalBlocks")) or 0,
        "created": _first_str(item.get("CreatedDate")) or None,
        "modified": _first_str(item.get("ModifiedDate")) or None,
        "message": _first_str(item.get("Message")) or None,
    }


# ---------------------------------------------------------------------------
# HTTP client
# ---------------------------------------------------------------------------

class TTSForFreeClient:
    """Small, testable TTSForFree client.

    ``transport`` is injectable for tests.  It receives a
    :class:`urllib.request.Request` and returns ``(status, headers, body)``.
    ``sleep`` and ``rng`` are also injectable so retry/backoff tests run fast.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        max_retry_delay: float = DEFAULT_MAX_RETRY_DELAY,
        transport: Optional[Callable[[urllib.request.Request], Tuple[int, Dict[str, str], bytes]]] = None,
        sleep: Optional[Callable[[float], None]] = None,
        rng: Optional[Callable[[], float]] = None,
    ) -> None:
        self.api_key = (
            api_key if api_key is not None
            else os.environ.get("TTSFORFREE_API_KEY", "")
        ).strip()
        self.base_url = (
            base_url or os.environ.get("TTSFORFREE_BASE_URL") or DEFAULT_BASE_URL
        ).rstrip("/")
        self.timeout = max(1.0, float(timeout))
        self.max_retries = max(0, int(max_retries))
        self.max_retry_delay = max(1.0, float(max_retry_delay))
        self._transport = transport or self._urlopen_transport
        self._sleep = sleep or time.sleep
        self._rng = rng or random.random

    @property
    def configured(self) -> bool:
        """True when an API key is present; never exposes the key itself."""
        return bool(self.api_key)

    # -- transport -----------------------------------------------------
    def _urlopen_transport(
        self, request: urllib.request.Request
    ) -> Tuple[int, Dict[str, str], bytes]:
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                body = response.read(10_000_000)
                headers = {k: v for k, v in response.headers.items()}
                return int(response.status), headers, body
        except urllib.error.HTTPError as error:
            try:
                body = error.read(2_000_000)
            except Exception:
                body = b""
            headers = {k: v for k, v in (error.headers.items() if error.headers else [])}
            return int(error.code), headers, body
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise TTSForFreeError(
                "TTSForFree ist nicht erreichbar. Bitte Internetverbindung prüfen.",
                code="network_error",
            ) from error

    # -- request -------------------------------------------------------
    def _request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Dict[str, Any]] = None,
        body: Optional[dict] = None,
    ) -> Any:
        if not self.api_key:
            raise TTSForFreeError(
                "TTSFORFREE_API_KEY ist nicht gesetzt. Bitte in .env eintragen "
                "und den Server neu starten.",
                status=503,
                code="not_configured",
            )

        url = self.base_url + path
        if query:
            clean_query = {
                k: v for k, v in query.items() if v is not None and v != ""
            }
            if clean_query:
                url += "?" + urllib.parse.urlencode(clean_query)

        payload = None
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")

        headers = {
            "X-API-Key": self.api_key,
            "Accept": "application/json",
            "User-Agent": "Nacke*Dei/1.0 (+https://ttsforfree.com)",
        }
        if payload is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"

        # Only GET/HEAD requests are safe to repeat automatically.  A POST
        # CreateBy that loses its response may already have created a paid job;
        # retrying it automatically could charge the user twice.
        idempotent = method.upper() in ("GET", "HEAD", "OPTIONS")

        last_error: Optional[TTSForFreeError] = None
        for attempt in range(self.max_retries + 1):
            request = urllib.request.Request(
                url, data=payload, headers=headers, method=method.upper()
            )
            try:
                status, response_headers, raw = self._transport(request)
            except TTSForFreeError as error:
                last_error = error
                if not idempotent:
                    raise TTSForFreeError(
                        str(error) or "TTSForFree-Anfrage fehlgeschlagen.",
                        status=error.status,
                        code=error.code or "network_error",
                        retry_after=error.retry_after,
                        ambiguous=True,
                    ) from error
                if attempt >= self.max_retries:
                    raise
                delay = min(
                    self.max_retry_delay,
                    (1.5 ** attempt) + self._rng() * 0.4,
                )
                self._sleep(delay)
                continue
            except Exception as error:  # defensive: never leak the key
                last_error = TTSForFreeError(
                    "TTSForFree-Anfrage fehlgeschlagen.",
                    code="network_error",
                    ambiguous=not idempotent,
                )
                if not idempotent or attempt >= self.max_retries:
                    raise last_error from error
                delay = min(
                    self.max_retry_delay,
                    (1.5 ** attempt) + self._rng() * 0.4,
                )
                self._sleep(delay)
                continue

            header_map = {str(k).lower(): str(v) for k, v in (response_headers or {}).items()}

            if 200 <= status < 300:
                if not raw:
                    return {}
                try:
                    return json.loads(raw.decode("utf-8-sig"))
                except Exception as error:
                    raise TTSForFreeError(
                        "TTSForFree lieferte ungültiges JSON.",
                        status=502,
                        code="invalid_response",
                    ) from error

            retry_after = parse_retry_after(header_map.get("retry-after"))
            if status == 429:
                # If the server asks us to wait longer than our cap, surface it
                # to the browser instead of blocking a local HTTP worker.
                if retry_after is not None and retry_after > self.max_retry_delay:
                    raise TTSForFreeError(
                        "TTSForFree drosselt die Anfragen (429). Bitte kurz warten.",
                        status=429,
                        code="rate_limited",
                        retry_after=retry_after,
                    )
                if attempt < self.max_retries:
                    base = retry_after if retry_after is not None else (2.0 ** attempt)
                    delay = min(self.max_retry_delay, max(0.5, base)) + self._rng() * 0.4
                    self._sleep(delay)
                    continue
                raise TTSForFreeError(
                    "TTSForFree drosselt die Anfragen (429). Bitte kurz warten.",
                    status=429,
                    code="rate_limited",
                    retry_after=retry_after,
                )

            if status >= 500:
                if not idempotent:
                    raise TTSForFreeError(
                        "TTSForFree meldet HTTP %d. Ob der bezahlte Auftrag "
                        "angelegt wurde, ist unklar – bitte zuerst die letzten "
                        "Aufträge prüfen." % status,
                        status=502,
                        code="upstream_error",
                        ambiguous=True,
                    )
                if attempt < self.max_retries:
                    delay = min(
                        self.max_retry_delay,
                        (1.5 ** attempt) + self._rng() * 0.4,
                    )
                    self._sleep(delay)
                    continue
                raise TTSForFreeError(
                    "TTSForFree ist vorübergehend nicht erreichbar (HTTP %d)." % status,
                    status=502,
                    code="upstream_error",
                )

            # Parse an error body for a safe message.  Never include the raw
            # body or request headers in the exception.
            try:
                parsed = json.loads(raw.decode("utf-8-sig")) if raw else {}
            except Exception:
                parsed = {}
            message = redact_secret(message_from_payload(parsed), self.api_key)
            if status in (401, 403):
                raise TTSForFreeError(
                    message or "TTSForFree-API-Key ungültig oder ohne Berechtigung.",
                    status=status,
                    code="api_key_invalid" if status == 401 else "forbidden",
                )
            if status == 404:
                raise TTSForFreeError(
                    message or "TTSForFree-Endpunkt nicht gefunden.",
                    status=404,
                    code="not_found",
                )
            raise TTSForFreeError(
                message or "TTSForFree-Anfrage abgelehnt (HTTP %d)." % status,
                status=status,
                code="bad_request" if 400 <= status < 500 else "upstream_error",
            )

        if last_error:
            raise last_error
        raise TTSForFreeError("TTSForFree-Anfrage fehlgeschlagen.", code="unknown")

    # -- endpoints -----------------------------------------------------
    def languages(self) -> List[Dict[str, Any]]:
        payload = self._request("GET", "/api/Common/GetListLanguage")
        out = []
        for item in envelope_items(payload):
            language = normalise_language(item)
            if language.get("code"):
                out.append(language)
        return out

    def max_length(self) -> Dict[str, Any]:
        payload = self._request("GET", "/api/Common/GetConfigMaxLength")
        if not isinstance(payload, dict):
            raise TTSForFreeError(
                "Unerwartete Antwort für GetConfigMaxLength.",
                status=502,
                code="invalid_response",
            )
        data = payload.get("Data")
        # Defensive: some deployments wrap Data as {"MaxLength": ...}.
        if isinstance(data, dict):
            max_len = _to_int(data.get("MaxLength"))
            if max_len is None:
                max_len = _to_int(data.get("Data"))
        else:
            max_len = _to_int(data)
        return {
            "max_length": max(0, max_len or 0),
            "remaining_characters": _to_int(payload.get("RemainingCharacters")),
            "refresh_time": _first_str(payload.get("RefreshTime")) or None,
            "limit_blocks_multi_voice": _to_int(payload.get("LimitBlocksMultiVoice")),
            "limit_ocr_high_quality": _to_int(payload.get("LimitOcrHighQuality")),
            "is_vip": _to_bool(payload.get("IsVIPUser")),
            "message": _first_str(payload.get("Message")) or None,
        }

    def voices(
        self, language: str, voice_type: str = "singlevoice"
    ) -> List[Dict[str, Any]]:
        payload = self._request(
            "GET",
            "/api/Common/GetListVoice",
            query={
                "lang": language,
                "type": voice_type or "singlevoice",
                "details": "true",
                "page": 1,
                "pageSize": 0,
            },
        )
        out = []
        for item in envelope_items(payload):
            voice = normalise_voice(item, source="catalog")
            if voice:
                out.append(voice)
        return out

    def favorites(self) -> List[Dict[str, Any]]:
        payload = self._request("GET", "/api/FavoriteVoices/GetMyFavorites")
        out = []
        for item in envelope_items(payload):
            voice = normalise_voice(item, source="favorite")
            if voice:
                out.append(voice)
        return out

    def custom_voices(self) -> List[Dict[str, Any]]:
        payload = self._request("GET", "/api/CustomVoices/GetMyVoices")
        out = []
        for item in envelope_items(payload):
            voice = normalise_voice(item, source="custom")
            if voice:
                out.append(voice)
        return out

    def voice_detail(self, voice: str) -> Dict[str, Any]:
        payload = self._request(
            "GET",
            "/api/Common/GetVoiceDetail",
            query={"voiceName": voice},
        )
        items = envelope_items(payload)
        if not items and isinstance(payload, dict):
            data = payload.get("Data")
            if isinstance(data, dict):
                items = [data]
        if not items:
            raise TTSForFreeError(
                "Keine Stimmdetail-Daten erhalten.",
                status=404,
                code="not_found",
            )
        detail = normalise_voice(items[0], source="detail")
        if not detail:
            raise TTSForFreeError(
                "Stimmdetail enthält kein Voice-Token.",
                status=502,
                code="invalid_response",
            )
        return detail

    def create(
        self,
        text: str,
        voice: str,
        *,
        pitch: Optional[float] = None,
        callback_url: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"Texts": text, "Voice": voice}
        if pitch is not None:
            body["Pitch"] = max(-100.0, min(100.0, float(pitch)))
        if callback_url:
            body["CallbackUrl"] = callback_url
        payload = self._request("POST", "/api/TTS/CreateBy", body=body)
        job = normalise_job(payload, created=True)
        if job.get("state") == "error" or not job.get("id") or job.get("id") <= 0:
            raise TTSForFreeError(
                job.get("message") or "TTSForFree hat keinen gültigen Auftrag erstellt.",
                status=502,
                code="job_rejected",
                payload=job,
            )
        return job

    def status(self, job_id: int) -> Dict[str, Any]:
        try:
            numeric_id = int(job_id)
        except (TypeError, ValueError):
            raise TTSForFreeError(
                "Ungültige TTSForFree-Job-ID.", status=400, code="bad_job_id"
            )
        if numeric_id <= 0:
            raise TTSForFreeError(
                "Ungültige TTSForFree-Job-ID.", status=400, code="bad_job_id"
            )
        payload = self._request("GET", "/api/TTS/Status/%d" % numeric_id)
        return normalise_job(payload)

    def multi_status(self, job_id: int) -> Dict[str, Any]:
        try:
            numeric_id = int(job_id)
        except (TypeError, ValueError):
            raise TTSForFreeError(
                "Ungültige TTSForFree-Job-ID.", status=400, code="bad_job_id"
            )
        payload = self._request("GET", "/api/TTS/Multi/Status/%d" % numeric_id)
        return normalise_job(payload)

    def history(
        self, job_type: str = "Tts", page: int = 1, page_size: int = 10
    ) -> List[Dict[str, Any]]:
        job_type = job_type if job_type in ("Tts", "Srt") else "Tts"
        try:
            payload = self._request(
                "GET",
                "/api/TTS/GetHistory",
                query={"page": max(1, int(page)), "pageSize": max(1, min(50, int(page_size)))},
            )
        except TTSForFreeError as error:
            # The public Swagger currently documents GetHistoryMulti, while the
            # developer contract also lists GetHistory.  Fall back only for
            # "endpoint missing", never for auth/rate-limit errors.
            if error.status not in (404, 405):
                raise
            payload = self._request(
                "GET",
                "/api/TTS/GetHistoryMulti",
                query={
                    "jobType": job_type,
                    "page": max(1, int(page)),
                    "pageSize": max(1, min(50, int(page_size))),
                },
            )
        out = []
        for item in envelope_items(payload):
            history = normalise_history_item(item)
            if history.get("id") is not None:
                out.append(history)
        return out

    def job_detail(self, job_id: int) -> Dict[str, Any]:
        payload = self._request(
            "GET",
            "/api/TTS/GetJobTTSDetail",
            query={"jobId": int(job_id)},
        )
        data = payload.get("Data") if isinstance(payload, dict) else None
        if isinstance(data, dict):
            return normalise_history_item(data)
        return {}

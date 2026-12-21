#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Tests for the paid-job ledger, idempotent service and audio cache."""

import os
import sys
import tempfile
import threading
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from ttsforfree_client import TTSForFreeError  # noqa: E402
import ttsforfree_service  # noqa: E402
from ttsforfree_service import AudioCache, JobLedger, JobService  # noqa: E402


class FakeClient:
    def __init__(self, *, delay=0.0, ambiguous=False):
        self.delay = delay
        self.ambiguous = ambiguous
        self.create_calls = 0
        self._lock = threading.Lock()

    def max_length(self):
        return {"max_length": 10_000, "remaining_characters": 9_000}

    def create(self, text, voice, *, pitch=None):
        with self._lock:
            self.create_calls += 1
            call_number = self.create_calls
        if self.delay:
            time.sleep(self.delay)
        if self.ambiguous:
            raise TTSForFreeError(
                "connection lost after send",
                status=502,
                code="upstream_error",
                ambiguous=True,
            )
        return {
            "id": 1000 + call_number,
            "state": "pending",
            "status": "PENDING",
            "message": "",
            "audio_url": None,
            "remote_audio_url": None,
        }


class LedgerTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ledger_path = os.path.join(self.tmp.name, "ledger.json")
        self.ledger = JobLedger(self.ledger_path)

    def tearDown(self):
        self.tmp.cleanup()

    def test_duplicate_request_reuses_paid_job(self):
        client = FakeClient()
        service = JobService(client, self.ledger)
        first = service.create_job("Hallo", "v1:opaque", client_request_id="req-1")
        second = service.create_job("Hallo", "v1:opaque", client_request_id="req-1")
        self.assertFalse(first["deduplicated"])
        self.assertTrue(second["deduplicated"])
        self.assertEqual(first["job"]["id"], second["job"]["id"])
        self.assertEqual(client.create_calls, 1)

    def test_concurrent_duplicate_creates_only_one_job(self):
        client = FakeClient(delay=0.08)
        service = JobService(client, self.ledger)
        results = []
        errors = []
        ready = threading.Barrier(5)

        def worker():
            try:
                ready.wait(timeout=2)
                results.append(
                    service.create_job("Hallo", "v1:opaque", client_request_id="same-id")
                )
            except Exception as error:  # pragma: no cover - diagnostic
                errors.append(error)

        threads = [threading.Thread(target=worker) for _ in range(5)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=5)

        self.assertFalse(errors, errors)
        self.assertEqual(len(results), 5)
        self.assertEqual(client.create_calls, 1)
        self.assertEqual(len({item["job"]["id"] for item in results}), 1)
        self.assertEqual(sum(1 for item in results if not item["deduplicated"]), 1)

    def test_ambiguous_create_blocks_retry_until_explicit_forget(self):
        client = FakeClient(ambiguous=True)
        service = JobService(client, self.ledger)
        with self.assertRaises(TTSForFreeError) as first:
            service.create_job("Hallo", "v1:opaque", client_request_id="ambiguous-1")
        self.assertTrue(first.exception.ambiguous)
        self.assertEqual(client.create_calls, 1)
        self.assertEqual(self.ledger.get("ambiguous-1")["state"], "unknown")

        # A duplicate click must not pay twice while the result is unresolved.
        with self.assertRaises(TTSForFreeError) as second:
            service.create_job("Hallo", "v1:opaque", client_request_id="ambiguous-1")
        self.assertEqual(second.exception.code, "ambiguous_previous_job")
        self.assertEqual(client.create_calls, 1)

        self.assertTrue(self.ledger.forget("ambiguous-1"))
        self.assertFalse(self.ledger.forget("ambiguous-1"))
        client.ambiguous = False
        resolved = service.create_job("Hallo", "v1:opaque",
                                      client_request_id="ambiguous-1")
        self.assertFalse(resolved["deduplicated"])
        self.assertEqual(client.create_calls, 2)

    def test_stuck_creator_does_not_wait_forever(self):
        self.ledger._data["stuck"] = {"state": "creating", "created": time.time()}
        self.ledger._events["stuck"] = threading.Event()
        service = JobService(FakeClient(), self.ledger)
        old_wait, old_limit = (ttsforfree_service.CREATE_WAIT_SECONDS,
                               ttsforfree_service.CREATE_WAIT_LIMIT)
        ttsforfree_service.CREATE_WAIT_SECONDS = 0.01
        ttsforfree_service.CREATE_WAIT_LIMIT = 2
        started = time.time()
        try:
            with self.assertRaises(TTSForFreeError) as ctx:
                service.create_job("Hallo", "v1:opaque", client_request_id="stuck")
        finally:
            ttsforfree_service.CREATE_WAIT_SECONDS = old_wait
            ttsforfree_service.CREATE_WAIT_LIMIT = old_limit
        self.assertEqual(ctx.exception.code, "create_wait_timeout")
        self.assertLess(time.time() - started, 2.0)

    def test_unknown_state_survives_reload(self):
        self.ledger.mark_unknown("req-x", "unknown result")
        reloaded = JobLedger(self.ledger_path)
        entry = reloaded.get("req-x")
        self.assertIsNotNone(entry)
        self.assertEqual(entry["state"], "unknown")

    def test_done_job_is_not_removed_by_forget(self):
        client = FakeClient()
        service = JobService(client, self.ledger)
        service.create_job("Hallo", "v1:opaque", client_request_id="done-1")
        self.assertFalse(self.ledger.forget("done-1"))
        self.assertEqual(self.ledger.get("done-1")["state"], "done")

    def test_live_max_length_is_enforced(self):
        class ShortClient(FakeClient):
            def max_length(self):
                return {"max_length": 3, "remaining_characters": 3}

        service = JobService(ShortClient(), self.ledger)
        with self.assertRaises(TTSForFreeError) as ctx:
            service.create_job("zu lang", "v1:opaque", client_request_id="long-1")
        self.assertEqual(ctx.exception.code, "text_too_long")


class AudioCacheTestCase(unittest.TestCase):
    def test_audio_is_downloaded_only_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []

            def fetcher(url, max_bytes):
                calls.append((url, max_bytes))
                return "audio/mpeg", b"ID3" + b"\x00" * 32

            cache = AudioCache(tmp, fetcher=fetcher)
            first = cache.ensure(42, "https://cdn.example.test/42.mp3")
            second = cache.ensure(42, "https://cdn.example.test/42.mp3")
            self.assertEqual(first, second)
            self.assertEqual(first, "ttsforfree-42.mp3")
            self.assertEqual(len(calls), 1)
            with open(os.path.join(tmp, first), "rb") as handle:
                self.assertTrue(handle.read().startswith(b"ID3"))

    def test_invalid_audio_url_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = AudioCache(tmp, fetcher=lambda url, size: ("audio/mpeg", b"x"))
            with self.assertRaises(TTSForFreeError):
                cache.ensure(1, "file:///etc/passwd")


if __name__ == "__main__":
    unittest.main()

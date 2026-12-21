#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Regressionstests für die kostenlose edge-tts-Sprachausgabe.

Die Tests sprechen nie mit Microsoft.  Ein kleiner Fake ersetzt edge-tts und
schreibt echte Bytes in die temporäre Audiodatei; damit lassen sich
Voice-Validierung, atomarer Cache und der espeak-Fallback prüfen.
"""

import json
import os
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402


class EdgeVoiceConfigTests(unittest.TestCase):
    def test_defaults_use_the_free_german_female_voice(self):
        self.assertEqual(server.DEFAULT_CONFIG["tts_provider"], "edge")
        self.assertEqual(server.DEFAULT_CONFIG["tts_voice"], "de-DE-TanjaNeural")
        self.assertEqual(server.DEFAULT_CONFIG["tts_rate"], "+5%")
        self.assertTrue(server.DEFAULT_CONFIG["voice_enabled"])

    def test_voice_normalisation_rejects_invalid_and_legacy_names(self):
        self.assertEqual(server.normalize_edge_voice("de-DE-TanjaNeural"),
                         "de-DE-TanjaNeural")
        self.assertEqual(server.normalize_edge_voice("de-de-tanjaneural"),
                         "de-DE-TanjaNeural")
        self.assertEqual(server.normalize_edge_voice("de-DE-ZarlaNeural"),
                         "de-DE-TanjaNeural")
        self.assertEqual(server.normalize_edge_voice("de-DE-KatjaNeural"),
                         "de-DE-TanjaNeural")
        self.assertEqual(server.normalize_edge_voice("de-DE-ConradNeural"),
                         "de-DE-ChristophNeural")
        self.assertEqual(server.normalize_edge_voice(""),
                         "de-DE-TanjaNeural")
        self.assertEqual(server.normalize_edge_voice("quatsch"),
                         "de-DE-TanjaNeural")

    def test_rate_normalisation_keeps_sign_and_clamps(self):
        self.assertEqual(server.normalize_edge_rate("+5%"), "+5%")
        self.assertEqual(server.normalize_edge_rate("-12%"), "-12%")
        self.assertEqual(server.normalize_edge_rate("0"), "+0%")
        self.assertEqual(server.normalize_edge_rate("200%"), "+100%")
        self.assertEqual(server.normalize_edge_rate("-200%"), "-50%")
        self.assertEqual(server.normalize_edge_rate("schnell"), "+5%")

    def test_load_config_repairs_an_old_config_without_touching_the_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump({
                    "tts_provider": "kaputt",
                    "tts_voice": "de-DE-ZarlaNeural",
                    "tts_rate": "unbekannt",
                    "voice_enabled": "false",
                }, handle)
            with mock.patch.object(server, "CONFIG", path):
                cfg = server.load_config()
            self.assertEqual(cfg["tts_provider"], "edge")
            self.assertEqual(cfg["tts_voice"], "de-DE-TanjaNeural")
            self.assertEqual(cfg["tts_rate"], "+5%")
            self.assertFalse(cfg["voice_enabled"])

    def test_html_lists_only_current_edge_voices(self):
        with open(os.path.join(ROOT, "web", "index.html"),
                  "r", encoding="utf-8") as handle:
            html = handle.read()
        self.assertIn("de-DE-TanjaNeural", html)
        self.assertIn("edge-tts · kostenlos", html)
        self.assertIn("tts-preview", html)
        for invalid in ("de-DE-ZarlaNeural", "de-DE-IngridNeural"):
            self.assertNotIn(invalid, html)


class TtsGenerationTests(unittest.TestCase):
    def _fake_edge(self, *, fail=False):
        calls = []

        class FakeCommunicate:
            def __init__(self, text, voice, rate):
                self.text = text
                self.voice = voice
                self.rate = rate
                calls.append((text, voice, rate))

            async def save(self, path):
                if fail:
                    raise RuntimeError("simulierter Netzwerkfehler")
                with open(path, "wb") as handle:
                    handle.write(b"ID3" + b"\x00" * 2400)

        module = types.ModuleType("edge_tts")
        module.Communicate = FakeCommunicate
        return module, calls

    def test_generate_normalises_voice_and_writes_atomically(self):
        module, calls = self._fake_edge()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(sys.modules, {"edge_tts": module}), \
                mock.patch.object(server, "AUDIODIR", tmp), \
                mock.patch.object(server, "_prune_audio", lambda: None):
            filename, engine = server.tts_generate(
                "Hallo Welt",
                {"tts_voice": "de-DE-ZarlaNeural", "tts_rate": "+5%"},
            )
            self.assertEqual(engine, "edge")
            self.assertTrue(filename.endswith(".mp3"))
            full = os.path.join(tmp, filename)
            self.assertGreater(os.path.getsize(full), 800)
            self.assertEqual(calls, [("Hallo Welt", "de-DE-TanjaNeural", "+5%")])
            self.assertEqual([name for name in os.listdir(tmp)
                              if name.endswith(".part")], [])

            # Der zweite Aufruf kommt aus dem Cache und spricht nicht erneut
            # mit dem Netzwerk.
            again, engine2 = server.tts_generate(
                "Hallo Welt",
                {"tts_voice": "de-DE-TanjaNeural", "tts_rate": "+5%"},
            )
            self.assertEqual((again, engine2), (filename, "edge"))
            self.assertEqual(len(calls), 1)

    def test_generate_uses_espeak_fallback_without_leaving_part_files(self):
        module, calls = self._fake_edge(fail=True)

        def fake_espeak(args, **kwargs):
            self.assertEqual(args[:3], ["espeak-ng", "-v", "de+f3"])
            part = args[6]
            with open(part, "wb") as handle:
                handle.write(b"RIFF" + b"\x00" * 2400)
            return mock.Mock(returncode=0)

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(sys.modules, {"edge_tts": module}), \
                mock.patch.object(server, "AUDIODIR", tmp), \
                mock.patch.object(server, "_prune_audio", lambda: None), \
                mock.patch.object(server.subprocess, "run", side_effect=fake_espeak):
            filename, engine = server.tts_generate(
                "Hallo Welt",
                {"tts_voice": "de-DE-TanjaNeural", "tts_rate": "+5%"},
            )
            self.assertEqual(engine, "espeak")
            self.assertTrue(filename.endswith(".wav"))
            self.assertGreater(os.path.getsize(os.path.join(tmp, filename)), 800)
            self.assertEqual(len(calls), 2)
            self.assertEqual([name for name in os.listdir(tmp)
                              if name.endswith(".part") or name.endswith(".part.wav")],
                             [])

    def test_audio_cache_rejects_a_large_but_invalid_mp3(self):
        with tempfile.TemporaryDirectory() as tmp:
            broken = os.path.join(tmp, "broken.mp3")
            good = os.path.join(tmp, "good.mp3")
            wav = os.path.join(tmp, "good.wav")
            with open(broken, "wb") as handle:
                handle.write(b"not-an-mp3" + b"\x00" * 2000)
            with open(good, "wb") as handle:
                handle.write(b"\xff\xf3" + b"\x00" * 2000)
            with open(wav, "wb") as handle:
                handle.write(b"RIFF" + b"\x00" * 2000)
            part = os.path.join(tmp, ".part")
            with open(part, "wb") as handle:
                handle.write(b"\xff\xf3" + b"\x00" * 2000)
            self.assertFalse(server._audio_file_ok(broken))
            self.assertTrue(server._audio_file_ok(good))
            self.assertTrue(server._audio_file_ok(wav))
            self.assertTrue(server._audio_file_ok(part, "mp3"))

    def test_prune_keeps_recent_part_files_and_limits_audio(self):
        with tempfile.TemporaryDirectory() as tmp:
            now = time.time()
            for index in range(85):
                path = os.path.join(tmp, "a%03d.mp3" % index)
                with open(path, "wb") as handle:
                    handle.write(b"x" * 900)
                os.utime(path, (now - 1000 + index, now - 1000 + index))
            recent = os.path.join(tmp, ".running.part")
            old = os.path.join(tmp, ".abandoned.part")
            with open(recent, "wb") as handle:
                handle.write(b"x")
            with open(old, "wb") as handle:
                handle.write(b"x")
            os.utime(old, (now - 7200, now - 7200))
            with mock.patch.object(server, "AUDIODIR", tmp):
                server._prune_audio()
            mp3s = [name for name in os.listdir(tmp) if name.endswith(".mp3")]
            self.assertEqual(len(mp3s), 80)
            self.assertTrue(os.path.exists(recent))
            self.assertFalse(os.path.exists(old))


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Tests für das Nachrichten-Menü: Bearbeiten, Löschen, Abzweigen, Anhören."""

import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402


def make_session(messages, title="Neue Unterhaltung", sid="20261219-120000-abcd"):
    return {
        "id": sid,
        "title": title,
        "created": "2026-12-19T12:00:00",
        "updated": "2026-12-19T12:00:00",
        "messages": messages,
    }


def sample_messages():
    return [
        {"role": "user", "text": "Erste Frage", "ts": "12:00"},
        {"role": "assistant", "text": "Erste Antwort", "ts": "12:01",
         "raw": "Erste Antwort", "audio": "/api/audio/alt.mp3",
         "tts_provider": "edge", "tts_job": "42", "tts_status": "SUCCESS",
         "tts_error": "kaputt", "tts_warning": "Hinweis"},
        {"role": "user", "text": "Zweite Frage", "ts": "12:02"},
        {"role": "assistant", "text": "Zweite Antwort", "ts": "12:03"},
    ]


class EditMessageTests(unittest.TestCase):
    def test_edit_assistant_message_updates_text_and_invalidates_voice(self):
        sess = make_session(sample_messages(), title="Erste Frage")
        msg = server.edit_session_message(sess, 1, "  Neue Antwort  ")
        self.assertEqual(msg["text"], "Neue Antwort")
        self.assertEqual(msg["raw"], "Neue Antwort")
        for key in ("audio", "tts_job", "tts_provider", "tts_status",
                    "tts_error", "tts_warning"):
            self.assertNotIn(key, msg)

    def test_edit_first_user_message_renames_auto_title_and_keeps_images(self):
        sess = make_session(sample_messages(), title="Erste Frage")
        sess["messages"][0]["images"] = ["data:image/jpeg;base64,AAA"]
        msg = server.edit_session_message(sess, 0, "Ganz neue Frage")
        self.assertEqual(msg["text"], "Ganz neue Frage")
        self.assertEqual(msg["images"], ["data:image/jpeg;base64,AAA"])
        self.assertEqual(sess["title"], "Ganz neue Frage")

    def test_edit_keeps_a_manual_title(self):
        sess = make_session(sample_messages(), title="Mein eigener Titel")
        server.edit_session_message(sess, 0, "Anders formuliert")
        self.assertEqual(sess["title"], "Mein eigener Titel")

    def test_edit_rejects_empty_text_and_bad_indexes(self):
        sess = make_session(sample_messages(), title="Erste Frage")
        with self.assertRaises(ValueError):
            server.edit_session_message(sess, 0, "   ")
        with self.assertRaises(ValueError):
            server.edit_session_message(sess, 99, "Text")
        with self.assertRaises(ValueError):
            server.edit_session_message(sess, -1, "Text")
        with self.assertRaises(ValueError):
            server.edit_session_message(sess, True, "Text")
        self.assertEqual(sess["messages"][0]["text"], "Erste Frage")


class DeleteMessageTests(unittest.TestCase):
    def test_delete_first_user_message_recalculates_auto_title(self):
        sess = make_session(sample_messages(), title="Erste Frage")
        removed = server.delete_session_message(sess, 0)
        self.assertEqual(removed["role"], "user")
        self.assertEqual(len(sess["messages"]), 3)
        self.assertEqual(sess["title"], "Zweite Frage")

    def test_delete_keeps_manual_title_and_handles_empty_session(self):
        sess = make_session(sample_messages(), title="Mein eigener Titel")
        server.delete_session_message(sess, 0)
        self.assertEqual(sess["title"], "Mein eigener Titel")
        for _ in range(3):
            server.delete_session_message(sess, 0)
        self.assertEqual(sess["messages"], [])
        self.assertEqual(sess["title"], "Neue Unterhaltung")

    def test_delete_rejects_bad_index(self):
        sess = make_session(sample_messages())
        with self.assertRaises(ValueError):
            server.delete_session_message(sess, 4)


class BranchSessionTests(unittest.TestCase):
    def test_branch_copies_prefix_into_new_session_and_keeps_original(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(server, "SESSIONS", tmp):
            sess = make_session(sample_messages(), title="Mein Thema")
            sess["agent_id"] = "agent-1"
            server.save_session(sess)
            new = server.branch_session(sess, 2)
            self.assertNotEqual(new["id"], sess["id"])
            self.assertEqual(new["title"], "Mein Thema (Kopie)")
            self.assertEqual(new["agent_id"], "agent-1")
            self.assertEqual([m["text"] for m in new["messages"]],
                             ["Erste Frage", "Erste Antwort", "Zweite Frage"])
            new["messages"][0]["text"] = "verändert"
            self.assertEqual(sess["messages"][0]["text"], "Erste Frage")
            disk = server.load_session(new["id"])
            self.assertEqual(disk["title"], "Mein Thema (Kopie)")
            self.assertEqual(len(disk["messages"]), 3)
            self.assertEqual(len(server.load_session(sess["id"])["messages"]), 4)

    def test_branch_rejects_missing_index(self):
        sess = make_session(sample_messages())
        with self.assertRaises(ValueError):
            server.branch_session(sess, 10)


class MessageTtsTests(unittest.TestCase):
    def test_existing_local_audio_is_reused_without_generation(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(server, "AUDIODIR", tmp):
            with open(os.path.join(tmp, "vorhanden.mp3"), "wb") as handle:
                handle.write(b"\xff\xf3" + b"\x00" * 2000)
            sess = make_session([{
                "role": "assistant", "text": "Hallo",
                "audio": "/api/audio/vorhanden.mp3", "tts_provider": "edge",
            }])
            with mock.patch.object(server, "tts_generate") as gen:
                info = server.message_tts(sess, 0, {})
            gen.assert_not_called()
            self.assertEqual(info, {
                "audio": "/api/audio/vorhanden.mp3",
                "engine": "edge", "provider": "edge", "cached": True,
            })

    def test_missing_audio_is_generated_cached_and_cleans_old_tts_fields(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(server, "AUDIODIR", tmp):
            msg = {
                "role": "assistant", "text": "Hallo **Welt**",
                "audio": "/api/audio/fehlt.mp3", "tts_provider": "ttsforfree",
                "tts_job": "7", "tts_status": "ERROR",
                "tts_error": "alt", "tts_warning": "alt",
            }
            sess = make_session([msg])
            cfg = {"tts_voice": "de-DE-TanjaNeural", "tts_rate": "+5%"}
            with mock.patch.object(server, "tts_generate",
                                   return_value=("neu.mp3", "edge")) as gen:
                info = server.message_tts(sess, 0, cfg)
            self.assertEqual(gen.call_args[0][0], server.clean_for_speech(msg["text"]))
            self.assertEqual(info["audio"], "/api/audio/neu.mp3")
            self.assertEqual(info["provider"], "edge")
            self.assertFalse(info["cached"])
            self.assertEqual(msg["audio"], "/api/audio/neu.mp3")
            self.assertEqual(msg["tts_provider"], "edge")
            for key in ("tts_job", "tts_status", "tts_error", "tts_warning"):
                self.assertNotIn(key, msg)

    def test_remote_audio_url_is_returned_directly(self):
        sess = make_session([{
            "role": "assistant", "text": "Hallo",
            "audio": "https://cdn.example.test/a.mp3", "tts_provider": "ttsforfree",
        }])
        info = server.message_tts(sess, 0, {})
        self.assertTrue(info["cached"])
        self.assertEqual(info["audio"], "https://cdn.example.test/a.mp3")
        self.assertEqual(info["provider"], "ttsforfree")

    def test_message_without_speakable_text_raises_value_error(self):
        sess = make_session([{
            "role": "assistant", "text": "[[BILD: ein roter Apfel]]",
        }])
        with self.assertRaises(ValueError):
            server.message_tts(sess, 0, {})

    def test_failed_generation_gives_clear_runtime_error(self):
        sess = make_session([{"role": "user", "text": "Hallo"}])
        with mock.patch.object(server, "tts_generate", return_value=(None, None)):
            with self.assertRaises(RuntimeError):
                server.message_tts(sess, 0, {})


if __name__ == "__main__":
    unittest.main()

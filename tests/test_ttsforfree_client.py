#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Focused tests for the server-side TTSForFree client.

All tests use a fake transport. They never read a real API key, never touch the
network and never spend credits.
"""

import json
import os
import sys
import unittest
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from ttsforfree_client import (  # noqa: E402
    TTSForFreeClient,
    TTSForFreeError,
    _voice_text,
    normalise_job,
    normalise_language,
    normalise_voice,
    pick_default_voice,
    score_voice_for_profile,
)


def _json_response(payload, status=200, headers=None):
    return status, headers or {}, json.dumps(payload).encode("utf-8")


class ClientTestCase(unittest.TestCase):
    def make_client(self, responses, *, max_retries=0, sleep=None, rng=None):
        calls = []
        queue = list(responses)

        def transport(request):
            calls.append(request)
            if not queue:
                raise AssertionError("unexpected extra request")
            item = queue.pop(0)
            if isinstance(item, Exception):
                raise item
            return item

        client = TTSForFreeClient(
            api_key="test-key-not-real",
            base_url="https://api.example.test",
            timeout=5,
            max_retries=max_retries,
            transport=transport,
            sleep=sleep or (lambda _seconds: None),
            rng=rng or (lambda: 0.0),
        )
        return client, calls

    def test_languages_parses_swagger_envelope(self):
        client, calls = self.make_client([
            _json_response({
                "Id": 1,
                "Message": "Success",
                "Data": [
                    {"Code": "de-DE", "Name": "Deutsch", "NameVi": "Tiếng Đức"},
                    {"Code": "en-US", "Name": "English"},
                ],
            })
        ])
        languages = client.languages()
        self.assertEqual([x["code"] for x in languages], ["de-DE", "en-US"])
        self.assertEqual(languages[0]["name"], "Deutsch")
        self.assertEqual(calls[0].full_url,
                         "https://api.example.test/api/Common/GetListLanguage")
        self.assertEqual(calls[0].headers.get("X-api-key"), "test-key-not-real")

    def test_voices_use_exact_opaque_token_and_live_metadata(self):
        token = "v1:AbC_123-xyz=="
        client, calls = self.make_client([
            _json_response({
                "Data": [{
                    "VoiceName": token,
                    "FreindlyName": "Mia",
                    "LanguageCode": "de-DE",
                    "Gender": "Female",
                    "ReviewAudio": "https://cdn.example.test/mia.mp3",
                    "CanUse": True,
                    "BaseCreditsPerCharacter": 0.42,
                    "Tags": ["young", "friendly"],
                }]
            })
        ])
        voices = client.voices("de-DE", "singlevoice")
        self.assertEqual(voices[0]["voice"], token)
        self.assertEqual(voices[0]["name"], "Mia")
        self.assertEqual(voices[0]["credits_per_character"], 0.42)
        self.assertEqual(voices[0]["tags"], ["young", "friendly"])
        self.assertIn("/api/Common/GetListVoice?", calls[0].full_url)
        self.assertIn("lang=de-DE", calls[0].full_url)
        self.assertIn("type=singlevoice", calls[0].full_url)
        self.assertIn("details=true", calls[0].full_url)
        self.assertIn("pageSize=0", calls[0].full_url)

    def test_create_by_sends_texts_and_voice(self):
        client, calls = self.make_client([
            _json_response({
                "Id": 42,
                "Status": "PENDING",
                "Message": "Queued",
                "Data": None,
            })
        ])
        job = client.create("Hallo Welt", "v1:opaque-token", pitch=12)
        self.assertEqual(job["id"], 42)
        self.assertEqual(job["state"], "pending")
        body = json.loads(calls[0].data.decode("utf-8"))
        self.assertEqual(body, {
            "Texts": "Hallo Welt",
            "Voice": "v1:opaque-token",
            "Pitch": 12.0,
        })
        self.assertTrue(calls[0].full_url.endswith("/api/TTS/CreateBy"))
        self.assertEqual(calls[0].get_method(), "POST")

    def test_status_success_and_terminal_failure(self):
        client, calls = self.make_client([
            _json_response({
                "Id": 7,
                "Status": "SUCCESS",
                "Data": "https://cdn.example.test/7.mp3",
            }),
            _json_response({
                "Id": 8,
                "Status": "ERROR",
                "Message": "Voice rejected",
            }),
        ])
        success = client.status(7)
        self.assertEqual(success["state"], "success")
        self.assertEqual(success["audio_url"], "https://cdn.example.test/7.mp3")
        failed = client.status(8)
        self.assertEqual(failed["state"], "error")
        self.assertEqual(failed["message"], "Voice rejected")
        self.assertTrue(calls[0].full_url.endswith("/api/TTS/Status/7"))
        self.assertTrue(calls[1].full_url.endswith("/api/TTS/Status/8"))

    def test_status_pending_merge_states_keep_waiting(self):
        self.assertEqual(normalise_job({"Id": 1, "Status": "PENDING"})["state"], "pending")
        self.assertEqual(normalise_job({"Id": 1, "Status": "MERGING"})["state"], "pending")
        self.assertEqual(normalise_job({"Id": 1, "Status": "PROCESSING"})["state"], "pending")
        self.assertEqual(
            normalise_job({"Id": 1, "Status": "", "StatusId": 150})["state"],
            "pending",
        )
        self.assertEqual(
            normalise_job({"Id": 1, "Status": "SUCCESS", "StatusId": 200,
                           "Data": "https://cdn.example.test/a.mp3"})["state"],
            "success",
        )
        failed = normalise_job({"Id": 1, "StatusId": -100, "Message": "Nope"})
        self.assertEqual(failed["state"], "error")
        self.assertEqual(failed["message"], "Nope")

    def test_max_length_reads_live_data_integer(self):
        client, _ = self.make_client([
            _json_response({
                "Id": 1,
                "Data": 4321,
                "RemainingCharacters": 1234,
                "LimitBlocksMultiVoice": 10,
                "IsVIPUser": False,
            })
        ])
        info = client.max_length()
        self.assertEqual(info["max_length"], 4321)
        self.assertEqual(info["remaining_characters"], 1234)
        self.assertEqual(info["limit_blocks_multi_voice"], 10)
        self.assertFalse(info["is_vip"])

    def test_429_retry_after_is_honoured(self):
        sleeps = []
        client, calls = self.make_client([
            (429, {"Retry-After": "2"}, b"{}"),
            _json_response({"Id": 1, "Data": [{"Code": "de-DE", "Name": "Deutsch"}]}),
        ], max_retries=2, sleep=sleeps.append)
        languages = client.languages()
        self.assertEqual(languages[0]["code"], "de-DE")
        self.assertEqual(len(calls), 2)
        self.assertGreaterEqual(sleeps[0], 2.0)
        self.assertLessEqual(sleeps[0], 2.5)

    def test_post_network_error_is_not_retried_and_marked_ambiguous(self):
        calls = []

        def transport(request):
            calls.append(request)
            raise TTSForFreeError("connection dropped", code="network_error")

        client = TTSForFreeClient(
            api_key="test-key-not-real",
            base_url="https://api.example.test",
            max_retries=3,
            transport=transport,
            sleep=lambda _seconds: None,
            rng=lambda: 0.0,
        )
        with self.assertRaises(TTSForFreeError) as ctx:
            client.create("Hallo", "v1:opaque")
        self.assertEqual(len(calls), 1)
        self.assertTrue(ctx.exception.ambiguous)
        self.assertEqual(ctx.exception.code, "network_error")

    def test_post_5xx_is_not_retried(self):
        calls = []

        def transport(request):
            calls.append(request)
            return 503, {}, b"unavailable"

        client = TTSForFreeClient(
            api_key="test-key-not-real",
            base_url="https://api.example.test",
            max_retries=3,
            transport=transport,
            sleep=lambda _seconds: None,
            rng=lambda: 0.0,
        )
        with self.assertRaises(TTSForFreeError) as ctx:
            client.create("Hallo", "v1:opaque")
        self.assertEqual(len(calls), 1)
        self.assertTrue(ctx.exception.ambiguous)

    def test_get_5xx_is_retried_carefully(self):
        sleeps = []
        client, calls = self.make_client([
            (503, {}, b"unavailable"),
            _json_response({"Id": 1, "Data": [{"Code": "de-DE", "Name": "Deutsch"}]}),
        ], max_retries=1, sleep=sleeps.append)
        self.assertEqual(client.languages()[0]["code"], "de-DE")
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(sleeps), 1)

    def test_default_voice_prefers_young_german_female(self):
        token = "v1:opaque-young"
        voices = [
            normalise_voice({
                "VoiceName": "v1:male", "FreindlyName": "Hans",
                "LanguageCode": "de-DE", "Gender": "Male",
            }, source="catalog"),
            normalise_voice({
                "VoiceName": "v1:old", "FreindlyName": "Senior Frau",
                "LanguageCode": "de-DE", "Gender": "Female",
                "Description": "elderly mature voice",
            }, source="catalog"),
            normalise_voice({
                "VoiceName": token, "FreindlyName": "Mia",
                "LanguageCode": "de-DE", "Gender": "Female",
                "Persona": "young woman, friendly assistant",
                "ReviewAudio": "https://cdn.example.test/mia.mp3",
                "BaseCreditsPerCharacter": 0.5,
            }, source="catalog"),
            normalise_voice({
                "VoiceName": "v1:english", "FreindlyName": "Emma",
                "LanguageCode": "en-US", "Gender": "Female",
                "Persona": "young woman",
            }, source="catalog"),
        ]
        picked = pick_default_voice(voices, language="de-DE")
        self.assertEqual(picked["voice"]["voice"], token)
        self.assertGreater(picked["score"], 0)
        self.assertEqual(picked["candidates"], 2)  # male + English excluded

    def test_default_voice_ignores_keywords_inside_opaque_token(self):
        token_only = normalise_voice({
            "VoiceName": "v1:young-woman-secret",
            "LanguageCode": "de-DE",
        }, source="catalog")
        # No metadata says young/female, so the token must not invent a bonus.
        self.assertNotIn("young", _voice_text(token_only))
        self.assertEqual(token_only["name"], "v1:young-woman-secret")

    def test_default_voice_requires_explicit_female_metadata(self):
        for gender in (None, "", "Neutral"):
            with self.assertRaises(TTSForFreeError) as ctx:
                pick_default_voice([
                    normalise_voice({
                        "VoiceName": "v1:unknown",
                        "LanguageCode": "de-DE",
                        "Gender": gender,
                        "Persona": "young friendly assistant",
                    }, source="catalog")
                ], language="de-DE")
            self.assertEqual(ctx.exception.code, "no_voice")
        female = normalise_voice({
            "VoiceName": "v1:female", "LanguageCode": "de-DE",
            "Gender": "Female",
        }, source="catalog")
        # "female" contains "male" as a substring; the negative keyword
        # matcher must not penalise an explicitly female voice for that.
        self.assertGreaterEqual(
            score_voice_for_profile(female, language="de-DE"), 150.0)

    def test_default_voice_does_not_invent_token_without_candidate(self):
        with self.assertRaises(TTSForFreeError) as ctx:
            pick_default_voice([
                normalise_voice({"VoiceName": "v1:m", "LanguageCode": "de-DE",
                                 "Gender": "Male"}, source="catalog")
            ], language="de-DE")
        self.assertEqual(ctx.exception.code, "no_voice")

    def test_configured_property_is_boolean_only(self):
        client, _ = self.make_client([])
        self.assertTrue(client.configured)
        self.assertNotIn("test-key-not-real", repr(client.configured))
        unconfigured = TTSForFreeClient(api_key="", transport=lambda req: None)
        self.assertFalse(unconfigured.configured)

    def test_language_and_voice_normalisation_are_defensive(self):
        self.assertEqual(normalise_language({"Code": "de-DE"})["name"], "de-DE")
        self.assertEqual(normalise_voice({"VoiceName": "x"})["name"], "x")
        self.assertEqual(normalise_voice({"VoiceName": "x", "FreindlyName": "Mia"})["name"], "Mia")
        self.assertEqual(normalise_voice({}), {})

    def test_favorite_voice_uses_documented_voice_field_as_token(self):
        favorite = normalise_voice({
            "Voice": "fav:opaque-token",
            "VoiceName": "Anzeigename",
            "FreindlyName": "Mia",
            "LanguageCode": "de-DE",
            "Gender": "Female",
        }, source="favorite")
        self.assertEqual(favorite["voice"], "fav:opaque-token")
        self.assertEqual(favorite["name"], "Mia")
        custom = normalise_voice({
            "VoiceName": "custom:opaque-token",
            "Voice": "ignored-display-value",
            "Name": "Meine Stimme",
        }, source="custom")
        self.assertEqual(custom["voice"], "custom:opaque-token")


if __name__ == "__main__":
    unittest.main()

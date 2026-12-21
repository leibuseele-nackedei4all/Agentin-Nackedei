#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Tests für die lokale ComfyUI-Anbindung (ohne echtes ComfyUI/GPU)."""

import base64
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import comfyui_client  # noqa: E402
import server  # noqa: E402

PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class FakeComfyHandler(BaseHTTPRequestHandler):
    prompt_calls = []
    history_calls = {"n": 0}
    fail_prompt = False
    oom_first = False
    oom_always = False

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, obj, code=200):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/system_stats":
            self._send_json({"system": {"comfyui_version": "test-0.1"}})
            return
        if self.path.startswith("/history/"):
            FakeComfyHandler.history_calls["n"] += 1
            if FakeComfyHandler.oom_always or (
                    FakeComfyHandler.oom_first and FakeComfyHandler.history_calls["n"] == 1):
                self._send_json({
                    "p1": {
                        "status": {
                            "status_str": "error", "completed": False,
                            "messages": [["execution_error", {
                                "exception_message": "Allocation on device",
                            }]],
                        },
                        "outputs": {},
                    }
                })
                return
            if FakeComfyHandler.history_calls["n"] < 2:
                self._send_json({})
                return
            self._send_json({
                "p1": {
                    "status": {"status_str": "success", "completed": True},
                    "outputs": {"7": {"images": [{
                        "filename": "ki-chat_00001_.png",
                        "subfolder": "",
                        "type": "output",
                    }]}},
                }
            })
            return
        if self.path.startswith("/view?"):
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(PNG_1X1)))
            self.end_headers()
            self.wfile.write(PNG_1X1)
            return
        self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0") or 0)
        body = json.loads(self.rfile.read(n).decode("utf-8"))
        if self.path == "/prompt":
            FakeComfyHandler.prompt_calls.append(body)
            if FakeComfyHandler.fail_prompt:
                self._send_json({
                    "error": {"message": "Prompt fehlerhaft"},
                    "node_errors": {"1": {"errors": [{"message": "Checkpoint fehlt"}]}},
                }, 400)
                return
            self._send_json({"prompt_id": "p1", "number": 0, "node_errors": {}})
            return
        self._send_json({"error": "not found"}, 404)


class ComfyUITests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeComfyHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        FakeComfyHandler.prompt_calls = []
        FakeComfyHandler.history_calls = {"n": 0}
        FakeComfyHandler.fail_prompt = False
        FakeComfyHandler.oom_first = False
        FakeComfyHandler.oom_always = False
        self.cfg = {
            "comfyui_enabled": True,
            "comfyui_url": "http://127.0.0.1:%d" % self.port,
            "comfyui_checkpoint": "test-model.safetensors",
            "comfyui_steps": 10,
            "comfyui_cfg": 5.5,
            "comfyui_width": 512,
            "comfyui_height": 640,
            "comfyui_sampler": "euler",
            "comfyui_scheduler": "normal",
            "comfyui_timeout": 10,
            "comfyui_autostart": False,
        }

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_only_local_urls_allowed(self):
        self.assertEqual(comfyui_client.normalize_base_url("http://127.0.0.1:8188/"),
                         "http://127.0.0.1:8188")
        self.assertEqual(comfyui_client.normalize_base_url("http://localhost:8188"),
                         "http://localhost:8188")
        for bad in ("http://cloud.comfy.org/mcp", "https://example.com:8188",
                    "ftp://127.0.0.1:8188", "http://user:pw@127.0.0.1:8188"):
            with self.assertRaises(comfyui_client.ComfyUIError):
                comfyui_client.normalize_base_url(bad)

    def test_workflow_is_standard_txt2img(self):
        settings = comfyui_client.comfy_settings(self.cfg)
        wf = comfyui_client.build_txt2img_workflow(settings, "a red fox", seed=42)
        self.assertEqual(wf["1"]["class_type"], "CheckpointLoaderSimple")
        self.assertEqual(wf["1"]["inputs"]["ckpt_name"], "test-model.safetensors")
        self.assertEqual(wf["2"]["inputs"]["text"], "a red fox")
        self.assertEqual(wf["4"]["inputs"]["width"], 512)
        self.assertEqual(wf["4"]["inputs"]["height"], 640)
        self.assertEqual(wf["5"]["inputs"]["seed"], 42)
        self.assertEqual(wf["5"]["inputs"]["steps"], 10)
        self.assertEqual(wf["5"]["inputs"]["cfg"], 5.5)
        self.assertEqual(wf["5"]["inputs"]["positive"], ["2", 0])
        self.assertEqual(wf["7"]["class_type"], "SaveImage")

    def test_status_online(self):
        st = comfyui_client.status(self.cfg)
        self.assertTrue(st["ok"])
        self.assertTrue(st["online"])
        self.assertEqual(st["comfyui_version"], "test-0.1")

    def test_generate_saves_png_and_returns_url(self):
        with tempfile.TemporaryDirectory() as tmp:
            statuses = []
            meta = comfyui_client.generate_txt2img(
                self.cfg, "a sunny beach", on_status=statuses.append, out_dir=tmp)
            self.assertTrue(meta["file"].startswith("gen-"))
            self.assertTrue(meta["file"].endswith(".png"))
            self.assertEqual(meta["url"], "/api/generated/" + meta["file"])
            self.assertEqual(meta["width"], 512)
            self.assertEqual(meta["height"], 640)
            saved = os.path.join(tmp, meta["file"])
            with open(saved, "rb") as fh:
                self.assertEqual(fh.read(), PNG_1X1)
            self.assertTrue(any("ComfyUI" in s for s in statuses))
            sent = FakeComfyHandler.prompt_calls[0]["prompt"]
            self.assertEqual(sent["2"]["inputs"]["text"], "a sunny beach")

    def test_prompt_error_is_reported(self):
        FakeComfyHandler.fail_prompt = True
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(comfyui_client.ComfyUIError) as ctx:
                comfyui_client.generate_txt2img(self.cfg, "x", out_dir=tmp)
            self.assertIn("Checkpoint fehlt", str(ctx.exception))

    def test_disabled_raises(self):
        cfg = dict(self.cfg, comfyui_enabled=False)
        with self.assertRaises(comfyui_client.ComfyUIError):
            comfyui_client.generate_txt2img(cfg, "x", out_dir="/tmp/nonexistent-comfy-test")

    def test_save_generated_rejects_invalid_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(comfyui_client.ComfyUIError):
                comfyui_client._save_generated(b"kein bild", tmp)
            self.assertEqual(os.listdir(tmp), [])

    def test_oom_retries_with_smaller_resolution(self):
        FakeComfyHandler.oom_first = True
        with tempfile.TemporaryDirectory() as tmp:
            statuses = []
            meta = comfyui_client.generate_txt2img(
                self.cfg, "a fox", on_status=statuses.append, out_dir=tmp)
            self.assertEqual(len(FakeComfyHandler.prompt_calls), 2)
            first = FakeComfyHandler.prompt_calls[0]["prompt"]
            second = FakeComfyHandler.prompt_calls[1]["prompt"]
            self.assertEqual((first["4"]["inputs"]["width"],
                              first["4"]["inputs"]["height"],
                              first["5"]["inputs"]["steps"]), (512, 640, 10))
            self.assertEqual((second["4"]["inputs"]["width"],
                              second["4"]["inputs"]["height"],
                              second["5"]["inputs"]["steps"]), (512, 512, 10))
            self.assertEqual((meta["width"], meta["height"], meta["steps"]),
                             (512, 512, 10))
            self.assertTrue(any("VRAM" in s for s in statuses))

    def test_oom_exhausted_gives_clear_german_error(self):
        FakeComfyHandler.oom_always = True
        cfg = dict(self.cfg, comfyui_width=512, comfyui_height=512,
                   comfyui_steps=10)
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(comfyui_client.ComfyUIError) as ctx:
                comfyui_client.generate_txt2img(cfg, "x", out_dir=tmp)
            self.assertIn("GPU-Speicher", str(ctx.exception))
            self.assertIn("VRAM", str(ctx.exception))
            self.assertEqual(len(FakeComfyHandler.prompt_calls), 1)

    def test_oom_detection(self):
        self.assertTrue(comfyui_client._is_oom_error("Allocation on device"))
        self.assertTrue(comfyui_client._is_oom_error("CUDA out of memory"))
        self.assertFalse(comfyui_client._is_oom_error("Checkpoint fehlt"))

    def test_prune_removes_only_non_listening_duplicates(self):
        fake_bin = os.path.realpath(
            os.path.join(ROOT, "bin", "llama-b12110", "llama-server"))
        statuses = []
        with mock.patch.object(comfyui_client, "_listener_pids", return_value={100}), \
                mock.patch.object(comfyui_client, "_proc_argv",
                                  side_effect=lambda pid: [fake_bin] if pid in (101, 102) else []), \
                mock.patch.object(comfyui_client.os, "listdir", return_value=["100", "101", "102"]), \
                mock.patch.object(comfyui_client.os.path, "exists", return_value=False), \
                mock.patch.object(comfyui_client.os, "kill") as kill, \
                mock.patch.object(comfyui_client.time, "sleep"):
            victims = comfyui_client.prune_duplicate_model_processes(
                {}, on_status=statuses.append)
        self.assertEqual(victims, [101, 102])
        self.assertEqual(kill.call_count, 2)
        self.assertTrue(any("Modellprozess" in s for s in statuses))

    def test_prune_does_nothing_without_listener(self):
        with mock.patch.object(comfyui_client, "_listener_pids", return_value=set()):
            self.assertEqual(comfyui_client.prune_duplicate_model_processes({}), [])

    def test_image_intent_detection(self):
        positives = [
            "Erstelle mir ein Bild von einem Sonnenuntergang am Strand",
            "Male mir ein Bild von einer Katze",
            "Kannst du ein Foto von einem roten Auto generieren?",
            "Zeichne eine Szene mit Bergen und See",
            "Generiere mir ein Bild von einem Hund",
            "Ich will ein Bild von einem Auto",
            "Mach mir ein Foto von einer Burg",
            "Please generate an image of a sunset over the sea",
            "erstelle ein weiter von der selben frau nur eine andere pose",
            "Mach mir noch eins",
            "Noch ein Bild bitte",
            "zeichne mir die Frau",
            "Erstelle ein zweites Bild",
            "nochmal ein Bild",
        ]
        negatives = [
            "Beschreibe das Bild",
            "Was ist auf dem Foto zu sehen?",
            "Analysiere das Bild bitte",
            "Erstelle eine Liste von Bildern",
            "Wie erstelle ich ein Bild in GIMP?",
            "How do I generate an image with ComfyUI?",
            "Erstelle mir eine Beschreibung von dem Bild",
            "Zeig mir ein Bild von einem Hund",
            "Mach weiter",
            "Erzähl mir noch einen Witz",
            "Noch ein Tipp bitte",
            "noch eins",
            "",
        ]
        for text in positives:
            self.assertTrue(comfyui_client.looks_like_image_request(text), text)
        for text in negatives:
            self.assertFalse(comfyui_client.looks_like_image_request(text), text)
        self.assertTrue(comfyui_client.looks_like_image_request(
            "noch eins", context=True))
        self.assertTrue(comfyui_client.looks_like_image_request(
            "ein weiteres bitte", context=True))
        self.assertFalse(comfyui_client.looks_like_image_request(
            "Mach weiter", context=True))

    def test_extract_image_prompt(self):
        self.assertEqual(
            comfyui_client.extract_image_prompt(
                "Erstelle mir ein Bild von einem Sonnenuntergang am Strand"),
            "Sonnenuntergang am Strand")
        self.assertEqual(
            comfyui_client.extract_image_prompt(
                "Male mir ein Bild von einer Katze im Garten"),
            "Katze im Garten")
        self.assertEqual(
            comfyui_client.extract_image_prompt(
                "Erstelle ein zweites Bild"),
            "Erstelle ein zweites Bild")
        followup = comfyui_client.extract_image_prompt(
            "erstelle ein weiter von der selben frau nur eine andere pose")
        self.assertIn("andere pose", followup)
        self.assertNotIn("selben frau", followup)


class FakeSse:
    def __init__(self):
        self.events = []

    def sse_event(self, ev):
        self.events.append(ev)


class DirectiveTests(unittest.TestCase):
    def test_image_directive_calls_client_and_collects_meta(self):
        cfg = {"comfyui_enabled": True}
        meta = {"file": "gen-x.png", "url": "/api/generated/gen-x.png"}
        sse = FakeSse()
        generated = []
        with mock.patch.object(comfyui_client, "generate_txt2img", return_value=meta) as gen:
            result, directive = server.run_directive(
                "[[BILD: a red fox in snow]]", cfg, sse, set(), generated, [])
        self.assertIn("BILD-ERGEBNIS", result)
        self.assertIn("gen-x.png", result)
        self.assertEqual(directive, "[[BILD: a red fox in snow]]")
        self.assertEqual(generated, [meta])
        gen.assert_called_once()
        self.assertEqual(gen.call_args[0][1], "a red fox in snow")

    def test_second_image_directive_does_not_generate_again(self):
        cfg = {"comfyui_enabled": True}
        sse = FakeSse()
        generated = [{"file": "gen-1.png", "url": "/api/generated/gen-1.png"}]
        with mock.patch.object(comfyui_client, "generate_txt2img") as gen:
            result, directive = server.run_directive(
                "[[BILD: another picture]]", cfg, sse, set(), generated, [])
        gen.assert_not_called()
        self.assertIn("bereits ein Bild", result)
        self.assertEqual(len(generated), 1)
        self.assertIsNotNone(directive)

    def test_image_request_hint_in_system_prompt(self):
        msgs = server.build_messages(
            {"messages": []}, "Erstelle mir ein Bild von einem Hund",
            [], {"comfyui_enabled": True, "ctx_messages": 4, "max_tokens": 300},
            want_image=True)
        system = msgs[0]["content"]
        self.assertIn("[[BILD:", system)
        self.assertIn("BILD-AUFTRAG", system)
        msgs2 = server.build_messages(
            {"messages": []}, "Erstelle mir ein Bild von einem Hund",
            [], {"comfyui_enabled": True, "ctx_messages": 4, "max_tokens": 300},
            want_image=False)
        self.assertNotIn("BILD-AUFTRAG", msgs2[0]["content"])

    def test_last_image_prompt_from_session(self):
        sess = {"messages": [
            {"role": "assistant", "text": "x",
             "image_meta": [{"prompt": "first prompt"}]},
            {"role": "assistant", "text": "y",
             "image_meta": [{"prompt": "second prompt"}]},
            {"role": "user", "text": "weiter"},
        ]}
        self.assertEqual(server.last_image_prompt(sess), "second prompt")
        self.assertEqual(server.last_image_prompt({"messages": []}), "")

    def test_image_request_with_reference_image_skips_analysis_hints(self):
        cfg = {"comfyui_enabled": True, "ctx_messages": 4, "max_tokens": 300}
        img = "data:image/jpeg;base64,AAAA"
        text = "erstelle mir ein Bild mit dieser frau"
        sess = {"messages": [
            {"role": "assistant", "text": "alt",
             "image_meta": [{"prompt": "a nude redhead woman"}]},
            {"role": "user", "text": text, "images": [img]},
        ]}
        msgs = server.build_messages(
            sess, text, [img], cfg, want_image=True,
            reference_prompt=server.last_image_prompt(sess))
        system = msgs[0]["content"]
        self.assertIn("BILD-AUFTRAG", system)
        self.assertIn("REFERENZBILD", system)
        self.assertIn("a nude redhead woman", system)
        self.assertNotIn("HAUPTMOTIV (verbindlich", system)
        user_content = msgs[-1]["content"]
        self.assertIsInstance(user_content, list)
        combined = " ".join(p.get("text", "") for p in user_content
                            if p.get("type") == "text")
        self.assertNotIn("KEY RULE", combined)
        self.assertNotIn("TON, verbindlich", combined)
        self.assertIn("BILD-AUFTRAG", combined)
        self.assertTrue(any(p.get("type") == "image_url" for p in user_content))

    def test_build_image_prompt_includes_reference(self):
        cfg = {"ai_port": 8080, "use_text_model": False}
        with mock.patch.object(server, "text_model_online", return_value=False), \
                mock.patch.object(
                    server, "ai_call",
                    return_value="A redhead woman kneeling in golden light.") as call:
            prompt = server.build_image_prompt(
                cfg, "erstelle ein weiter von der selben frau",
                reference_prompt="a nude redhead woman by a window")
        self.assertIn("redhead woman", prompt)
        sent = call.call_args[0][1]
        user_msg = sent[-1]["content"]
        self.assertIn("a nude redhead woman by a window", user_msg)
        self.assertIn("erstelle ein weiter", user_msg)

    def test_build_image_prompt_fallback_keeps_reference(self):
        cfg = {"ai_port": 8080, "use_text_model": False}
        with mock.patch.object(server, "text_model_online", return_value=False), \
                mock.patch.object(server, "ai_call", side_effect=OSError("offline")):
            prompt = server.build_image_prompt(
                cfg, "noch eins bitte",
                reference_prompt="a red fox in the snow")
        self.assertIn("a red fox in the snow", prompt)

    def test_clean_for_speech_strips_bild_directive(self):
        cleaned = server.clean_for_speech("[[BILD: a red fox]] Fertig, hier ist es.")
        self.assertNotIn("BILD", cleaned)
        self.assertIn("Fertig", cleaned)

    def test_build_image_prompt_uses_model_translation(self):
        cfg = {"ai_port": 8080, "use_text_model": False}
        raw = 'Prompt: "A red fox running through fresh snow, golden hour light."'
        with mock.patch.object(server, "text_model_online", return_value=False), \
                mock.patch.object(server, "ai_call", return_value=raw) as call:
            prompt = server.build_image_prompt(cfg, "Ein roter Fuchs im Schnee")
        self.assertEqual(prompt, "A red fox running through fresh snow, golden hour light.")
        call.assert_called_once()
        self.assertEqual(call.call_args.kwargs["port"], 8080)

    def test_build_image_prompt_falls_back_to_extracted_text(self):
        cfg = {"ai_port": 8080, "use_text_model": False}
        with mock.patch.object(server, "text_model_online", return_value=False), \
                mock.patch.object(server, "ai_call", side_effect=OSError("offline")):
            prompt = server.build_image_prompt(
                cfg, "Erstelle mir ein Bild von einem Sonnenuntergang am Strand")
        self.assertEqual(prompt, "Sonnenuntergang am Strand")


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Kurze Live-Clips werden als MP4 an das Vision-Modell gegeben, nicht als Einzelbild."""

import base64
import io
import os
import shutil
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402


def _jpeg(color):
    from PIL import Image
    im = Image.new("RGB", (16, 16), color)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=70)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


class LiveClipTests(unittest.TestCase):
    def test_clip_is_a_real_mp4(self):
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg fehlt")
        try:
            import PIL.Image  # noqa: F401
        except ImportError:
            self.skipTest("PIL fehlt")
        clip = server.encode_live_clip([_jpeg((20, 20, 20)), _jpeg((200, 40, 40))])
        self.assertIsNotNone(clip)
        self.assertTrue(clip[:32].find(b"ftyp") != -1)

    def test_chat_message_uses_input_video(self):
        messages = server.build_messages(
            {"messages": []}, "Was bewegt sich?", [],
            {"image_first": True, "ctx": 4096, "max_tokens": 200},
            video_b64="QUJD", video_frames=4, camera=True)
        content = messages[-1]["content"]
        self.assertEqual(content[0]["type"], "input_video")
        self.assertTrue(content[0]["input_video"]["data"].startswith("data:video/mp4;base64,"))
        self.assertIn("Frame für Frame", content[1]["text"])
        self.assertNotIn("image_url", str(content))


if __name__ == "__main__":
    unittest.main()

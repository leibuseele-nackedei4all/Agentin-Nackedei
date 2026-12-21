#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Focused tests for the local Iriun camera helpers.

The tests never start or stop the real Iriun receiver. They inspect the
read-only status shape and exercise the start/stop guards with mocked probes.
"""

import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402


def fake_status(**overrides):
    data = {
        "ok": True,
        "iriun_installed": True,
        "iriun_running": False,
        "iriun_pids": [],
        "iriun_port": 4698,
        "v4l2loopback": True,
        "devices": [],
        "capture_ready": False,
        "hint": "test",
    }
    data.update(overrides)
    return data


class CameraStatusTestCase(unittest.TestCase):
    def test_status_has_stable_shape(self):
        status = server.camera_status()
        for key in ("ok", "iriun_installed", "iriun_running", "iriun_pids",
                    "iriun_port", "v4l2loopback", "devices", "iriun_device",
                    "capture_ready", "hint"):
            self.assertIn(key, status)
        self.assertIsInstance(status["iriun_running"], bool)
        self.assertIsInstance(status["capture_ready"], bool)
        self.assertIsInstance(status["devices"], list)
        for device in status["devices"]:
            self.assertIn("path", device)
            self.assertIn("name", device)
            self.assertIn("capture", device)
            self.assertIn("output", device)
            self.assertIn("iriun", device)
            self.assertTrue(device["path"].startswith("/dev/"))

    def test_missing_video_device_has_no_caps(self):
        self.assertIsNone(server._v4l2_caps("/dev/definitely-not-a-camera"))

    def test_video_devices_returns_only_existing_paths(self):
        for device in server._video_devices():
            self.assertTrue(os.path.exists(device["path"]))

    def test_start_iriun_reports_missing_installation(self):
        with mock.patch.object(server.shutil, "which", return_value=None):
            result = server.start_iriun()
        self.assertFalse(result["ok"])
        self.assertFalse(result["started"])
        self.assertIn("nicht installiert", result["error"])

    def test_start_iriun_is_idempotent_while_running(self):
        running = fake_status(iriun_running=True, iriun_pids=[123])
        with mock.patch.object(server, "camera_status", return_value=running), \
                mock.patch.object(server.shutil, "which", return_value="/usr/local/bin/iriunwebcam"):
            result = server.start_iriun()
        self.assertTrue(result["ok"])
        self.assertFalse(result["started"])
        self.assertTrue(result["iriun_running"])

    def test_stop_iriun_reports_stopped_without_processes(self):
        with mock.patch.object(server, "_iriun_pids", return_value=[]), \
                mock.patch.object(server, "camera_status", return_value=fake_status()):
            result = server.stop_iriun()
        self.assertTrue(result["ok"])
        self.assertTrue(result["stopped"])


if __name__ == "__main__":
    unittest.main()

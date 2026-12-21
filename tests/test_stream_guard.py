#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Stopp und Wiederholungsschleifen dürfen die Modellantwort nicht endlos weiterlaufen lassen."""

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402


class RepetitionTrimTests(unittest.TestCase):
    def test_cuts_an_exact_tail_loop(self):
        phrase = "Das ist wirklich schön. "
        looped = phrase * 6
        self.assertEqual(server.repetition_trim(looped), phrase.rstrip())

    def test_leaves_normal_prose_alone(self):
        text = "Kurzer Satz. Danach ein anderer Gedanke, ohne dass sich etwas wiederholt."
        self.assertEqual(server.repetition_trim(text), text)

    def test_ignores_short_stutters(self):
        text = "ja ja ja ja ja"
        self.assertEqual(server.repetition_trim(text), text)


class ClientGoneTests(unittest.TestCase):
    def test_closed_stream_stops_instead_of_being_swallowed(self):
        class Gone:
            def write(self, _data):
                raise BrokenPipeError("client gone")

            def flush(self):
                pass

        handler = server.Handler.__new__(server.Handler)
        handler.wfile = Gone()
        handler._client_gone = False
        with self.assertRaises(server.ClientGone):
            handler.sse_event({"type": "delta", "text": "x"})
        self.assertTrue(handler._client_gone)
        with self.assertRaises(server.ClientGone):
            handler.sse_event({"type": "delta", "text": "noch mehr"})


if __name__ == "__main__":
    unittest.main()

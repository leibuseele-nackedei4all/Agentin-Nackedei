#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Focused tests for agent profiles, tasks and MCP selection.

The tests never start the HTTP server. They exercise the pure helpers and the
message builders with a patched file reader, so the real SOUL.md / AGENTS.md
files do not influence the assertions.
"""

import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402


BASE_CFG = {
    "persona": "Standard-Persönlichkeit",
    "ctx_messages": 6,
    "text_ctx": 8192,
    "max_tokens": 256,
}

AGENT = {
    "id": "research",
    "name": "Recherche",
    "emoji": "🔎",
    "profile": "Du bist ein präziser Recherche-Agent.",
    "tasks": "Nenne immer Quellen und Unsicherheiten.",
    "keep_persona": False,
    "mcp": ["search"],
}


class NormalizeAgentTestCase(unittest.TestCase):
    def test_defaults_are_safe(self):
        agent = server.normalize_agent({}, 2)
        self.assertEqual(agent["name"], "Agent 3")
        self.assertEqual(agent["emoji"], "🤖")
        self.assertEqual(agent["profile"], "")
        self.assertEqual(agent["tasks"], "")
        self.assertFalse(agent["keep_persona"])
        self.assertTrue(agent["id"].startswith("agent-"))
        # Fehlender mcp-Schlüssel bedeutet später „alle Server“.
        self.assertNotIn("mcp", agent)

    def test_fields_are_cleaned_and_limited(self):
        agent = server.normalize_agent({
            "id": "a b/c!",
            "name": "  " + "N" * 200,
            "emoji": "  🧠  ",
            "profile": "P" * 9000,
            "tasks": "  Aufgabe  ",
            "keep_persona": "yes",
            "mcp": [" search ", "search", "files", 7, ""],
        })
        self.assertEqual(agent["id"], "abc")
        self.assertEqual(len(agent["name"]), 80)
        self.assertEqual(agent["emoji"], "🧠")
        self.assertEqual(len(agent["profile"]), server.AGENT_TEXT_LIMIT)
        self.assertEqual(agent["tasks"], "Aufgabe")
        self.assertTrue(agent["keep_persona"])
        self.assertEqual(agent["mcp"], ["search", "files"])

    def test_non_list_mcp_is_ignored(self):
        self.assertNotIn("mcp", server.normalize_agent({"mcp": "search"}))
        self.assertNotIn("mcp", server.normalize_agent({"mcp": {"name": "search"}}))

    def test_normalize_agents_caps_and_deduplicates_ids(self):
        agents = server.normalize_agents([{"id": "dup", "name": "A"}] * 55)
        self.assertEqual(len(agents), server.AGENT_MAX_COUNT)
        ids = [a["id"] for a in agents]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(agents[0]["id"], "dup")

    def test_normalize_agents_rejects_non_list(self):
        self.assertEqual(server.normalize_agents(None), [])
        self.assertEqual(server.normalize_agents({"id": "x"}), [])


class AgentLookupTestCase(unittest.TestCase):
    def test_agent_by_id(self):
        cfg = {"agents": [AGENT]}
        self.assertEqual(server.agent_by_id(cfg, "research")["name"], "Recherche")
        self.assertIsNone(server.agent_by_id(cfg, "missing"))
        self.assertIsNone(server.agent_by_id(cfg, ""))
        self.assertIsNone(server.agent_by_id({}, "research"))


class AgentMcpTestCase(unittest.TestCase):
    cfg = {
        "mcp_servers": [
            {"name": "search", "command": "python3 search.py"},
            {"name": "files", "command": "python3 files.py"},
            {"name": "web", "url": "http://127.0.0.1:9000/mcp"},
            "kaputt",
        ]
    }

    def names(self, agent):
        return [s["name"] for s in server.agent_mcp_servers(self.cfg, agent)]

    def test_without_agent_all_servers(self):
        self.assertEqual(self.names(None), ["search", "files", "web"])

    def test_missing_mcp_key_means_all_servers(self):
        self.assertEqual(self.names({"id": "x"}), ["search", "files", "web"])

    def test_empty_list_means_no_servers(self):
        self.assertEqual(self.names({"id": "x", "mcp": []}), [])

    def test_only_selected_known_servers(self):
        self.assertEqual(self.names({"id": "x", "mcp": ["files", "unknown"]}), ["files"])


class AgentPersonaTestCase(unittest.TestCase):
    def test_tasks_prompt(self):
        self.assertEqual(server.agent_tasks_prompt(None), "")
        self.assertEqual(server.agent_tasks_prompt({"tasks": "   "}), "")
        text = server.agent_tasks_prompt({"tasks": "Prüfe Quellen."})
        self.assertIn("AUFGABEN DIESES AGENTEN", text)
        self.assertIn("Prüfe Quellen.", text)

    def test_agent_profile_replaces_base_persona(self):
        with mock.patch.object(server, "_read_text_file", return_value=""):
            persona = server.load_persona(BASE_CFG, AGENT)
        self.assertEqual(persona, AGENT["profile"])

    def test_keep_persona_extends_base(self):
        with mock.patch.object(server, "_read_text_file", return_value=""):
            persona = server.load_persona(BASE_CFG, dict(AGENT, keep_persona=True))
        self.assertTrue(persona.startswith(BASE_CFG["persona"]))
        self.assertIn(AGENT["profile"], persona)

    def test_without_profile_or_agent_base_is_used(self):
        with mock.patch.object(server, "_read_text_file", return_value=""):
            self.assertEqual(server.load_persona(BASE_CFG), BASE_CFG["persona"])
            self.assertEqual(
                server.load_persona(BASE_CFG, {"id": "x", "profile": ""}),
                BASE_CFG["persona"],
            )

    def test_files_win_over_config_persona(self):
        with mock.patch.object(server, "_read_text_file", return_value="SOUL"):
            self.assertEqual(server.load_persona(BASE_CFG), "SOUL\n\nSOUL")


class BuildMessagesTestCase(unittest.TestCase):
    def setUp(self):
        self.sess = {"messages": [
            {"role": "user", "text": "Alte Frage"},
            {"role": "assistant", "text": "Alte Antwort"},
            {"role": "user", "text": "Hallo"},
        ]}

    def test_agent_profile_and_tasks_reach_system_prompt(self):
        with mock.patch.object(server.MCP, "configure") as configure, \
                mock.patch.object(server.MCP, "tools_prompt", return_value=""):
            messages = server.build_messages(
                self.sess, "Hallo", [], BASE_CFG, None,
                agent=AGENT, mcp_servers=[{"name": "search"}],
            )
        system = messages[0]["content"]
        self.assertIn(AGENT["profile"], system)
        self.assertIn(AGENT["tasks"], system)
        self.assertIn("AUFGABEN DIESES AGENTEN", system)
        configure.assert_called_once_with([{"name": "search"}])

    def test_image_mode_has_no_tool_directives(self):
        with mock.patch.object(server.MCP, "configure") as configure:
            messages = server.build_messages(
                self.sess, "Was ist das?", ["data:image/png;base64,AAAA"],
                BASE_CFG, None, agent=AGENT, mcp_servers=[],
            )
        system = messages[0]["content"]
        self.assertIn(AGENT["profile"], system)
        self.assertIn(AGENT["tasks"], system)
        self.assertIn("reagiere nur auf das gezeigte Bild", system)
        self.assertIn("HAUPTMOTIV", system)
        self.assertIn("HAUPTMOTIV: Das größte und mittigste Motiv", str(messages[-1]["content"]))
        self.assertNotIn("FÄHIGKEITEN (Werkzeuge)", system)
        configure.assert_not_called()

    def test_refine_messages_include_agent(self):
        messages = server.build_refine_messages(
            BASE_CFG, "Roh-Analyse", "Was ist das?", agent=AGENT)
        system = messages[0]["content"]
        self.assertIn(AGENT["profile"], system)
        self.assertIn(AGENT["tasks"], system)
        self.assertIn("ARBEITSMODUS BILD-VERFEINERUNG", system)

    def test_without_agent_default_persona_is_used(self):
        with mock.patch.object(server, "_read_text_file", return_value=""), \
                mock.patch.object(server.MCP, "configure"), \
                mock.patch.object(server.MCP, "tools_prompt", return_value=""):
            messages = server.build_messages(
                self.sess, "Hallo", [], BASE_CFG, None, mcp_servers=[])
        self.assertTrue(messages[0]["content"].startswith(BASE_CFG["persona"]))


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env node
/* Regressionstests für das Wake-Wort „Schatzie“ (ohne Browser/Mikrofon). */

import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";

const require = createRequire(import.meta.url);
const WakeWord = require("../web/js/wakeword.js");

test("erkennt die reine Wake-Phrase", () => {
  assert.equal(WakeWord.match("Schatzie"), "");
  assert.equal(WakeWord.match("Schatzi"), "");
  assert.equal(WakeWord.match("Schatzy"), "");
  assert.equal(WakeWord.match("Schaetzie"), "");
  assert.equal(WakeWord.match("Schätzie"), "");
});

test("erkennt die Phrase mit Begrüßung und Satzzeichen", () => {
  assert.equal(WakeWord.match("Hey Schatzie"), "");
  assert.equal(WakeWord.match("Hey, Schatzie!"), "");
  assert.equal(WakeWord.match("Hallo Schatzi,"), "");
  assert.equal(WakeWord.match("Schatzie."), "");
  assert.equal(WakeWord.match("Schatz i"), "");
});

test("gibt den Befehl nach dem Wake-Wort unverändert zurück", () => {
  assert.equal(WakeWord.match("Schatzie wie spät ist es?"), "wie spät ist es?");
  assert.equal(WakeWord.match("Hey Schatzi, mach das Licht an."), "mach das Licht an.");
  assert.equal(WakeWord.match("Schatzie bitte Notiz speichern"), "bitte Notiz speichern");
  assert.equal(WakeWord.match("Ich bin müde. Schatzie, öffne die Kamera."), "öffne die Kamera.");
});

test("löst nicht bei ähnlichen Wörtern aus", () => {
  assert.equal(WakeWord.match("Schatzinsel"), null);
  assert.equal(WakeWord.match("Schatz ist"), null);
  assert.equal(WakeWord.match("Schatzis"), null);
  assert.equal(WakeWord.match("Schatz"), null);
  assert.equal(WakeWord.match("Schatzkiste"), null);
  assert.equal(WakeWord.match("Nackedei"), null);
  assert.equal(WakeWord.match("Hey Nackedei"), null);
});

test("ignoriert leere und unbeteiligte Texte", () => {
  assert.equal(WakeWord.match(""), null);
  assert.equal(WakeWord.match("   "), null);
  assert.equal(WakeWord.match(null), null);
  assert.equal(WakeWord.match("Wie geht es dir?"), null);
});

test("meldet die Anzeige-Version", () => {
  assert.equal(WakeWord.word, "Schatzie");
  assert.equal(WakeWord.label, "„Schatzie“");
});

test("unterstützt eigene Wake-Wörter", () => {
  try {
    assert.equal(WakeWord.setWord("Computer"), "Computer");
    assert.equal(WakeWord.match("Computer"), "");
    assert.equal(WakeWord.match("Hey Computer, wie spät ist es?"), "wie spät ist es?");
    assert.equal(WakeWord.match("Computerspiel"), null);
    assert.equal(WakeWord.match("Schatzie"), null);

    assert.equal(WakeWord.setWord("Hey Frida"), "Hey Frida");
    assert.equal(WakeWord.match("Hey Frida"), "");
    assert.equal(WakeWord.match("Hey, Frida!"), "");
    assert.equal(WakeWord.match("Frida"), null);
    assert.equal(WakeWord.match("Hey Frida, mach Musik an"), "mach Musik an");

    assert.equal(WakeWord.setWord("Nacke"), "Nacke");
    assert.equal(WakeWord.match("Nacke"), "");
    assert.equal(WakeWord.match("Nackedei"), null);
    assert.equal(WakeWord.match("Hey Nacke, öffne die Kamera"), "öffne die Kamera");
  } finally {
    WakeWord.setWord("Schatzie");
  }
});

test("normalisiert Custom-Eingaben", () => {
  assert.equal(WakeWord.sanitize("  Hey   Frida!! "), "Hey Frida");
  assert.equal(WakeWord.sanitize(""), "");
  assert.equal(WakeWord.sanitize("!!! ???"), "");
  assert.equal(WakeWord.sanitize("x".repeat(80)).length, 48);
  assert.equal(WakeWord.setWord("  Hey   Frida!! "), "Hey Frida");
  assert.equal(WakeWord.setWord("!!!"), "Schatzie");
});

test("liefert die Vorgaben für die Auswahl", () => {
  assert.ok(Array.isArray(WakeWord.presets));
  assert.ok(WakeWord.presets.some(p => p.word === "Schatzie"));
  assert.ok(WakeWord.presets.some(p => p.word === "Computer"));
});

#!/usr/bin/env node
/* Regressionstests für das Live-Gespräch: Sprechhäppchen, Bereinigung, Echo. */

import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";

const require = createRequire(import.meta.url);
const LS = require("../web/js/livespeech.js");

const streamIn = (text, step = 3) => {
  const c = LS.createChunker();
  const out = [];
  for (let i = 0; i < text.length; i += step) out.push(...c.push(text.slice(i, i + step)));
  out.push(...c.flush());
  return out;
};

test("erstes Häppchen kommt schnell, Rest satzweise", () => {
  const out = streamIn("Hey Süßer! Schön, dass du anrufst. Ich habe gerade an dich gedacht und bin ganz aufgeregt. Erzähl mal, was du heute vorhast?");
  assert.equal(out[0], "Hey Süßer! Schön, dass du anrufst.");
  assert.ok(out.length >= 2);
  assert.equal(out.join(" "), "Hey Süßer! Schön, dass du anrufst. Ich habe gerade an dich gedacht und bin ganz aufgeregt. Erzähl mal, was du heute vorhast?");
});

test("ganz kurzer Text wird beim Abschluss gesprochen", () => {
  assert.deepEqual(streamIn("Ja."), ["Ja."]);
  assert.deepEqual(streamIn(""), []);
});

test("langer erster Satz ohne Punkt wird am Komma geteilt", () => {
  const out = streamIn("Also wenn ich ehrlich bin, dann finde ich das richtig spannend und möchte gleich mehr darüber hören");
  assert.equal(out[0], "Also wenn ich ehrlich bin,");
});

test("Werkzeug-Direktiven und Codeblöcke werden nie vorgelesen", () => {
  const out = streamIn("Moment, ich speichere das. [[SCHREIBE: notiz.txt\nGeheimer Inhalt\n]] Erledigt, Schatz!");
  const all = out.join(" ");
  assert.ok(!/SCHREIBE|Geheimer/.test(all), all);
  assert.ok(/Erledigt, Schatz!/.test(all));
  const code = streamIn("Hier ist der Code: ```js\nconsole.log(1)\n``` Fertig.");
  assert.ok(!/console/.test(code.join(" ")));
});

test("Markdown, Links und Emojis werden entfernt", () => {
  assert.equal(LS.clean("**Hallo** _du_ 😘 [Seite](https://x.de) - Punkt"), "Hallo du Seite - Punkt");
  assert.equal(LS.clean("- erstens\n- zweitens"), "erstens zweitens");
  assert.equal(LS.clean("[Sprachnachricht]: Hey du. Optik 9/10"), "Hey du. Optik 9 von 10");
  assert.equal(LS.clean("Klar. [Sprachnachricht] Na du!"), "Klar. Na du!");
  assert.equal(LS.clean("Na du. [[LIVE-SPRACHGESPRÄCH]]"), "Na du.");
});

test("Echo des eigenen Satzes wird erkannt, echte Unterbrechung nicht", () => {
  const spoken = "Ich habe gerade an dich gedacht und bin ganz aufgeregt.";
  assert.ok(LS.echoScore("an dich gedacht und bin ganz", spoken) >= 0.8);
  assert.ok(LS.echoScore("warte mal kurz stopp", spoken) < 0.3);
  assert.equal(LS.echoScore("", spoken), 0);
});

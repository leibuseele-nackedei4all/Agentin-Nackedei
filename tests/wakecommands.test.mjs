#!/usr/bin/env node
/* Regressionstests für die „Schatzie“-Sprachbefehle (ohne Browser/Mikrofon). */

import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";

const require = createRequire(import.meta.url);
const WC = require("../web/js/wakecommands.js");

const cmd = text => {
  const hit = WC.detect(text);
  return hit ? hit.cmd : null;
};

test("erkennt „Text abschicken“ und Synonyme", () => {
  assert.equal(cmd("Text abschicken"), "send");
  assert.equal(cmd("Text abschicken."), "send");
  assert.equal(cmd("Schatzie, text abschicken"), "send");
  assert.equal(cmd("Schick den Text ab"), "send");
  assert.equal(cmd("Sende die Nachricht"), "send");
  assert.equal(cmd("abschicken"), "send");
  assert.equal(cmd("Schick das ab"), "send");
  assert.equal(cmd("Schick es ab"), "send");
  assert.equal(cmd("Sende das"), "send");
  assert.equal(cmd("Das abschicken"), "send");
  assert.equal(cmd("Raus damit"), "send");
  assert.equal(cmd("Ab damit"), "send");
});

test("erkennt Kamera- Verbindungsbefehle", () => {
  assert.equal(cmd("verbinde die Kamera"), "camera");
  assert.equal(cmd("Schatzie, verbinde die Kamera"), "camera");
  assert.equal(cmd("Kamera verbinden"), "camera");
  assert.equal(cmd("Irium starten"), "camera");
  assert.equal(cmd("starte die Kamera"), "camera");
  assert.equal(cmd("mach die Kamera an"), "camera");
  assert.equal(cmd("schalte die Kamera ein"), "camera");
  assert.equal(cmd("Kamera automatisch verbinden"), "camera");
  assert.equal(cmd("Handykamera an"), "camera");
  assert.equal(cmd("Mach die Handykamera an"), "camera");
  assert.equal(cmd("Handy Kamera einschalten"), "camera");
  assert.equal(cmd("Verbinde die Handykamera"), "camera");
});

test("erkennt Foto aufnehmen", () => {
  assert.equal(cmd("Foto aufnehmen"), "photo");
  assert.equal(cmd("Schatzie, mach ein Foto"), "photo");
  assert.equal(cmd("nimm ein Foto auf"), "photo");
  assert.equal(cmd("Schnappschuss"), "photo");
  assert.equal(cmd("Kannst du später ein Foto machen"), null);
});

test("erkennt den Kamera-Auto-Modus", () => {
  assert.equal(cmd("Kamera auf Auto einstellen"), "camera_auto");
  assert.equal(cmd("Schatzie, Kamera auf Auto einstellen"), "camera_auto");
  assert.equal(cmd("Kamera auf automatisch stellen"), "camera_auto");
  assert.equal(cmd("Kamera Auto Modus"), "camera_auto");
  assert.equal(cmd("Kamera automatisch"), "camera_auto");
  assert.equal(cmd("Kamera in den Automatikmodus"), "camera_auto");
  assert.equal(cmd("Kamera Automatikmodus"), "camera_auto");
  assert.equal(cmd("Kamera automatischen Modus"), "camera_auto");
});

test("erkennt Live-Modus an und aus", () => {
  assert.equal(cmd("Live Modus"), "live_on");
  assert.equal(cmd("Schatzie, live modus"), "live_on");
  assert.equal(cmd("Schatzie, starte den Live-Chat"), "live_on");
  assert.equal(cmd("starte den Live-Chat"), "live_on");
  assert.equal(cmd("schalte live modus ein"), "live_on");
  assert.equal(cmd("live modus aus"), "live_off");
  assert.equal(cmd("Schatzie, beende den Live-Chat"), "live_off");
  assert.equal(cmd("beende den Live-Modus"), "live_off");
  assert.equal(cmd("stopp live"), "live_off");
  assert.equal(cmd("Live-Modus einschalten"), "live_on");
  assert.equal(cmd("Live-Modus aktivieren"), "live_on");
  assert.equal(cmd("Live-Modus anmachen"), "live_on");
  assert.equal(cmd("Live-Modus ausschalten"), "live_off");
  assert.equal(cmd("Live-Modus deaktivieren"), "live_off");
  assert.equal(cmd("Deaktiviere den Live-Modus"), "live_off");
  assert.equal(cmd("Gesprächsmodus deaktivieren"), "live_off");
});

test("eigene Sprachbefehle gelten sofort und nur als ganzer Satz", () => {
  WC.setCustom([
    {id: "c1", phrase: "Bild beschreiben", action: "say", text: "Beschreibe das Bild"},
    {id: "c2", phrase: "Kamera bitte", action: "camera"},
  ]);
  try {
    const hit = WC.detect("Bild beschreiben");
    assert.equal(hit.cmd, "custom");
    assert.equal(hit.say, "Beschreibe das Bild");
    assert.equal(WC.detect("Schatzie, Bild beschreiben").cmd, "custom");
    assert.equal(WC.detect("bitte Bild beschreiben").cmd, "custom");
    assert.equal(WC.detect("Kannst du das Bild beschreiben später"), null);
    assert.equal(WC.detect("Kamera bitte").action, "camera");
    const names = WC.list().map(item => item.phrase);
    const sorted = names.slice().sort((a, b) => a.localeCompare(b, "de"));
    assert.deepEqual(names, sorted);
    assert.equal(WC.detect("stopp").cmd, "stop");
  } finally {
    WC.setCustom([]);
  }
});

test("erkennt Stopp", () => {
  assert.equal(cmd("stopp"), "stop");
  assert.equal(cmd("Schatzie, stoppe"), "stop");
  assert.equal(cmd("ende"), "stop");
  assert.equal(cmd("hör auf"), "stop");
  assert.equal(cmd("sei still"), "stop");
  assert.equal(cmd("sei ruhig"), "stop");
  assert.equal(cmd("schweig"), "stop");
  assert.equal(cmd("pssst"), "stop");
  assert.equal(cmd("schluss"), "stop");
  assert.equal(cmd("genug"), "stop");
  assert.equal(cmd("stoppen"), "stop");
});

test("löst nicht bei normalen Sätzen aus", () => {
  assert.equal(cmd("Wie spät ist es?"), null);
  assert.equal(cmd("Bitte beschreibe das Bild"), null);
  assert.equal(cmd("Die Kamera ist schön"), null);
  assert.equal(cmd("Ich schicke dir später den Text"), null);
  assert.equal(cmd("Kannst du den Text abschicken?"), null);
  assert.equal(cmd("Live-Kamera verbinden"), null);
  assert.equal(cmd("Die Kamera ist automatisch an"), null);
  assert.equal(cmd("Die Kamera ist auf Auto"), null);
  assert.equal(cmd("Sende das Bild"), null);
});

test("liefert lesbare Bezeichnungen", () => {
  assert.equal(WC.label({cmd: "send"}), "Text abschicken");
  assert.equal(WC.label({cmd: "camera"}), "Kamera verbinden");
  assert.equal(WC.label({cmd: "camera_auto"}), "Kamera auf Auto");
  assert.equal(WC.label({cmd: "live_on"}), "Live-Modus starten");
  assert.equal(WC.label({cmd: "live_off"}), "Live-Modus beenden");
});

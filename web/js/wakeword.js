/* Wake-Wort-Erkennung · auswählbar
 *
 * Die Web-Speech-API liefert je nach Browser, Mikrofon und Aussprache
 * unterschiedliche Schreibweisen (Schatzi, Schatzie, Schatzy, Schaetzie …).
 * Diese kleine, DOM-freie Hilfe erkennt das aktuelle Wake-Wort als
 * eigenständiges Wort und gibt den Text NACH dem Wake-Wort zurück.
 *
 * Neben dem Standard „Schatzie“ lassen sich weitere feste Vorgaben und
 * eigene Phrasen verwenden (setWord). Umlaute werden tolerant behandelt
 * (ä = ae, ö = oe, ü = ue, ß = ss).
 *
 * Sie wird im Browser als window.WakeWord geladen und in Node direkt
 * importiert (siehe tests/wakeword.test.mjs).
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.WakeWord = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_WORD = "Schatzie";
  const MAX_LEN = 48;

  const PRESETS = [
    {word: "Schatzie", label: "Schatzie"},
    {word: "Nacke", label: "Nacke"},
    {word: "Hey Nacke", label: "Hey Nacke"},
    {word: "Computer", label: "Computer"},
    {word: "Jarvis", label: "Jarvis"},
    {word: "Frida", label: "Frida"},
    {word: "Luna", label: "Luna"},
    {word: "Nova", label: "Nova"},
  ];

  let current = DEFAULT_WORD;

  // Erlaubt Buchstaben, Zahlen, Leerzeichen und Bindestriche. Alles andere
  // (Satzzeichen, Emojis …) wird zu einem Leerzeichen. Ohne Buchstabe/Zahl
  // bleibt ein leerer String – die UI zeigt dann einen Hinweis.
  function sanitize(word) {
    let s = String(word == null ? "" : word)
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .replace(/\s*-\s*/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (s.length > MAX_LEN) s = s.slice(0, MAX_LEN).trim();
    if (!/[\p{L}\p{N}]/u.test(s)) return "";
    return s;
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function charPattern(ch) {
    switch (ch) {
      case "ä": return "(?:ä|ae)";
      case "ö": return "(?:ö|oe)";
      case "ü": return "(?:ü|ue)";
      case "ß": return "(?:ß|ss)";
      default: return escapeRe(ch);
    }
  }

  // Zerlegt ein Wort in Regex-Bausteine und erlaubt die umgekehrte
  // Umlaut-Schreibweise („ae“ in der Eingabe, „ä“ in der Erkennung).
  function wordPattern(part) {
    const chars = [...part];
    let out = "";
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const next = chars[i + 1];
      if (ch === "a" && next === "e") { out += "(?:ae|ä)"; i++; }
      else if (ch === "o" && next === "e") { out += "(?:oe|ö)"; i++; }
      else if (ch === "u" && next === "e") { out += "(?:ue|ü)"; i++; }
      else out += charPattern(ch);
    }
    return out;
  }

  function phraseRegex(word) {
    const w = sanitize(word);
    if (!w) return null;
    // Beim Standardwort bleiben die bekannten Varianten erhalten
    // (Schatzi, Schatzy, Schaetzie, Schätzie, „Schatz i“).
    if (w.toLowerCase() === "schatzie") {
      return /(?:^|[^\p{L}\p{N}])(sch(?:a|ä|ae)(?:t|tt)?z[\s-]*(?:i|ie|y|iee))(?=$|[^\p{L}\p{N}])/iu;
    }
    const sep = "[\\s,.;:!?–—-]+";
    const body = w.split(/[\s-]+/).filter(Boolean).map(wordPattern).join(sep);
    if (!body) return null;
    return new RegExp("(?:^|[^\\p{L}\\p{N}])(?:" + body + ")(?=$|[^\\p{L}\\p{N}])", "iu");
  }

  function match(text, word) {
    const raw = String(text || "");
    const re = phraseRegex(word === undefined ? current : word);
    if (!re) return null;
    const found = re.exec(raw);
    if (!found) return null;
    return raw.slice(found.index + found[0].length)
      .replace(/^[\s,.;:!?–—-]+/, "");
  }

  function test(text, word) {
    return match(text, word) !== null;
  }

  function getWord() {
    return current;
  }

  function setWord(word) {
    current = sanitize(word) || DEFAULT_WORD;
    return current;
  }

  function labelFor(word) {
    return "„" + (sanitize(word) || DEFAULT_WORD) + "“";
  }

  return {
    DEFAULT_WORD,
    presets: PRESETS,
    sanitize,
    getWord,
    setWord,
    labelFor,
    match,
    test,
    get word() { return current; },
    get label() { return labelFor(current); },
  };
});

/* Live-Gespräch · Sprach-Hilfen
 *
 * DOM-frei: läuft im Browser als window.LiveSpeech und in Node direkt
 * (tests/livespeech.test.mjs).
 *
 *  - clean(text)        Modelltext → vorlesbarer Text (ohne Markdown,
 *                       Werkzeug-Direktiven, Links, Emojis)
 *  - createChunker()    zerlegt den gestreamten Antworttext in Sprech-
 *                       häppchen, damit die Stimme schon während des
 *                       Schreibens einsetzen kann
 *  - echoScore(h, s)    wie stark das Gehörte dem gerade Gesprochenen
 *                       gleicht (0 … 1) – schützt vor Selbst-Unterbrechung
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.LiveSpeech = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DIRECTIVE_RE = /\[\[[\s\S]*?\]\]/g;
  const CODE_RE = /```[\s\S]*?```/g;
  const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu;

  function clean(text) {
    return String(text || "")
      .replace(CODE_RE, " ")
      .replace(DIRECTIVE_RE, " ")
      .replace(/!?\[([^\]\n]*)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(EMOJI_RE, " ")
      .replace(/\[\s*sprachnachricht\s*\]\s*:?|\bsprachnachricht\s*:/gi, " ")
      .replace(/\b(\d{1,2})\s*\/\s*10\b/g, "$1 von 10")
      .replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, "")
      .replace(/[*_#>`~|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Satzende: . ! ? … (auch mehrfach), optional schließende Anführungszeichen/
  // Klammern, danach Leerraum.  Zeilenumbrüche gelten ebenfalls als Grenze.
  const SENTENCE_END = /[.!?…]+["'“”»)\]]*(?=\s)|\n+/g;
  const SOFT_BREAK = /[,;:–—](?=\s)/g;

  function boundaryAfter(re, s, minPos) {
    re.lastIndex = 0;
    let end = -1, m;
    while ((m = re.exec(s))) {
      const e = m.index + m[0].length;
      if (e >= minPos) { end = e; break; }
      if (m[0].length === 0) re.lastIndex++;
    }
    return end;
  }

  /* Hält Text zurück, solange eine Werkzeug-Direktive [[ … ]] oder ein
     Codeblock ``` … ``` noch offen ist – sonst würde die Stimme sie vorlesen. */
  function openStructureAt(s) {
    const dir = s.lastIndexOf("[[");
    if (dir !== -1 && s.indexOf("]]", dir) === -1) return dir;
    const fences = s.split("```").length - 1;
    if (fences % 2 === 1) return s.lastIndexOf("```");
    return -1;
  }

  function createChunker(opts) {
    const o = Object.assign({ firstMin: 24, minLen: 40, hardMax: 220 }, opts || {});
    let buf = "";
    let emitted = 0;

    function cut(pos) {
      const piece = clean(buf.slice(0, pos));
      buf = buf.slice(pos);
      if (!piece || !/[\p{L}\p{N}]/u.test(piece)) return null;
      emitted++;
      return piece;
    }

    function take() {
      const out = [];
      buf = buf.replace(CODE_RE, " ").replace(DIRECTIVE_RE, " ");
      for (;;) {
        const hold = openStructureAt(buf);
        const view = hold === -1 ? buf : buf.slice(0, hold);
        if (!view.trim()) break;
        const min = emitted === 0 ? o.firstMin : o.minLen;
        let pos = boundaryAfter(SENTENCE_END, view, Math.min(min, view.length));
        if (pos === -1 && emitted === 0) pos = boundaryAfter(SOFT_BREAK, view, o.firstMin);
        if (pos === -1 && view.length > o.hardMax) {
          const sp = view.lastIndexOf(" ", o.hardMax);
          pos = sp > o.firstMin ? sp : o.hardMax;
        }
        if (pos === -1) break;
        const piece = cut(pos);
        if (piece) out.push(piece);
      }
      return out;
    }

    return {
      push(delta) {
        buf += String(delta || "");
        return take();
      },
      flush() {
        const out = take();
        const rest = clean(buf);
        buf = "";
        if (rest && /[\p{L}\p{N}]/u.test(rest)) { out.push(rest); emitted++; }
        return out;
      },
      reset() { buf = ""; emitted = 0; },
    };
  }

  function words(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter(Boolean);
  }

  /* Anteil der gehörten (bedeutungstragenden) Wörter, die auch im gerade
     gesprochenen Text vorkommen.  1 = sehr wahrscheinlich das eigene Echo. */
  function echoScore(heard, spoken) {
    const h = words(heard).filter(w => w.length >= 3);
    if (!h.length) return 0;
    const s = new Set(words(spoken));
    if (!s.size) return 0;
    let hit = 0;
    for (const w of h) if (s.has(w)) hit++;
    return hit / h.length;
  }

  return { clean, createChunker, echoScore, words };
});

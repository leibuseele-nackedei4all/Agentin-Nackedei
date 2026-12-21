/* Sprachbefehle · nach dem Wake-Wort
 *
 * Erkennt die festen Kurzbefehle, die direkt nach dem Wake-Wort gesprochen
 * werden. Die Datei ist DOM-frei: Sie läuft im Browser als
 * window.WakeCommands und in Node direkt (tests/wakecommands.test.mjs).
 *
 * Bewusst nur kurze, vollständige Sätze erkennen – damit normale Diktate
 * wie „Kannst du den Text später abschicken?“ nicht versehentlich einen
 * Befehl auslösen.
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.WakeCommands = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CAM = "(?:handy[ -]?(?:kamera|cam)|kamera|webcam|irium|iriun)";
  const AUTO_MODE = "(?:automatik[- ]?modus|auto[- ]?modus)";
  const FILLER = /\b(?:bitte|mal|jetzt|schnell|sofort)\b/g;

  function normalize(text) {
    let s = String(text || "")
      .toLowerCase()
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/ß/g, "ss")
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    // Ein optional vorangestelltes Standard-Wake-Wort darf den Befehl nicht stören.
    s = s.replace(/^(?:hey|hallo|na)\s+/, "");
    s = s.replace(/^sch(?:a|ae)(?:t|tt)?z[\s-]*(?:i|ie|y|iee)\s+/, "");
    // Höflichkeits-Füllwörter entfernen – hält die Muster kurz und stabil.
    s = s.replace(FILLER, " ").replace(/\s+/g, " ").trim();
    return s;
  }

  function words(s) {
    return s ? s.split(/\s+/).filter(Boolean) : [];
  }

  function match(re, s) {
    return re.test(s);
  }

  const SEND = [
    /^(?:den |diesen |meinen |die |meine )?(?:text|nachricht|antwort|eingabe) (?:abschicken|absenden|senden|rausschicken|losschicken)$/,
    /^(?:schick|schicke|sende) (?:den |diesen |meinen |die |meine )?(?:text|nachricht|antwort|eingabe)(?: ab| raus| los)?$/,
    /^(?:schick|schicke|sende) (?:das|es)(?: ab| raus| los)?$/,
    /^(?:das |es )?(?:abschicken|absenden|senden|rausschicken|losschicken)$/,
    /^(?:ab damit|raus damit)$/,
  ];

  const CAM_CONNECT = [
    new RegExp("^(?:verbinde|starte|aktiviere|oeffne|offne|mach|schalte) (?:die |den |das )?" +
      CAM + "(?: automatisch)?(?: an| auf| ein)?$"),
    new RegExp("^(?:die |den |das )?" + CAM +
      "(?: automatisch)? (?:verbinden|starten|einschalten|anschalten|aktivieren|oeffnen|offnen|anmachen|an)$"),
    /^(?:verbinde|starte|schalte) (?:die |den |das )?(?:handy ?kamera|irium|iriun)(?: an| ein)?$/,
  ];

  const LIVE_ON = [
    /^(?:starte |schalte |mach |aktiviere )?(?:den |das )?live(?:[- ]?(?:chat|modus|gespraech|gespraechsmodus))?(?: an| ein| starten| start| einschalten| anschalten| aktivieren| anmachen)?$/,
    /^(?:gespraechs[- ]?modus|chat[- ]?modus|live[- ]?gespraech)(?: starten| an| ein| einschalten| anschalten| aktivieren| anmachen)?$/,
    /^(?:starte|beginne) (?:ein |das )?(?:live-)?gespraech$/,
  ];

  const LIVE_OFF = [
    /^(?:beende|beendet|stoppe|stopp|stop|schalte|deaktiviere) (?:den |das )?live(?:[- ]?(?:chat|modus|gespraech))?(?: aus| beenden| stoppen| stop| ende| ausschalten| deaktivieren| ausmachen)?$/,
    /^live(?:[- ]?(?:chat|modus|gespraech))?(?: aus| beenden| stoppen| stop| ende| ausschalten| deaktivieren| ausmachen)$/,
    /^(?:gespraech|gespraechs[- ]?modus) (?:beenden|aus|stoppen|ende|deaktivieren|ausmachen)$/,
  ];

  const PHOTO = [
    /^(?:nimm|mache|mach|schiess|schiesse|shoot) (?:ein |mal ein |bitte ein )?foto(?: auf| aufnehmen)?$/,
    /^(?:ein )?foto (?:aufnehmen|machen|schiessen|schießen)$/,
    /^(?:schnappschuss|snapshot)(?: machen| aufnehmen)?$/,
  ];

  const STOP = [
    /^(?:stopp|stoppe|stoppen|stop|halt|ende|beende|beenden|aufhoeren|abbrechen|ruhe|sei still|sei ruhig|schweig|still|pssst|pause|schluss|genug|halt die klappe|hoer(?:e)? auf)$/,
  ];

  const LABELS = {
    send: "Text abschicken",
    camera: "Kamera verbinden",
    camera_auto: "Kamera auf Auto",
    photo: "Foto aufnehmen",
    live_on: "Live-Modus starten",
    live_off: "Live-Modus beenden",
    stop: "Stopp",
  };

  const ACTIONS = {
    say: "Nachricht senden",
    send: "Text im Feld abschicken",
    camera: "Kamera verbinden",
    camera_auto: "Kamera auf Auto",
    photo: "Foto aufnehmen",
    live_on: "Live-Modus starten",
    live_off: "Live-Modus beenden",
    stop: "Stopp",
  };

  const BUILTIN = [
    {id: "builtin-photo", phrase: "Foto aufnehmen", action: "photo", builtin: true},
    {id: "builtin-camera", phrase: "Kamera verbinden", action: "camera", builtin: true},
    {id: "builtin-camera-auto", phrase: "Kamera auf Auto", action: "camera_auto", builtin: true},
    {id: "builtin-live-off", phrase: "Live-Modus beenden", action: "live_off", builtin: true},
    {id: "builtin-live-on", phrase: "Live-Modus starten", action: "live_on", builtin: true},
    {id: "builtin-stop", phrase: "Stopp", action: "stop", builtin: true},
    {id: "builtin-send", phrase: "Text abschicken", action: "send", builtin: true},
  ];

  let customs = [];

  function cameraAuto(s) {
    const hasCam = new RegExp("(?:^|\\s)" + CAM + "(?:\\s|$)").test(s);
    const hasAuto = new RegExp("(?:^|\\s)(?:auto|automatik|automatisch(?:e[nrs]?)?|" + AUTO_MODE + ")(?:\\s|$)").test(s);
    if (!hasCam || !hasAuto) return false;
    // „Die Kamera ist automatisch an“ ist eine Aussage, kein Befehl.
    if (/(?:^|\s)(?:ist|sind|war|waren)(?:\s|$)/.test(s)) return false;
    if (words(s).length > 12) return false;
    // „Kamera Automatikmodus“ / „Kamera in den Auto-Modus“ ist eindeutig.
    if (new RegExp("(?:^|\\s)" + AUTO_MODE + "(?:\\s|$)").test(s)) return true;
    // „Kamera automatisch“ allein reicht; sonst muss ein Stell-/Moduswort dabei sein.
    if (words(s).length <= 3) return true;
    return /(?:^|\s)(?:auf|einstellen|einstelle|stelle|stellen|schalten|schalte|einschalten|anschalten|anmachen|umschalten|umstellen|modus)(?:\s|$)/.test(s);
  }

  function sanitizePhrase(word) {
    let s = String(word == null ? "" : word)
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (s.length > 64) s = s.slice(0, 64).trim();
    if (!/[\p{L}\p{N}]/u.test(s)) return "";
    return s;
  }

  function setCustom(list) {
    const next = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
      const phrase = sanitizePhrase(item && item.phrase);
      const key = normalize(phrase);
      if (!phrase || !key || seen.has(key)) continue;
      const action = ACTIONS[item.action] ? item.action : "say";
      const text = String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 400);
      const say = text || phrase;
      next.push({
        id: String(item.id || ("c-" + next.length)),
        phrase,
        action,
        text: action === "say" ? say : "",
        builtin: false,
      });
      seen.add(key);
    }
    customs = next;
    return customs.slice();
  }

  function matchCustom(s) {
    if (!s || words(s).length > 12) return null;
    for (const item of customs) {
      if (normalize(item.phrase) === s) return item;
    }
    return null;
  }

  function detect(text) {
    const s = normalize(text);
    if (!s) return null;

    // Stopp und Live-Aus bleiben immer sicher, auch wenn ein eigener
    // Befehl genauso heißt. Eigene Sätze gelten nur als ganzer Satz.
    if (LIVE_OFF.some(re => match(re, s))) return { cmd: "live_off", text: s };
    if (STOP.some(re => match(re, s))) return { cmd: "stop", text: s };
    const custom = matchCustom(s);
    if (custom) {
      return {
        cmd: "custom",
        text: s,
        id: custom.id,
        phrase: custom.phrase,
        action: custom.action,
        say: custom.text,
      };
    }
    if (PHOTO.some(re => match(re, s))) return { cmd: "photo", text: s };
    if (LIVE_ON.some(re => match(re, s))) return { cmd: "live_on", text: s };
    if (CAM_CONNECT.some(re => match(re, s))) return { cmd: "camera", text: s };
    if (cameraAuto(s)) return { cmd: "camera_auto", text: s };
    if (SEND.some(re => match(re, s))) return { cmd: "send", text: s };
    return null;
  }

  function list() {
    const own = customs.map(item => ({
      id: item.id,
      phrase: item.phrase,
      action: item.action,
      text: item.text,
      builtin: false,
      label: item.phrase,
    }));
    return BUILTIN.concat(own).sort((a, b) =>
      String(a.phrase).localeCompare(String(b.phrase), "de", {sensitivity: "base"}));
  }

  function label(cmd) {
    if (cmd && cmd.cmd === "custom") return cmd.phrase || "Eigener Sprachbefehl";
    const key = typeof cmd === "string" ? cmd : (cmd && cmd.cmd);
    return LABELS[key] || "Sprachbefehl";
  }

  function actionLabel(action) {
    return ACTIONS[action] || ACTIONS.say;
  }

  return {
    normalize, detect, label, sanitizePhrase, setCustom, list, actionLabel,
    commands: Object.keys(LABELS),
    actions: ACTIONS,
  };
});

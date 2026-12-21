/* KI-Chat · Nacke*Dei · USB-Stick — Frontend-Logik */
"use strict";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

const state = {
  cfg: null, sid: null, sessions: [], notes: [],
  voiceOn: true, searchOn: false, imgs: [],
  busy: false, ctrl: null, title: "Neue Unterhaltung",
  agentId: null,
};

const AGENT_ACTIVE_KEY = "nackedee.agent.active.v1";
const SIDEBAR_CATS_KEY = "nackedee.sidebar.cats.v1";
const SETTINGS_PANE_KEY = "nackedee.settings.pane.v1";

/* ============================== MCU · Mikrofon ============================== */
const MCU_PREFS_KEY = "nackedee.mcu.prefs.v1";
const mcu = {
  rec: null, active: false, starting: false, test: false,
  baseText: "", finalText: "", interim: "", lang: "de-DE", autoSend: false,
  deviceLabel: "", deviceCount: 0, timer: null, startedAt: 0,
  restartTimer: null, fatal: false, writing: false, lastError: "",
  stream: null, track: null, deviceId: "", wakeEnabled: false,
};
let srTrackOk = true;

function mcuSR() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function mcuJoin(...parts) {
  return parts.map(s => String(s || "").trim()).filter(Boolean).join(" ")
    .replace(/\s+([,.!?;:])/g, "$1");
}

/* Chrome beendet SpeechRecognition regelmäßig. Ein gesundes Ende (die Session
   lebte länger als 800 ms) startet sofort neu. Stirbt der Dienst aber sofort,
   darf das nicht alle 260 ms endlos weitergehen. */
function speechRestartDelay(bucket, baseMs) {
  const now = Date.now();
  const started = bucket.recAliveAt || 0;
  const lived = started ? now - started : 0;
  bucket.recAliveAt = 0;
  if (lived >= 800) {
    bucket.rapidRestarts = 0;
    return baseMs;
  }
  bucket.rapidRestarts = (bucket.rapidRestarts || 0) + 1;
  if (bucket.rapidRestarts >= 6) return -1;
  return Math.min(baseMs * (2 ** (bucket.rapidRestarts - 1)), 8000);
}

const SPEECH_RESTART_GAVE_UP = "Der Browser-Sprachdienst bricht sofort ab. Bitte die Seite neu laden oder Chrome/Edge mit Internet nutzen.";

function mcuLoadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(MCU_PREFS_KEY) || "{}");
    if (typeof p.lang === "string" && p.lang) mcu.lang = p.lang;
    if (typeof p.deviceId === "string") mcu.deviceId = p.deviceId;
    mcu.autoSend = !!p.autoSend;
    mcu.wakeEnabled = !!p.wakeEnabled;
    if (typeof p.wakeWord === "string" && p.wakeWord.trim() &&
        window.WakeWord && typeof window.WakeWord.setWord === "function") {
      window.WakeWord.setWord(p.wakeWord);
    }
  } catch {}
}

function mcuSavePrefs() {
  try {
    const wakeWord = (window.WakeWord && typeof window.WakeWord.getWord === "function")
      ? window.WakeWord.getWord() : "Schatzie";
    localStorage.setItem(MCU_PREFS_KEY, JSON.stringify({
      lang: mcu.lang, autoSend: mcu.autoSend,
      deviceId: mcu.deviceId, wakeEnabled: mcu.wakeEnabled,
      wakeWord,
    }));
  } catch {}
}

function mcuOpenMic(deviceId) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const e = new Error("getUserMedia fehlt"); e.name = "NotSupportedError"; throw e;
  }
  const id = String(deviceId === undefined ? mcu.deviceId : deviceId || "").trim();
  const audio = id
    ? { deviceId: { exact: id }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    : true;
  return navigator.mediaDevices.getUserMedia({ audio, video: false }).catch(err => {
    if (id && err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
      mcuSetSettingsStatus("err", "Ausgewähltes Mikrofon nicht verfügbar – Standard-Mikrofon wird verwendet.");
      return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    throw err;
  });
}

function mcuStopStream() {
  const s = mcu.stream;
  mcu.stream = null;
  mcu.track = null;
  if (s) s.getTracks().forEach(t => { try { t.stop(); } catch {} });
}

function srStartTrack(rec, track) {
  if (!track || !srTrackOk) { rec.start(); return false; }
  try {
    rec.start(track);
    return true;
  } catch (e) {
    const n = e && e.name;
    if (n === "NotSupportedError" || n === "TypeError") {
      srTrackOk = false;
      rec.start();
      return false;
    }
    throw e;
  }
}

function mcuErrorText(code, context) {
  const c = String(code || "");
  if (c === "NotAllowedError" || c === "PermissionDeniedError" ||
      c === "not-allowed" || c === "service-not-allowed") {
    return "Mikrofonzugriff verweigert. Bitte im Browser über das Schloss-/Mikrofon-Symbol erlauben.";
  }
  if (c === "NotFoundError" || c === "DevicesNotFoundError" || c === "audio-capture") {
    return "Kein Mikrofon gefunden. Bitte ein Mikrofon anschließen und erneut versuchen.";
  }
  if (c === "NotReadableError" || c === "TrackStartError") {
    return "Das Mikrofon wird gerade von einer anderen Anwendung belegt.";
  }
  if (c === "OverconstrainedError") return "Das ausgewählte Mikrofon ist nicht verfügbar.";
  if (c === "NotSupportedError") return "Dieser Browser unterstützt die nötige Mikrofon-API nicht.";
  if (c === "network") return "Der Browser-Sprachdienst ist nicht erreichbar. Bitte Internetverbindung prüfen und Chrome/Edge verwenden (Chromium ohne Google-Sprachdienst kennt die Web-Speech-API oft nicht).";
  if (c === "no-speech") return "Keine Sprache erkannt. Bitte näher am Mikrofon sprechen.";
  if (c === "language-not-supported") return "Die gewählte Erkennungssprache wird von diesem Browser nicht unterstützt.";
  if (c === "aborted") return "Spracheingabe abgebrochen.";
  return context ? `${context} (${c || "unbekannt"})` : `Mikrofonfehler (${c || "unbekannt"}).`;
}

function mcuFmt(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(total / 60)).padStart(2, "0");
  const s = String(total % 60).padStart(2, "0");
  return m + ":" + s;
}

function mcuTick() {
  const el = $("mcu-timer");
  if (el && mcu.startedAt) el.textContent = mcuFmt(Date.now() - mcu.startedAt);
}

function mcuStartTimer() {
  if (!mcu.startedAt) mcu.startedAt = Date.now();
  mcuTick();
  if (!mcu.timer) mcu.timer = setInterval(mcuTick, 1000);
}

function mcuStopTimer() {
  clearInterval(mcu.timer);
  mcu.timer = null;
  mcu.startedAt = 0;
}

function mcuSetPanel(kind, text, interim) {
  const panel = $("mcu-panel");
  if (!panel) return;
  panel.hidden = false;
  panel.className = "mcu-panel" + (kind ? " " + kind : "");
  const stateEl = $("mcu-state");
  if (stateEl) stateEl.textContent = text || "MCU";
  const interimEl = $("mcu-interim");
  if (interimEl) interimEl.textContent = interim || "";
  const devEl = $("mcu-device");
  if (devEl) devEl.textContent = mcu.deviceLabel || "Standard-Mikrofon";
  const stop = $("mcu-stop"), dismiss = $("mcu-dismiss");
  if (stop) stop.hidden = !(kind === "listening" || kind === "loading");
  if (dismiss) dismiss.hidden = kind !== "error";
}

function mcuHidePanel() {
  const panel = $("mcu-panel");
  if (panel) panel.hidden = true;
}

function mcuSetButton(mode) {
  const btn = $("btn-mcu");
  if (!btn) return;
  btn.classList.toggle("on", mode === "on");
  btn.classList.toggle("loading", mode === "loading");
  btn.setAttribute("aria-pressed", mode === "on" ? "true" : "false");
  const use = btn.querySelector("use");
  if (use) use.setAttribute("href", mode === "on" ? "#i-mic-off" : "#i-mic");
  if (!mcuSR()) {
    btn.title = "MCU · Dieser Browser unterstützt keine Spracheingabe";
  } else {
    btn.title = mode === "on"
      ? "MCU · Spracheingabe stoppen"
      : (mode === "loading" ? "MCU · Mikrofon wird vorbereitet …"
        : "MCU · Spracheingabe starten (Mikrofon)");
  }
}

function mcuSetSettingsStatus(kind, text) {
  const el = $("mcu-settings-status");
  if (!el) return;
  el.className = "t4f-meta" + (kind ? " " + kind : "");
  el.textContent = text || "";
}

function mcuRefreshSupport() {
  const box = $("mcu-support");
  const btn = $("btn-mcu");
  const test = $("mcu-test");
  const sr = mcuSR();
  const gum = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const ok = !!sr && gum;
  if (btn) btn.classList.toggle("unsupported", !ok);
  if (test) test.disabled = !ok;
  if (!box) return ok;
  if (!sr) {
    box.className = "t4f-box err";
    box.innerHTML = "<b>Spracheingabe nicht verfügbar.</b> Dieser Browser unterstützt keine <code>SpeechRecognition</code>. Bitte Chromium, Chrome oder Edge verwenden.";
  } else if (!gum) {
    box.className = "t4f-box err";
    box.innerHTML = "<b>Mikrofon-API nicht verfügbar.</b> Bitte die Seite über <code>http://127.0.0.1:8090</code> oder HTTPS öffnen.";
  } else {
    box.className = "t4f-box ok";
    box.innerHTML = "<b>MCU bereit.</b> SpeechRecognition ist verfügbar. Wähle unten das Mikrofon für MCU und den Sprachbefehl.";
  }
  return ok;
}

function mcuFillDeviceSelect(devices) {
  const sel = $("set-mcu-device");
  if (!sel) return;
  const real = (devices || []).filter(d =>
    d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
  const opts = ['<option value="">Standard-Mikrofon (System)</option>'];
  real.forEach((d, i) => {
    const label = d.label || ("Mikrofon " + (i + 1) + " (Name nach Freigabe)");
    opts.push('<option value="' + esc(d.deviceId) + '">' + esc(label) + "</option>");
  });
  if (mcu.deviceId && !real.some(d => d.deviceId === mcu.deviceId)) {
    opts.push('<option value="' + esc(mcu.deviceId) + '">Ausgewähltes Mikrofon (nicht verfügbar)</option>');
  }
  sel.innerHTML = opts.join("");
  sel.value = mcu.deviceId || "";
}

async function mcuListDevices() {
  const box = $("mcu-devices");
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    if (box) box.innerHTML = '<span class="mcu-device-chip none">Mikrofon-API nicht verfügbar</span>';
    return [];
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const devices = all.filter(d => d.kind === "audioinput");
    mcu.deviceCount = devices.length;
    mcuFillDeviceSelect(devices);
    const chosen = mcu.deviceId ? devices.find(d => d.deviceId === mcu.deviceId) : null;
    const def = chosen || devices.find(d => d.deviceId === "default") || devices[0] || null;
    mcu.deviceLabel = def ? (def.label || (chosen ? "Ausgewähltes Mikrofon" : "Standard-Mikrofon")) : "";
    const devEl = $("mcu-device");
    if (devEl) devEl.textContent = mcu.deviceLabel || "Standard-Mikrofon";
    if (!box) return devices;
    if (!devices.length) {
      box.innerHTML = '<span class="mcu-device-chip none">Kein Mikrofon gefunden</span>';
      return devices;
    }
    box.innerHTML = devices.map((d, i) => {
      const label = d.label || ("Mikrofon " + (i + 1) + " (Name nach Freigabe)");
      const isSel = !!chosen && d.deviceId === chosen.deviceId;
      const isDef = d === def;
      return '<span class="mcu-device-chip' + (isDef ? " default" : "") + '" title="' + esc(label) + '">' +
        '<span class="dot' + (isDef ? " ok" : "") + '"></span>' +
        '<span class="mcu-device-label">' + esc(label) + '</span>' +
        (isSel ? " · Ausgewählt" : (isDef ? " · Standard" : "")) + "</span>";
    }).join("");
    return devices;
  } catch (e) {
    mcu.deviceCount = 0;
    mcu.deviceLabel = "";
    if (box) box.innerHTML = '<span class="mcu-device-chip none">Geräte konnten nicht gelesen werden</span>';
    return [];
  }
}

async function mcuRequestPermission() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    mcuSetSettingsStatus("err", mcuErrorText("NotSupportedError"));
    return false;
  }
  if (mcu.stream || wake.stream) {
    await mcuListDevices();
    mcuSetSettingsStatus("ok", mcu.deviceCount
      ? "Mikrofon freigegeben. " + mcu.deviceCount + " Eingang" + (mcu.deviceCount === 1 ? "" : "e") + " gefunden."
      : "Mikrofon freigegeben, aber kein Eingang gefunden.");
    return true;
  }
  mcuSetSettingsStatus("", "Mikrofonzugriff wird angefragt …");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    await mcuListDevices();
    mcuSetSettingsStatus("ok", mcu.deviceCount
      ? "Mikrofon freigegeben. " + mcu.deviceCount + " Eingang" + (mcu.deviceCount === 1 ? "" : "e") + " gefunden."
      : "Mikrofon freigegeben, aber kein Eingang gefunden.");
    return true;
  } catch (e) {
    const msg = mcuErrorText(e && e.name, "Mikrofonzugriff fehlgeschlagen");
    mcuSetSettingsStatus("err", msg);
    return false;
  }
}

function mcuSetInput(text) {
  const ta = $("input");
  if (!ta) return;
  mcu.writing = true;
  ta.value = text;
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 140) + "px";
  mcu.writing = false;
}

function mcuCompose() {
  return mcuJoin(mcu.baseText, mcu.finalText, mcu.interim);
}

function mcuFail(message, code) {
  const wasTest = mcu.test;
  const msg = message || mcuErrorText(code);
  mcu.active = false;
  mcu.starting = false;
  mcu.test = false;
  mcu.fatal = true;
  mcu.interim = "";
  clearTimeout(mcu.restartTimer);
  mcu.restartTimer = null;
  mcuStopTimer();
  const rec = mcu.rec;
  mcu.rec = null;
  if (rec) {
    try { rec.onend = null; rec.onresult = null; rec.onerror = null; rec.abort(); } catch {}
  }
  mcuStopStream();
  mcuSetButton(null);
  mcuSetPanel("error", "MCU · " + msg);
  mcuSetSettingsStatus("err", msg);
  if (typeof wakeResume === "function") wakeResume("mcu");
  if (wasTest) {
    const t = $("mcu-test"), s = $("mcu-test-stop");
    if (t) t.hidden = false;
    if (s) s.hidden = true;
  }
}

function mcuAttachRecognition() {
  const SR = mcuSR();
  if (!SR) { mcuFail(mcuErrorText("NotSupportedError")); return; }
  if (mcu.track && mcu.track.readyState === "ended") {
    mcuFail("Das ausgewählte Mikrofon wurde getrennt. Bitte erneut starten.");
    return;
  }
  let rec;
  try {
    rec = new SR();
  } catch (e) {
    mcuFail(mcuErrorText(e && e.name, "Spracherkennung konnte nicht gestartet werden"));
    return;
  }
  rec.lang = mcu.lang || "de-DE";
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    if (!mcu.active) {
      try { rec.stop(); } catch {}
      return;
    }
    mcu.recAliveAt = Date.now();
    mcuSetButton("on");
    mcuSetPanel("listening", mcu.test ? "MCU-Test hört zu …" : "MCU hört zu …", mcu.interim);
    mcuStartTimer();
    mcuSetSettingsStatus("", "MCU aktiv · " + (mcu.lang || "de-DE"));
  };

  rec.onresult = ev => {
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const txt = ((res[0] && res[0].transcript) || "").trim();
      if (!txt) continue;
      if (res.isFinal) mcu.finalText = mcuJoin(mcu.finalText, txt);
      else interim = mcuJoin(interim, txt);
    }
    mcu.interim = interim;
    const text = mcuCompose();
    if (mcu.test) {
      mcuSetSettingsStatus("", "MCU-Test · " + (text || "…"));
    } else {
      mcuSetInput(text);
    }
    if (mcu.active) {
      mcuSetPanel("listening", mcu.test ? "MCU-Test hört zu …" : "MCU hört zu …", interim || text);
    }
  };

  rec.onerror = ev => {
    const code = (ev && ev.error) || "";
    mcu.lastError = code;
    if (code === "aborted") return;
    if (code === "no-speech") {
      if (mcu.active) mcuSetPanel("listening", "Keine Sprache erkannt – bitte weitersprechen …");
      return;
    }
    if (code === "not-allowed" || code === "service-not-allowed" ||
        code === "audio-capture" || code === "network" ||
        code === "language-not-supported") {
      mcu.fatal = true;
      mcuFail(mcuErrorText(code), code);
    }
  };

  rec.onend = () => {
    if (mcu.rec === rec) mcu.rec = null;
    if (!mcu.active || mcu.fatal) { mcuStopTimer(); return; }
    const delay = speechRestartDelay(mcu, 260);
    if (delay < 0) {
      mcu.fatal = true;
      mcuFail(SPEECH_RESTART_GAVE_UP, "network");
      return;
    }
    clearTimeout(mcu.restartTimer);
    mcu.restartTimer = setTimeout(() => {
      if (mcu.active && !mcu.fatal) mcuAttachRecognition();
    }, delay);
  };

  mcu.rec = rec;
  try {
    srStartTrack(rec, mcu.track);
  } catch (e) {
    mcuFail(mcuErrorText(e && e.name, "Spracherkennung konnte nicht gestartet werden"));
  }
}

async function mcuStart(opts = {}) {
  if (mcu.active || mcu.starting) { mcuStop({ manual: true }); return; }
  if (live.on) await liveSetEnabled(false, { silent: true, noWake: true });
  if (!mcuRefreshSupport()) {
    mcuFail("Spracheingabe wird von diesem Browser nicht unterstützt.");
    return;
  }
  if (typeof wakePause === "function") wakePause("mcu");
  mcu.fatal = false;
  mcu.rapidRestarts = 0;
  mcu.recAliveAt = 0;
  mcu.test = !!opts.test;
  mcu.baseText = mcu.test ? "" : ($("input") ? $("input").value : "");
  mcu.finalText = "";
  mcu.interim = "";
  mcu.lastError = "";
  mcu.startedAt = 0;
  mcu.starting = true;
  mcuSetButton("loading");
  mcuSetPanel("loading", mcu.test ? "MCU-Test · Mikrofon wird vorbereitet …" : "MCU · Mikrofon wird vorbereitet …");
  if (mcu.test) {
    const t = $("mcu-test"), s = $("mcu-test-stop");
    if (t) t.hidden = true;
    if (s) s.hidden = false;
    mcuSetSettingsStatus("", "MCU-Test läuft …");
  }
  try {
    const stream = await mcuOpenMic();
    if (!mcu.starting) {
      stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
      return;
    }
    mcu.stream = stream;
    mcu.track = stream.getAudioTracks()[0] || null;
    if (!mcu.track) {
      const e = new Error("Kein Audiotrack"); e.name = "NotFoundError"; throw e;
    }
    const track = mcu.track;
    track.addEventListener("ended", () => {
      if (mcu.track === track && (mcu.active || mcu.starting)) {
        mcuFail("Das Mikrofon wurde getrennt. Bitte erneut starten.");
      }
    });
    if (track.label) mcu.deviceLabel = track.label;
    await mcuListDevices();
    if (!mcu.starting) { mcuStopStream(); return; }
    mcu.starting = false;
    mcu.active = true;
    mcuAttachRecognition();
    mcuSetButton("on");
    if (!mcu.test && $("input")) $("input").focus();
  } catch (e) {
    mcuStopStream();
    if (!mcu.starting && !mcu.active) return;
    mcu.starting = false;
    mcuFail(mcuErrorText(e && e.name, "MCU konnte nicht starten"));
  }
}

function mcuStop(opts = {}) {
  const wasActive = mcu.active || mcu.starting || !!mcu.rec;
  const wasTest = mcu.test;
  mcu.active = false;
  mcu.starting = false;
  mcu.test = false;
  mcu.fatal = false;
  clearTimeout(mcu.restartTimer);
  mcu.restartTimer = null;
  mcuStopTimer();
  const rec = mcu.rec;
  mcu.rec = null;
  if (rec) {
    try { rec.onend = null; rec.onresult = null; rec.onerror = null; rec.stop(); } catch {}
  }
  mcuStopStream();
  if (!wasActive) {
    mcuSetButton(null);
    if (!opts.noWake && typeof wakeResume === "function") wakeResume("mcu");
    return;
  }
  if (wasTest) {
    if (!mcu.finalText && mcu.interim) mcu.finalText = mcuJoin(mcu.finalText, mcu.interim);
    mcu.interim = "";
    const text = mcuCompose();
    mcuSetSettingsStatus(text ? "ok" : "", text ? "MCU-Test beendet: " + text : "MCU-Test beendet – keine Sprache erkannt.");
    const t = $("mcu-test"), s = $("mcu-test-stop");
    if (t) t.hidden = false;
    if (s) s.hidden = true;
  } else {
    if (!mcu.finalText && mcu.interim) mcu.finalText = mcuJoin(mcu.finalText, mcu.interim);
    mcu.interim = "";
    mcuSetInput(mcuCompose());
    mcuSetSettingsStatus("", "MCU bereit.");
    const text = (mcu.finalText || "").trim();
    if (opts.manual && mcu.autoSend && text && !state.busy) setTimeout(() => send(), 60);
  }
  mcu.baseText = "";
  mcu.finalText = "";
  mcu.interim = "";
  mcuSetButton(null);
  mcuHidePanel();
  if (!opts.noWake && typeof wakeResume === "function") wakeResume("mcu");
}

function mcuInit() {
  mcuLoadPrefs();
  const lang = $("set-mcu-lang");
  if (lang) lang.value = mcu.lang;
  const auto = $("set-mcu-autosend");
  if (auto) auto.checked = mcu.autoSend;
  const wakeBox = $("set-wake-enabled");
  if (wakeBox) wakeBox.checked = mcu.wakeEnabled;
  mcuRefreshSupport();
  mcuListDevices();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", () => mcuListDevices());
  }
}

/* ============================== Wake-Wort · auswählbar ============================== */
function wakeWord() {
  const W = window.WakeWord;
  if (W && typeof W.getWord === "function") return W.getWord();
  return "Schatzie";
}

function wakeLabel() {
  const W = window.WakeWord;
  if (W && typeof W.labelFor === "function") return W.labelFor(wakeWord());
  return "„" + wakeWord() + "“";
}

const WAKE_SILENCE_MS = 3000;          // Stille NACH erkannter Sprache
const WAKE_START_TIMEOUT_MS = 8000;    // Zeit bis zum ersten gesprochenen Wort
const WAKE_SCAN_MS = 200;
const WAKE_RMS = 0.02;

const wake = {
  enabled: false, phase: "off", stream: null, track: null, gen: 0,
  sr: null, dictRec: null, restartTimer: null, rearmTimer: null,
  fatal: false, suspended: "", shutdown: false, lastError: "",
  audioCtx: null, analyser: null, audioSource: null, vadData: null,
  silenceTimer: null, lastVoiceAt: 0, dict: null, timer: null,
  armTimer: null, dictStartTimer: null, netFails: 0,
  lastHeard: "", lastHeardAt: 0, heardTimer: null,
  note: "", noteAt: 0, noteTimer: null,
};

function wakeCompose() {
  const d = wake.dict;
  return d ? mcuJoin(d.baseText, d.finalText, d.interim) : "";
}

function wakeHeardSuffix() {
  const bits = [];
  if (wake.note && Date.now() - wake.noteAt <= 5200) {
    bits.push(wake.note.replace(/\s+/g, " ").trim().slice(0, 90));
  }
  if (wake.lastHeard && Date.now() - wake.lastHeardAt <= 5200) {
    const text = wake.lastHeard.replace(/\s+/g, " ").trim().slice(0, 80);
    if (text) bits.push("gehört: „" + text + "“");
  }
  return bits.length ? " · " + bits.join(" · ") : "";
}

function wakeSetNote(text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return;
  wake.note = raw;
  wake.noteAt = Date.now();
  clearTimeout(wake.noteTimer);
  wake.noteTimer = setTimeout(() => {
    if (wake.note === raw) wake.note = "";
    if (wake.phase === "listening" || wake.phase === "arming") wakeRender();
  }, 5400);
  if (wake.phase === "listening" || wake.phase === "arming") wakeRender();
}

function wakeStatusText() {
  const dev = (wake.track && wake.track.label) || mcu.deviceLabel || "Standard-Mikrofon";
  switch (wake.phase) {
    case "arming": return { kind: "", text: "Sprachbefehl: Mikrofon wird vorbereitet …" };
    case "listening": return { kind: "ok", text: "Sprachbefehl: " + wakeLabel() + " aktiv · " + dev + wakeHeardSuffix() };
    case "dictating": return { kind: "ok", text: "Sprachbefehl: " + wakeLabel() + " gehört · Diktat läuft (Stopp nach 3 s Stille)." };
    case "command": return { kind: "ok", text: "Sprachbefehl: Befehl wird ausgeführt …" };
    case "paused": return { kind: "", text: "Sprachbefehl: pausiert" + (wake.suspended === "mcu" ? " (MCU aktiv)" : wake.suspended === "live" ? " (Live-Modus aktiv)" : "") + "." };
    case "error": return { kind: "err", text: "Sprachbefehl: " + (wake.lastError || "Fehler.") };
    default: return { kind: "", text: "Sprachbefehl: aus." };
  }
}

function wakeRender() {
  const btn = $("btn-wake");
  if (btn) {
    btn.classList.toggle("on", wake.enabled && (wake.phase === "listening" || wake.phase === "arming"));
    btn.classList.toggle("dictating", wake.phase === "dictating");
    btn.classList.toggle("loading", wake.phase === "arming");
    btn.classList.toggle("paused", wake.phase === "paused");
    btn.classList.toggle("error", wake.phase === "error");
    btn.setAttribute("aria-pressed", wake.enabled ? "true" : "false");
    btn.title = wake.phase === "dictating" ? wakeLabel() + " · Diktat stoppen"
      : wake.phase === "listening" ? wakeLabel() + " · aktiv (klicken zum Deaktivieren)"
      : wake.phase === "arming" ? wakeLabel() + " · wird aktiviert …"
      : wake.phase === "error" ? wakeLabel() + " · erneut versuchen"
      : wake.phase === "paused" ? wakeLabel() + " · pausiert" +
        (wake.suspended === "live" ? " (Live-Modus aktiv)" : wake.suspended === "mcu" ? " (MCU aktiv)" : "")
      : wakeLabel() + " · Sprachbefehl aktivieren";
  }
  const box = $("set-wake-enabled");
  if (box) box.checked = wake.enabled;
  const el = $("wake-status");
  if (el) {
    const st = wakeStatusText();
    el.className = "t4f-meta" + (st.kind ? " " + st.kind : "");
    el.textContent = st.text;
  }
}

function wakeSupportOk() {
  const ok = !!mcuSR() && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const btn = $("btn-wake");
  if (btn) btn.classList.toggle("unsupported", !ok);
  return ok;
}

function wakeMatch(text) {
  if (window.WakeWord && typeof window.WakeWord.match === "function") {
    return window.WakeWord.match(text);
  }
  return null;
}

/* Wake-Wort-Auswahl in der Eingabeleiste: Vorgaben, aktuelles Wort und
   ein Custom-Feld für eigene Phrasen. */
function wakePresets() {
  const W = window.WakeWord;
  const list = W && Array.isArray(W.presets) ? W.presets : [];
  const items = list.length ? list : [{word: "Schatzie", label: "Schatzie"}];
  return items.map(p => ({word: p.word, label: p.label || p.word}));
}

function wakeSyncMenu() {
  const current = wakeWord();
  const list = $("wake-word-options");
  const trigger = $("wake-word-trigger");
  const cur = $("wake-word-current");
  if (cur) cur.textContent = current;
  if (trigger) {
    trigger.title = "Wake-Wort: „" + current + "“ · klicken zum Ändern";
    trigger.setAttribute("aria-label", "Wake-Wort wählen: " + current);
    trigger.classList.toggle("custom", !wakePresets().some(p =>
      p.word.toLowerCase() === current.toLowerCase()));
  }
  const label = $("set-wake-word-label");
  if (label) label.textContent = "„" + current + "“";
  if (!list) return;
  const presets = wakePresets();
  const hasCurrent = presets.some(p => p.word.toLowerCase() === current.toLowerCase());
  const items = hasCurrent ? presets : [{word: current, label: current}, ...presets];
  list.innerHTML = items.map(p => {
    const active = p.word.toLowerCase() === current.toLowerCase();
    return '<button type="button" class="wake-menu-item' + (active ? " active" : "") +
      '" role="menuitemradio" aria-checked="' + (active ? "true" : "false") +
      '" data-wake-word="' + esc(p.word) + '">' +
      '<svg class="ic sm" aria-hidden="true"><use href="#i-ear"/></svg>' +
      '<span>' + esc(p.label || p.word) + '</span>' +
      (active ? '<svg class="ic sm wake-menu-check" aria-hidden="true"><use href="#i-check"/></svg>' : "") +
      '</button>';
  }).join("");
}

function wakeApplyWord(word, opts = {}) {
  const W = window.WakeWord;
  const raw = String(word == null ? "" : word);
  const clean = W && typeof W.sanitize === "function" ? W.sanitize(raw) : raw.trim();
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return false;
  const next = W && typeof W.setWord === "function" ? W.setWord(clean) : clean;
  if (opts.persist !== false) mcuSavePrefs();
  wakeSyncMenu();
  wakeRender();
  if (!opts.quiet) showToast("Wake-Wort: „" + next + "“");
  return true;
}

function wakeCustomShow(show) {
  const form = $("wake-custom-form");
  if (!form) return;
  form.hidden = !show;
  const hint = $("wake-custom-hint");
  if (hint) {
    hint.textContent = "Kurz und deutlich sprechen – der Befehl wird direkt nach dem Wake-Wort erkannt.";
    hint.classList.remove("err");
  }
  if (show) {
    const input = $("wake-custom-input");
    if (input) {
      input.value = wakeWord();
      input.focus();
      input.select();
    }
    setTimeout(() => form.scrollIntoView({block: "nearest", behavior: "smooth"}), 30);
  }
}

function wakeMenuOpen(open) {
  const menu = $("wake-word-menu");
  const trigger = $("wake-word-trigger");
  if (!menu || !trigger) return;
  if (open) {
    if (typeof setQuickMenu === "function") setQuickMenu(false);
    if (typeof setMemberMenu === "function") setMemberMenu(false);
    wakeSyncMenu();
  }
  menu.hidden = !open;
  trigger.setAttribute("aria-expanded", open ? "true" : "false");
  if (!open) {
    wakeCustomShow(false);
    return;
  }
  const active = menu.querySelector(".wake-menu-item.active") ||
    menu.querySelector(".wake-menu-item");
  if (active) setTimeout(() => active.focus(), 20);
}

function wakeMenuToggle() {
  const menu = $("wake-word-menu");
  if (!menu) return;
  wakeMenuOpen(menu.hidden);
}

/* ============================== Custom Sprachbefehle ============================== */
const CMD_KEY = "nackedee.commands.custom.v1";
let cmdAnchor = null;

function cmdLoad() {
  try {
    const list = JSON.parse(localStorage.getItem(CMD_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function cmdSave(list) {
  try { localStorage.setItem(CMD_KEY, JSON.stringify(list)); } catch {}
  if (window.WakeCommands && typeof window.WakeCommands.setCustom === "function") {
    window.WakeCommands.setCustom(list);
  }
}

function cmdSyncEngine() {
  if (window.WakeCommands && typeof window.WakeCommands.setCustom === "function") {
    window.WakeCommands.setCustom(cmdLoad());
  }
}

function cmdActionText() {
  const action = $("cmd-action") ? $("cmd-action").value : "say";
  const say = action === "say";
  const label = $("cmd-text-label");
  const text = $("cmd-text");
  if (label) label.hidden = !say;
  if (text) text.hidden = !say;
}

function cmdRender() {
  const WC = window.WakeCommands;
  const list = $("cmd-list");
  const count = $("cmd-count");
  const items = WC && typeof WC.list === "function" ? WC.list() : [];
  const own = items.filter(item => !item.builtin).length;
  if (count) count.textContent = String(own);
  if (!list) return;
  if (!items.length) {
    list.innerHTML = '<p class="cmd-empty">Noch keine Sprachbefehle.</p>';
    return;
  }
  list.innerHTML = items.map(item => {
    const action = WC && WC.actionLabel ? WC.actionLabel(item.action) : item.action;
    const extra = !item.builtin && item.action === "say" && item.text && item.text !== item.phrase
      ? " · " + item.text : "";
    return '<div class="cmd-row" role="listitem">' +
      '<div class="cmd-meta"><b>' + esc(item.phrase) + '</b>' +
      '<small>' + esc(action + extra) + '</small></div>' +
      (item.builtin
        ? '<span class="cmd-tag">fest</span>'
        : '<button type="button" class="mini cmd-del" data-cmd-id="' + esc(item.id) +
          '" title="Entfernen" aria-label="Sprachbefehl entfernen">×</button>') +
      '</div>';
  }).join("");
}

function cmdPanelPlace(anchor) {
  const panel = $("cmd-panel");
  if (!panel || !anchor) return;
  const raw = anchor.getBoundingClientRect();
  const offscreen = raw.bottom < 8 || raw.top > window.innerHeight - 8 ||
    raw.right < 8 || raw.left > window.innerWidth - 8;
  const placeAnchor = offscreen ? ($("quick-trigger") || anchor) : anchor;
  const r = placeAnchor.getBoundingClientRect();
  const gap = 12;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(360, vw - 20);
  panel.style.width = width + "px";
  const spaceAbove = Math.max(0, r.top - gap - 8);
  const spaceBelow = Math.max(0, vh - r.bottom - gap - 8);
  const fromComposer = !placeAnchor.closest("#sidebar");
  const openUp = fromComposer ? spaceAbove >= 220 || spaceAbove >= spaceBelow
    : spaceBelow < 240 && spaceAbove > spaceBelow;
  const avail = Math.max(240, Math.min(520, openUp ? spaceAbove : spaceBelow, vh - 16));
  panel.style.maxHeight = Math.min(avail, vh - 16) + "px";
  let left = r.left;
  if (!fromComposer) left = Math.min(r.right + 8, vw - width - 10);
  if (left + width > vw - 10) left = vw - width - 10;
  if (left < 10) left = 10;
  panel.style.left = left + "px";
  panel.dataset.dir = openUp ? "up" : "down";
  const arrow = Math.max(18, Math.min(width - 22, r.left + r.width / 2 - left));
  panel.style.setProperty("--cmd-arrow", arrow + "px");
  if (openUp) {
    panel.style.top = "auto";
    const bottom = Math.max(8, vh - r.top + gap);
    panel.style.bottom = bottom + "px";
  } else {
    panel.style.bottom = "auto";
    const top = Math.max(8, Math.min(r.bottom + gap, vh - Math.min(avail, 280) - 8));
    panel.style.top = top + "px";
  }
}

function cmdPanelOpen(anchor) {
  const panel = $("cmd-panel");
  if (!panel) return;
  if (typeof setQuickMenu === "function") setQuickMenu(false);
  if (typeof setMemberMenu === "function") setMemberMenu(false);
  if (typeof wakeMenuOpen === "function") wakeMenuOpen(false);
  cmdAnchor = anchor || $("quick-trigger") || $("btn-commands");
  cmdSyncEngine();
  cmdActionText();
  panel.hidden = false;
  cmdRender();
  const target = anchor || $("quick-trigger") || $("btn-commands");
  cmdPanelPlace(target);
  $("btn-commands")?.setAttribute("aria-expanded", "true");
  $("quick-commands")?.setAttribute("aria-expanded", "true");
  const input = $("cmd-phrase");
  if (input) setTimeout(() => input.focus(), 40);
}

function cmdPanelClose() {
  const panel = $("cmd-panel");
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $("btn-commands")?.setAttribute("aria-expanded", "false");
  $("quick-commands")?.setAttribute("aria-expanded", "false");
}

function cmdPanelToggle(anchor) {
  const panel = $("cmd-panel");
  if (!panel) return;
  if (panel.hidden) cmdPanelOpen(anchor);
  else cmdPanelClose();
}

function cmdAdd(phrase, action, text) {
  const WC = window.WakeCommands;
  const clean = WC && WC.sanitizePhrase ? WC.sanitizePhrase(phrase) : String(phrase || "").trim();
  const hint = $("cmd-hint");
  if (!clean) {
    if (hint) {
      hint.textContent = "Bitte einen hörbaren Satz mit Buchstaben eingeben.";
      hint.classList.add("err");
    }
    return false;
  }
  const act = action || "say";
  const say = String(text || "").replace(/\s+/g, " ").trim().slice(0, 400);
  const list = cmdLoad();
  const key = WC && WC.normalize ? WC.normalize(clean) : clean.toLowerCase();
  if (list.some(item => (WC && WC.normalize ? WC.normalize(item.phrase) : item.phrase) === key)) {
    if (hint) {
      hint.textContent = "Diesen Sprachbefehl gibt es schon.";
      hint.classList.add("err");
    }
    return false;
  }
  list.push({
    id: "c-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    phrase: clean,
    action: act,
    text: act === "say" ? (say || clean) : "",
  });
  cmdSave(list);
  cmdRender();
  if (hint) {
    hint.textContent = "Aktiv. Sage nach dem Wake-Wort: „" + clean + "“.";
    hint.classList.remove("err");
  }
  showToast("Sprachbefehl aktiv: „" + clean + "“");
  return true;
}

function cmdRemove(id) {
  cmdSave(cmdLoad().filter(item => item.id !== id));
  cmdRender();
  showToast("Sprachbefehl entfernt.");
}

/* Feste Kurzbefehle: „Schatzie, Text abschicken“, „… verbinde die Kamera“,
   „… Kamera auf Auto einstellen“, „… Live-Modus“.  Sie werden erkannt,
   bevor das Diktat in das Eingabefeld schreibt. */
function wakeTryCommand(text) {
  const WC = window.WakeCommands;
  if (!WC || typeof WC.detect !== "function") return false;
  const cmd = WC.detect(text);
  if (!cmd) return false;
  wakeExecuteCommand(cmd);
  return true;
}

function wakeAbortDictation() {
  const base = wake.dict ? (wake.dict.baseText || "") : "";
  clearInterval(wake.silenceTimer);
  wake.silenceTimer = null;
  clearTimeout(wake.dictStartTimer);
  wake.dictStartTimer = null;
  wakeStopDictRec();
  wakeStopTimer();
  wake.dict = null;
  mcuHidePanel();
  mcuSetInput(base);
}

function wakeRearm() {
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  if (wake.enabled && !wake.suspended && !mcu.active && !mcu.starting && !live.on) {
    wake.phase = "arming";
    wakeRender();
    wake.rearmTimer = setTimeout(() => wakeArm(), 420);
  } else {
    wake.phase = wake.enabled ? "paused" : "off";
    wakeRender();
  }
}

async function wakeExecuteCommand(cmd) {
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  if (wake.dict || wake.phase === "dictating") wakeAbortDictation();
  wakeStopRec();
  wake.phase = "command";
  wake.lastError = "";
  wakeRender();
  const WC = window.WakeCommands;
  showToast("Sprachbefehl · " + (WC && WC.label ? WC.label(cmd) : "Befehl"));
  try {
    await appCommandRun(cmd);
  } catch (e) {
    showToast("Sprachbefehl fehlgeschlagen: " + (e && e.message ? e.message : e));
  }
  if (wake.phase === "command") wakeRearm();
}

function wakeNoteHeard(text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return;
  // Echte Erkennung ersetzt eine eventuelle Netzwerk-Warnung.
  wake.note = "";
  clearTimeout(wake.noteTimer);
  wake.noteTimer = null;
  wake.lastHeard = raw;
  wake.lastHeardAt = Date.now();
  clearTimeout(wake.heardTimer);
  wake.heardTimer = setTimeout(() => {
    wake.lastHeard = "";
    wake.lastHeardAt = 0;
    if (wake.phase === "listening" || wake.phase === "arming") wakeRender();
  }, 5200);
  if (wake.phase === "listening" || wake.phase === "arming") wakeRender();
}

function wakeStopRec() {
  const rec = wake.sr;
  wake.sr = null;
  clearTimeout(wake.restartTimer);
  wake.restartTimer = null;
  clearTimeout(wake.armTimer);
  wake.armTimer = null;
  if (rec) {
    try { rec.onstart = null; rec.onend = null; rec.onresult = null; rec.onerror = null; rec.abort(); } catch {}
  }
}

function wakeStopDictRec() {
  const rec = wake.dictRec;
  wake.dictRec = null;
  clearTimeout(wake.restartTimer);
  wake.restartTimer = null;
  clearTimeout(wake.dictStartTimer);
  wake.dictStartTimer = null;
  if (rec) {
    try { rec.onstart = null; rec.onend = null; rec.onresult = null; rec.onerror = null; rec.abort(); } catch {}
  }
}

function wakeAudioTeardown() {
  if (wake.audioSource) { try { wake.audioSource.disconnect(); } catch {} }
  wake.audioSource = null;
  wake.analyser = null;
  wake.vadData = null;
  const ctx = wake.audioCtx;
  wake.audioCtx = null;
  if (ctx) { try { ctx.close().catch(() => {}); } catch {} }
}

function wakeAudioSetup(stream) {
  if (!stream) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    if (!wake.audioCtx) wake.audioCtx = new AC();
    if (wake.audioSource) { try { wake.audioSource.disconnect(); } catch {} }
    wake.audioSource = wake.audioCtx.createMediaStreamSource(stream);
    wake.analyser = wake.audioCtx.createAnalyser();
    wake.analyser.fftSize = 512;
    wake.analyser.smoothingTimeConstant = 0.35;
    wake.vadData = new Uint8Array(wake.analyser.fftSize);
    wake.audioSource.connect(wake.analyser);
    if (wake.audioCtx.state === "suspended") wake.audioCtx.resume().catch(() => {});
  } catch {
    wake.analyser = null;
    wake.vadData = null;
  }
}

function wakeRms() {
  if (!wake.analyser || !wake.vadData) return 0;
  try {
    wake.analyser.getByteTimeDomainData(wake.vadData);
    let sum = 0;
    for (let i = 0; i < wake.vadData.length; i++) {
      const v = (wake.vadData[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / wake.vadData.length);
  } catch {
    return 0;
  }
}

function wakeTick() {
  const el = $("mcu-timer");
  if (el && wake.dict && wake.dict.startedAt) {
    el.textContent = mcuFmt(Date.now() - wake.dict.startedAt);
  }
}

function wakeStartTimer() {
  if (!wake.dict) return;
  if (!wake.dict.startedAt) wake.dict.startedAt = Date.now();
  wakeTick();
  if (!wake.timer) wake.timer = setInterval(wakeTick, 1000);
}

function wakeStopTimer() {
  clearInterval(wake.timer);
  wake.timer = null;
}

function wakeScanSilence() {
  if (wake.phase !== "dictating" || !wake.dict) return;
  const now = Date.now();
  const d = wake.dict;
  if (wakeRms() >= WAKE_RMS) {
    d.heardSpeech = true;
    wake.lastVoiceAt = now;
  }
  // Erst nach dem ersten Wort gilt die 3-Sekunden-Stille.  Davor bekommt
  // der Nutzer Zeit, nach „Schatzie“ Luft zu holen und den Befehl zu sprechen.
  if (!d.heardSpeech) {
    if (now - d.startedAt >= WAKE_START_TIMEOUT_MS) wakeStopDictation("silence");
    return;
  }
  if (now - wake.lastVoiceAt >= WAKE_SILENCE_MS) wakeStopDictation("silence");
}

function wakeStopStream() {
  const s = wake.stream;
  wake.stream = null;
  wake.track = null;
  if (s) s.getTracks().forEach(t => { try { t.stop(); } catch {} });
  wakeAudioTeardown();
}

function wakePanel(interim) {
  if (!wake.dict) return;
  mcuSetPanel("listening", wakeLabel() + " · diktiert …", interim || wakeCompose());
  const panel = $("mcu-panel");
  if (panel) panel.classList.add("wake", "dictating");
  const dev = $("mcu-device");
  if (dev) dev.textContent = (wake.track && wake.track.label) || mcu.deviceLabel || "Mikrofon";
}

function wakeFinishDictation() {
  clearInterval(wake.silenceTimer);
  wake.silenceTimer = null;
  clearTimeout(wake.dictStartTimer);
  wake.dictStartTimer = null;
  wakeStopDictRec();
  if (wake.dict) {
    if (!wake.dict.finalText && wake.dict.interim) wake.dict.finalText = wake.dict.interim;
    wake.dict.interim = "";
    mcuSetInput(wakeCompose());
  }
  wakeStopTimer();
  wake.dict = null;
  mcuHidePanel();
}

function wakeStopDictation(reason, message) {
  if (wake.phase !== "dictating") return;
  // Ein kurzer Befehl („Text abschicken“, „Kamera verbinden“ …) wird auch
  // dann ausgeführt, wenn das Diktat über die Stille-Erkennung endet.
  if (!message && wake.dict &&
      wakeTryCommand(mcuJoin(wake.dict.finalText, wake.dict.interim))) return;
  wakeFinishDictation();
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  if (message) {
    wake.phase = "error";
    wake.lastError = message;
    wakeRender();
    return;
  }
  if (wake.enabled && !wake.suspended) {
    wake.phase = "arming";
    wakeRender();
    wake.rearmTimer = setTimeout(() => wakeArm(), 420);
  } else {
    wake.phase = wake.enabled ? "paused" : "off";
    wakeRender();
  }
}

function wakeStartDictation(initialText) {
  if (!wake.enabled) return;
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  wake.phase = "dictating";
  wake.dict = {
    baseText: $("input") ? $("input").value : "",
    finalText: String(initialText || "").replace(/^[\s,.;:!?–—-]+/, ""),
    interim: "", startedAt: Date.now(),
    // Wurde der Text schon vom Wake-Wort-Dienst erkannt, gilt Sprache als
    // gehört – dann beendet die 3-Sekunden-Stille das Diktat (nicht erst 8 s).
    heardSpeech: !!String(initialText || "").trim(),
  };
  wake.lastVoiceAt = Date.now();
  if (!wake.analyser) wakeAudioSetup(wake.stream);
  if (wake.audioCtx && wake.audioCtx.state === "suspended") wake.audioCtx.resume().catch(() => {});
  mcuSetInput(wakeCompose());
  wakeStartTimer();
  wakePanel("");
  wakeRender();
  if ($("input")) $("input").focus();
  showToast(wakeLabel() + " gehört – ich diktiere …");
  wakeAttachDictRec();
  clearInterval(wake.silenceTimer);
  wake.silenceTimer = setInterval(wakeScanSilence, WAKE_SCAN_MS);
}

function wakeTrigger(initialText) {
  if (wake.phase !== "listening" && wake.phase !== "arming") return;
  wakeStopRec();
  if (wakeTryCommand(initialText)) return;
  wakeStartDictation(initialText);
}

function wakeAttachDictRec() {
  const SR = mcuSR();
  if (!SR) { wakeStopDictation("error", mcuErrorText("NotSupportedError")); return; }
  if (!wake.track || wake.track.readyState === "ended") {
    wakeStopDictation("error", "Mikrofonverbindung getrennt. Bitte Ohr erneut antippen.");
    return;
  }
  let rec;
  try { rec = new SR(); }
  catch (e) {
    wakeStopDictation("error", mcuErrorText(e && e.name, "Diktat konnte nicht gestartet werden"));
    return;
  }
  rec.lang = mcu.lang || "de-DE";
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    if (wake.dictRec !== rec || wake.phase !== "dictating") {
      try { rec.abort(); } catch {}
      return;
    }
    wake.recAliveAt = Date.now();
    wake.lastVoiceAt = Date.now();
  };

  rec.onspeechstart = () => {
    if (wake.dictRec === rec && wake.phase === "dictating") {
      wake.lastVoiceAt = Date.now();
      if (wake.dict) wake.dict.heardSpeech = true;
    }
  };

  rec.onspeechend = () => {
    if (wake.dictRec === rec && wake.phase === "dictating") wake.lastVoiceAt = Date.now();
  };

  rec.onresult = ev => {
    if (wake.dictRec !== rec || wake.phase !== "dictating" || !wake.dict) return;
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const txt = ((res[0] && res[0].transcript) || "").trim();
      if (!txt) continue;
      if (res.isFinal) wake.dict.finalText = mcuJoin(wake.dict.finalText, txt);
      else interim = mcuJoin(interim, txt);
    }
    wake.dict.interim = interim;
    wake.dict.heardSpeech = true;
    wake.lastVoiceAt = Date.now();
    // Finale Teilergebnisse sofort prüfen: „Text abschicken“ soll nicht erst
    // nach der 3-Sekunden-Stille reagieren.
    if (wake.dict.finalText && wakeTryCommand(wake.dict.finalText)) return;
    mcuSetInput(wakeCompose());
    wakePanel(interim || wakeCompose());
  };

  rec.onerror = ev => {
    if (wake.dictRec !== rec) return;
    const code = (ev && ev.error) || "";
    if (code === "aborted") return;
    if (code === "no-speech") return;
    if (code === "not-allowed" || code === "service-not-allowed" ||
        code === "audio-capture" || code === "network" || code === "language-not-supported") {
      wakeStopDictation("error", mcuErrorText(code));
    }
  };

  rec.onend = () => {
    if (wake.dictRec === rec) wake.dictRec = null;
    else if (wake.dictRec) return;   // bereits eine neuere Diktat-Erkennung aktiv
    if (wake.phase !== "dictating" || !wake.enabled || wake.fatal) return;
    const delay = speechRestartDelay(wake, 220);
    if (delay < 0) {
      wakeStopDictation("error", SPEECH_RESTART_GAVE_UP);
      return;
    }
    clearTimeout(wake.restartTimer);
    wake.restartTimer = setTimeout(() => {
      if (wake.phase === "dictating") wakeAttachDictRec();
    }, delay);
  };

  wake.dictRec = rec;
  try {
    srStartTrack(rec, wake.track);
  } catch (e) {
    const code = e && e.name;
    if (code === "InvalidStateError") {
      // Die vorherige Erkennung wird noch abgebaut – kurz warten und neu.
      clearTimeout(wake.dictStartTimer);
      wake.dictStartTimer = setTimeout(() => {
        if (wake.phase === "dictating" && wake.enabled) wakeAttachDictRec();
      }, 240);
      return;
    }
    wakeStopDictation("error", mcuErrorText(code, "Diktat konnte nicht gestartet werden"));
  }
}

function wakeStartRec() {
  const SR = mcuSR();
  if (!SR) { wakeFail("NotSupportedError"); return; }
  if (!wake.track || wake.track.readyState === "ended") {
    wakeFail("NotFoundError", "Mikrofonverbindung getrennt.");
    return;
  }
  clearTimeout(wake.restartTimer);
  wake.restartTimer = null;
  clearTimeout(wake.armTimer);
  wake.armTimer = null;
  let rec;
  try { rec = new SR(); }
  catch (e) { wakeFail(e && e.name, "Sprachbefehl konnte nicht gestartet werden"); return; }
  rec.lang = mcu.lang || "de-DE";
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 3;

  const armTimer = setTimeout(() => {
    if (wake.sr !== rec) return;
    if (wake.phase !== "arming" && wake.phase !== "listening") return;
    wake.sr = null;
    try { rec.abort(); } catch {}
    wakeFail("network", "Der Browser-Sprachdienst antwortet nicht. Bitte Internet und Mikrofon prüfen.");
  }, 12000);

  rec.onstart = () => {
    // Auch ein Neustart nach einem automatischen onend ist gültig.  Der
    // frühere Check nur auf „arming“ hat die Erkennung nach dem ersten
    // Session-Ende sofort wieder abgebrochen – das war der Hauptfehler.
    if (wake.sr !== rec || !wake.enabled ||
        (wake.phase !== "arming" && wake.phase !== "listening")) {
      try { rec.abort(); } catch {}
      return;
    }
    clearTimeout(armTimer);
    if (wake.armTimer === armTimer) wake.armTimer = null;
    wake.recAliveAt = Date.now();
    wake.phase = "listening";
    wakeRender();
  };

  rec.onresult = ev => {
    if (wake.sr !== rec) return;
    if (wake.phase !== "listening" && wake.phase !== "arming") return;
    // Alle Alternativen prüfen: Die Wake-Phrase steht oft nur in der
    // zweiten/dritten Erkennungsvariante, obwohl Variante 1 ähnlich klingt.
    const maxAlt = Math.max(1, ...Array.from(ev.results, res => res.length || 1));
    let firstText = "";
    for (let alt = 0; alt < maxAlt; alt++) {
      let text = "";
      for (let i = 0; i < ev.results.length; i++) {
        const item = ev.results[i][alt];
        const txt = ((item && item.transcript) || "").trim();
        if (txt) text = mcuJoin(text, txt);
      }
      if (!text) continue;
      if (!firstText) firstText = text;
      const rest = wakeMatch(text);
      if (rest !== null) {
        wake.netFails = 0;
        wakeNoteHeard(text);
        wakeTrigger(rest);
        return;
      }
    }
    wake.netFails = 0;
    if (firstText) wakeNoteHeard(firstText);
  };

  rec.onerror = ev => {
    if (wake.sr !== rec) return;
    const code = (ev && ev.error) || "";
    if (code === "aborted") return;
    if (code === "no-speech") return;
    if (code === "network") {
      // Kurze Netzwerk-Aussetzer nicht sofort tödlich machen: onend startet
      // neu, erst nach drei Fehlversuchen gibt es eine sichtbare Fehlermeldung.
      wake.netFails = (wake.netFails || 0) + 1;
      if (wake.netFails <= 2) {
        wakeSetNote("Sprachdienst nicht erreichbar – neuer Versuch …");
        return;
      }
      wakeFail("network");
      return;
    }
    if (code === "not-allowed" || code === "service-not-allowed" ||
        code === "language-not-supported" || code === "audio-capture") {
      wakeFail(code);
    }
  };

  rec.onend = () => {
    if (wake.sr === rec) wake.sr = null;
    else if (wake.sr) return;      // bereits eine neuere Erkennung aktiv
    clearTimeout(armTimer);
    if (wake.armTimer === armTimer) wake.armTimer = null;
    if (!wake.enabled || wake.fatal) return;
    if (wake.phase !== "listening" && wake.phase !== "arming") return;
    const rapid = speechRestartDelay(wake, 260);
    if (rapid < 0) {
      wakeFail("network", SPEECH_RESTART_GAVE_UP);
      return;
    }
    clearTimeout(wake.restartTimer);
    const delay = Math.max(rapid, wake.netFails ? Math.min(900 * wake.netFails, 4500) : 0);
    wake.restartTimer = setTimeout(() => {
      if (wake.enabled && !wake.fatal &&
          (wake.phase === "listening" || wake.phase === "arming")) {
        wakeStartRec();
      }
    }, delay);
  };

  wake.sr = rec;
  wake.armTimer = armTimer;
  try {
    srStartTrack(rec, wake.track);
  } catch (e) {
    const code = e && e.name;
    if (code === "InvalidStateError") {
      clearTimeout(armTimer);
      if (wake.armTimer === armTimer) wake.armTimer = null;
      wake.restartTimer = setTimeout(() => {
        if (wake.enabled && (wake.phase === "arming" || wake.phase === "listening")) wakeStartRec();
      }, 300);
      return;
    }
    wakeFail(code, "Sprachbefehl konnte nicht gestartet werden");
  }
}

async function wakeArm() {
  if (!wake.enabled || wake.shutdown) return;
  if (mcu.active || mcu.starting) { wakePause("mcu"); return; }
  if (live.on) { wakePause("live"); return; }
  if (wake.phase === "dictating") return;
  if (!wakeSupportOk()) {
    wakeFail("NotSupportedError", "Browser unterstützt Sprachbefehl/Mikrofon nicht.");
    return;
  }
  const gen = ++wake.gen;
  wake.phase = "arming";
  wake.fatal = false;
  wake.rapidRestarts = 0;
  wake.recAliveAt = 0;
  wake.lastError = "";
  wakeRender();
  wakeStopRec();
  try {
    if (!wake.stream || !wake.track || wake.track.readyState === "ended") {
      wakeStopStream();
      const stream = await mcuOpenMic();
      if (gen !== wake.gen || !wake.enabled || wake.phase !== "arming" || mcu.active || mcu.starting) {
        stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
        return;
      }
      wake.stream = stream;
      wake.track = stream.getAudioTracks()[0] || null;
      if (!wake.track) {
        const e = new Error("Kein Audiotrack"); e.name = "NotFoundError"; throw e;
      }
      const track = wake.track;
      if (track.label) mcu.deviceLabel = track.label;
      track.addEventListener("ended", () => {
        if (wake.track !== track) return;
        if (wake.phase === "dictating") wakeStopDictation("error", "Mikrofonverbindung getrennt.");
        else if (wake.enabled) wakeFail("NotFoundError", "Mikrofonverbindung getrennt.");
      });
      wakeAudioSetup(stream);
      await mcuListDevices();
      if (gen !== wake.gen) {
        if (wake.stream === stream) wakeStopStream();
        return;
      }
    }
    if (!wake.enabled || wake.phase !== "arming" || mcu.active || mcu.starting) return;
    wakeStartRec();
  } catch (e) {
    wakeFail(e && e.name, "Mikrofon für Sprachbefehl konnte nicht geöffnet werden");
  }
}

function wakeFail(code, context) {
  wake.gen++;
  wake.fatal = true;
  if (wake.phase === "dictating") wakeFinishDictation();
  clearTimeout(wake.restartTimer);
  wake.restartTimer = null;
  clearTimeout(wake.armTimer);
  wake.armTimer = null;
  clearTimeout(wake.dictStartTimer);
  wake.dictStartTimer = null;
  clearInterval(wake.silenceTimer);
  wake.silenceTimer = null;
  wakeStopRec();
  wakeStopDictRec();
  wakeStopTimer();
  wake.dict = null;
  wakeStopStream();
  wake.phase = "error";
  wake.lastError = mcuErrorText(code, context);
  mcuHidePanel();
  wakeRender();
}

function wakePause(by) {
  if (!wake.enabled) return;
  wake.gen++;
  wake.suspended = by || "mcu";
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  if (wake.phase === "dictating") wakeFinishDictation();
  wakeStopRec();
  wake.phase = "paused";
  wakeStopStream();
  wakeRender();
}

function wakeResume(by) {
  if (!wake.enabled || wake.shutdown) return;
  if (wake.suspended && wake.suspended !== by) return;
  wake.suspended = "";
  if (mcu.active || mcu.starting || live.on || wake.phase === "dictating") return;
  wake.phase = "arming";
  wake.netFails = 0;
  wakeRender();
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = setTimeout(() => wakeArm(), 320);
}

function wakeSetEnabled(on) {
  const want = !!on;
  if (want === wake.enabled) {
    if (want && (wake.phase === "error" || wake.phase === "paused") &&
        !mcu.active && !mcu.starting && !live.on) {
      wake.suspended = "";
      wake.netFails = 0;
      wakeArm();
    }
    return;
  }
  wake.enabled = want;
  mcu.wakeEnabled = want;
  mcuSavePrefs();
  wake.gen++;
  wake.shutdown = false;
  wake.fatal = false;
  wake.lastError = "";
  wake.netFails = 0;
  wake.note = "";
  clearTimeout(wake.noteTimer);
  wake.noteTimer = null;
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  if (!want) {
    if (wake.phase === "dictating") wakeFinishDictation();
    wakeStopRec();
    wakeStopDictRec();
    clearInterval(wake.silenceTimer);
    wake.silenceTimer = null;
    wakeStopTimer();
    wakeStopStream();
    wake.suspended = "";
    wake.phase = "off";
    wakeRender();
    showToast("Sprachbefehl deaktiviert.");
    return;
  }
  if (mcu.active || mcu.starting) { wakePause("mcu"); return; }
  if (live.on) { wakePause("live"); return; }
  wake.suspended = "";
  wake.phase = "arming";
  wake.lastError = "";
  wakeRender();
  showToast("Sprachbefehl aktiviert – sage " + wakeLabel() + ".");
  wakeArm();
}

function wakeRestartStream() {
  if (!wake.enabled || wake.shutdown) return;
  wake.gen++;
  wake.netFails = 0;
  clearTimeout(wake.rearmTimer);
  wake.rearmTimer = null;
  if (wake.phase === "dictating") wakeFinishDictation();
  wakeStopRec();
  wakeStopStream();
  if (mcu.active || mcu.starting) { wake.phase = "paused"; wakeRender(); return; }
  if (live.on) { wake.phase = "paused"; wake.suspended = "live"; wakeRender(); return; }
  wake.phase = "arming";
  wakeRender();
  wakeArm();
}

function wakeShutdown() {
  wake.shutdown = true;
  wake.enabled = false;
  wake.gen++;
  clearTimeout(wake.restartTimer);
  clearTimeout(wake.rearmTimer);
  clearTimeout(wake.armTimer);
  clearTimeout(wake.dictStartTimer);
  clearTimeout(wake.heardTimer);
  clearTimeout(wake.noteTimer);
  wake.restartTimer = null;
  wake.rearmTimer = null;
  wake.armTimer = null;
  wake.dictStartTimer = null;
  wake.heardTimer = null;
  wake.noteTimer = null;
  clearInterval(wake.silenceTimer);
  wake.silenceTimer = null;
  wakeStopRec();
  wakeStopDictRec();
  wakeStopTimer();
  wakeStopStream();
  wake.phase = "off";
}

function wakeInit() {
  cmdSyncEngine();
  cmdRender();
  const W = window.WakeWord;
  if (W && typeof W.setWord === "function") W.setWord(wakeWord());
  wakeSyncMenu();
  wake.enabled = !!mcu.wakeEnabled;
  wake.shutdown = false;
  wake.netFails = 0;
  wake.phase = wake.enabled ? "arming" : "off";
  wakeRender();
  if (!wake.enabled) return;
  setTimeout(() => {
    if (wake.enabled && !wake.shutdown && !mcu.active && !mcu.starting && !live.on) wakeArm();
  }, 1200);
}

/* ============================== Live-Kamera · Iriun ============================== */
const LC_PREFS_KEY = "nackedee.livecam.prefs.v2";
const LC_WIN_KEY = "nackedee.livecam.window.v1";
const livecam = {
  stream: null, running: false, starting: false, gen: 0,
  deviceId: "", devices: [], status: null, deviceSig: "",
  auto: false, autoTimer: null, autoAt: 0, interval: 60, autoDefault: true,
  autoTried: false, lastError: "", pollTimer: null, userClosed: false,
};
const LC_WIN_MIN = 200;
const lcWin = { x: null, y: null, w: null, h: null, drag: null, resize: null };

/* Das Kamera-Fenster ist von der Eingabeleiste gelöst. Position am Kopf
   ziehen, Größe an der Ecke unten rechts; Doppelklick auf den Kopf setzt
   beides zurück. Gespeichert wird im Browser. */
function lcWinLoad() {
  try {
    const p = JSON.parse(localStorage.getItem(LC_WIN_KEY) || "{}");
    if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
      lcWin.x = p.x;
      lcWin.y = p.y;
    }
    if (Number.isFinite(p.w) && Number.isFinite(p.h)) {
      lcWin.w = p.w;
      lcWin.h = p.h;
    }
  } catch {}
}

function lcWinSave() {
  try {
    const out = {};
    if (lcWin.x != null && lcWin.y != null) {
      out.x = Math.round(lcWin.x); out.y = Math.round(lcWin.y);
    }
    if (lcWin.w != null && lcWin.h != null) {
      out.w = Math.round(lcWin.w); out.h = Math.round(lcWin.h);
    }
    if (!Object.keys(out).length) localStorage.removeItem(LC_WIN_KEY);
    else localStorage.setItem(LC_WIN_KEY, JSON.stringify(out));
  } catch {}
}

function lcWinBounds() {
  const panel = $("livecam");
  if (!panel) return null;
  const w = panel.offsetWidth || 300;
  const h = panel.offsetHeight || 300;
  const m = 8;
  return {
    w, h, m,
    maxW: Math.max(LC_WIN_MIN, window.innerWidth - m * 2),
    maxH: Math.max(LC_WIN_MIN, window.innerHeight - m * 2),
    maxX: Math.max(m, window.innerWidth - w - m),
    maxY: Math.max(m, window.innerHeight - h - m),
  };
}

function lcWinApply(x, y) {
  const panel = $("livecam");
  const b = lcWinBounds();
  if (!panel || !b) return;
  const nx = Math.round(Math.max(b.m, Math.min(b.maxX, x)));
  const ny = Math.round(Math.max(b.m, Math.min(b.maxY, y)));
  panel.style.left = nx + "px";
  panel.style.top = ny + "px";
  panel.style.right = "auto";
  lcWin.x = nx;
  lcWin.y = ny;
}

function lcWinSize(w, h, save = true) {
  const panel = $("livecam");
  const b = lcWinBounds();
  if (!panel || !b) return;
  const nw = Math.round(Math.max(LC_WIN_MIN, Math.min(b.maxW, w)));
  const nh = Math.round(Math.max(LC_WIN_MIN, Math.min(b.maxH, h)));
  panel.style.width = nw + "px";
  panel.style.height = nh + "px";
  lcWin.w = nw;
  lcWin.h = nh;
  if (lcWin.x != null && lcWin.y != null) lcWinApply(lcWin.x, lcWin.y);
  if (save) lcWinSave();
}

function lcWinReset() {
  const panel = $("livecam");
  if (panel) {
    panel.style.left = "";
    panel.style.top = "";
    panel.style.right = "";
    panel.style.width = "";
    panel.style.height = "";
  }
  lcWin.x = null;
  lcWin.y = null;
  lcWin.w = null;
  lcWin.h = null;
  lcWinSave();
}

function lcWinPlace() {
  const panel = $("livecam");
  if (!panel || panel.hidden) return;
  if (lcWin.w != null && lcWin.h != null) lcWinSize(lcWin.w, lcWin.h, false);
  if (lcWin.x != null && lcWin.y != null) lcWinApply(lcWin.x, lcWin.y);
  lcWinSave();
}

function lcWinInit() {
  lcWinLoad();
  const panel = $("livecam");
  const handle = panel && panel.querySelector(".lc-top");
  if (!handle) return;
  handle.addEventListener("pointerdown", e => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest("button")) return;
    const rect = panel.getBoundingClientRect();
    lcWin.drag = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    panel.classList.add("dragging");
    lcWinApply(rect.left, rect.top);
    try { handle.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  handle.addEventListener("pointermove", e => {
    if (!lcWin.drag || lcWin.drag.id !== e.pointerId) return;
    lcWinApply(e.clientX - lcWin.drag.dx, e.clientY - lcWin.drag.dy);
    e.preventDefault();
  });
  const endDrag = e => {
    if (!lcWin.drag || lcWin.drag.id !== e.pointerId) return;
    lcWin.drag = null;
    panel.classList.remove("dragging");
    try { handle.releasePointerCapture(e.pointerId); } catch {}
    lcWinSave();
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
  handle.addEventListener("dblclick", e => {
    if (e.target.closest("button")) return;
    lcWinReset();
  });

  const grip = panel.querySelector(".lc-resize");
  if (grip) {
    grip.addEventListener("pointerdown", e => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      lcWinApply(rect.left, rect.top);   // links/oben festnageln, dann wachsen
      lcWin.resize = {
        id: e.pointerId, sx: e.clientX, sy: e.clientY,
        w: rect.width, h: rect.height,
      };
      panel.classList.add("resizing");
      try { grip.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
      e.stopPropagation();
    });
    grip.addEventListener("pointermove", e => {
      const r = lcWin.resize;
      if (!r || r.id !== e.pointerId) return;
      lcWinSize(r.w + (e.clientX - r.sx), r.h + (e.clientY - r.sy), false);
      e.preventDefault();
    });
    const endResize = e => {
      const r = lcWin.resize;
      if (!r || r.id !== e.pointerId) return;
      lcWin.resize = null;
      panel.classList.remove("resizing");
      try { grip.releasePointerCapture(e.pointerId); } catch {}
      lcWinSave();
    };
    grip.addEventListener("pointerup", endResize);
    grip.addEventListener("pointercancel", endResize);
  }

  window.addEventListener("resize", () => {
    if (lcWin.w != null && lcWin.h != null) lcWinSize(lcWin.w, lcWin.h, false);
    if (lcWin.x != null && lcWin.y != null) lcWinApply(lcWin.x, lcWin.y);
    lcWinSave();
  });
}

function lcSupported() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

function lcLoadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LC_PREFS_KEY) || "{}");
    if (typeof p.deviceId === "string") livecam.deviceId = p.deviceId;
    if (typeof p.interval === "number" && p.interval >= 10 && p.interval <= 300) {
      livecam.interval = p.interval;
    }
    if (typeof p.autoDefault === "boolean") livecam.autoDefault = p.autoDefault;
  } catch {}
  const iv = $("set-cam-interval");
  if (iv) iv.value = String(livecam.interval);
  const auto = $("set-cam-auto-default");
  if (auto) auto.checked = livecam.autoDefault;
}

function lcSavePrefs() {
  try {
    localStorage.setItem(LC_PREFS_KEY, JSON.stringify({
      deviceId: livecam.deviceId, interval: livecam.interval,
      autoDefault: livecam.autoDefault,
    }));
  } catch {}
}

/* Server-Werte (config.json) übernehmen – sie gelten beim ersten Start und
   nach dem Speichern der Einstellungen. localStorage bleibt die schnelle
   Vorabwahl, wird aber von der config.json überschrieben. */
function lcApplyConfig(c) {
  if (!c) return;
  const iv = Number(c.cam_auto_interval);
  if (Number.isFinite(iv)) {
    livecam.interval = Math.max(10, Math.min(300, Math.round(iv)));
  }
  if (typeof c.cam_auto_default === "boolean") livecam.autoDefault = c.cam_auto_default;
  const sel = $("set-cam-interval");
  if (sel) sel.value = String(livecam.interval);
  const auto = $("set-cam-auto-default");
  if (auto) auto.checked = livecam.autoDefault;
  lcSavePrefs();
  lcRender();
}

function lcErrorText(code) {
  const c = String(code || "");
  if (c === "NotAllowedError" || c === "PermissionDeniedError" || c === "not-allowed") {
    return "Kamerazugriff verweigert. Bitte im Browser über das Schloss-Symbol erlauben.";
  }
  if (c === "NotFoundError" || c === "DevicesNotFoundError") {
    return "Keine Kamera gefunden. Iriun starten und Handy verbinden.";
  }
  if (c === "NotReadableError" || c === "TrackStartError") {
    return "Die Kamera wird von einer anderen Anwendung belegt (z. B. Iriun oder OBS).";
  }
  if (c === "OverconstrainedError") {
    return "Das gewählte Kameragerät ist nicht verfügbar.";
  }
  if (c === "NotSupportedError") {
    return "Dieser Browser unterstützt die Kamera-API nicht.";
  }
  return "Kamera konnte nicht gestartet werden (" + (c || "unbekannt") + ").";
}

function lcSetError(text) {
  livecam.lastError = text || "";
  const box = $("lc-error");
  if (!box) return;
  box.textContent = text || "";
  box.hidden = !text;
}

function lcFootText() {
  const foot = $("lc-foot");
  if (!foot) return;
  if (livecam.auto && livecam.running) {
    const sec = Math.max(0, Math.ceil((livecam.autoAt - Date.now()) / 1000));
    foot.textContent = "KI-Auto · nächstes Bild in " + sec + " s";
  } else if (livecam.running) {
    const dev = (livecam.devices || []).find(d => d.deviceId === livecam.deviceId);
    foot.textContent = "Live · " + (dev && dev.label ? dev.label : "Kamera");
  } else if (livecam.status && livecam.status.hint) {
    foot.textContent = livecam.status.hint;
  } else {
    foot.textContent = "Iriun · Handy im selben WLAN";
  }
}

function lcDeviceOptions() {
  const sel = $("lc-device");
  if (!sel) return;
  const list = livecam.devices || [];
  const sig = list.map(d => d.deviceId + "|" + d.label).join(";");
  if (sig === livecam.deviceSig) {
    sel.value = list.some(d => d.deviceId === livecam.deviceId) ? livecam.deviceId : "";
    return;
  }
  livecam.deviceSig = sig;
  const current = livecam.deviceId;
  sel.innerHTML = "";
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "Automatisch · Iriun bevorzugt";
  sel.appendChild(auto);
  list.forEach((d, i) => {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = (/iriun/i.test(d.label || "") ? "📷 " : "") + (d.label || ("Kamera " + (i + 1)));
    sel.appendChild(opt);
  });
  sel.value = list.some(d => d.deviceId === current) ? current : "";

  const set = $("set-cam-device");
  if (set) {
    set.innerHTML = "";
    set.appendChild(auto.cloneNode(true));
    list.forEach((d, i) => {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = (/iriun/i.test(d.label || "") ? "📷 " : "") + (d.label || ("Kamera " + (i + 1)));
      set.appendChild(opt);
    });
    set.value = sel.value;
  }
}

async function lcListDevices() {
  if (!lcSupported()) { lcDeviceOptions(); return; }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const cams = all.filter(d => d.kind === "videoinput");
    cams.sort((a, b) => {
      const ai = /iriun/i.test(a.label || "") ? 0 : 1;
      const bi = /iriun/i.test(b.label || "") ? 0 : 1;
      return ai - bi;
    });
    livecam.devices = cams;
    lcDeviceOptions();
  } catch {}
}

function lcRender() {
  const panel = $("livecam");
  if (!panel) return;
  const running = livecam.running;
  const starting = livecam.starting;
  panel.classList.toggle("live", running);

  const topBtn = $("btn-cam");
  if (topBtn) {
    topBtn.classList.toggle("live", running);
    topBtn.classList.toggle("on", !panel.hidden);
    topBtn.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
    topBtn.title = running ? "Live-Kamera · verbunden" : "Live-Kamera (Iriun)";
  }

  const liveEl = $("lc-live");
  if (liveEl) {
    const label = liveEl.querySelector("b");
    if (label) label.textContent = running ? "LIVE" : "KAMERA";
  }

  const stateEl = $("lc-state");
  if (stateEl) {
    stateEl.textContent = starting ? "verbinde …" : running ? "live" : (livecam.status && livecam.status.iriun_running ? "bereit" : "offline");
  }

  const ph = $("lc-placeholder");
  if (ph) ph.classList.toggle("hidden", running);
  const title = $("lc-ph-title"), sub = $("lc-ph-sub");
  if (!running && title && sub) {
    const status = livecam.status || {};
    if (starting) {
      title.textContent = "Kamera verbinden …";
      sub.textContent = "Bitte die Browser-Freigabe für die Kamera bestätigen.";
    } else if (livecam.lastError) {
      title.textContent = "Kamera nicht verfügbar";
      sub.textContent = livecam.lastError;
    } else if (!lcSupported()) {
      title.textContent = "Kamera nicht unterstützt";
      sub.textContent = "Bitte Chrome oder Edge auf diesem Gerät verwenden.";
    } else if (status.iriun_device) {
      title.textContent = "Iriun-Gerät bereit";
      sub.textContent = "Kamera starten und die Handy-App im selben WLAN verbinden.";
    } else if (status.capture_ready) {
      title.textContent = "Kamera-Gerät bereit";
      sub.textContent = "Webcam gefunden. Für das Handy den Iriun-Empfänger starten.";
    } else if (status.iriun_running) {
      title.textContent = "Warte auf Handy";
      sub.textContent = "Iriun-App öffnen und mit diesem PC verbinden.";
    } else {
      title.textContent = "Iriun nicht gestartet";
      sub.textContent = "Empfänger starten und Handy im WLAN verbinden.";
    }
  }

  const start = $("lc-start");
  if (start) {
    start.hidden = running || starting;
    start.textContent = starting ? "Verbinde …" : "Kamera verbinden";
  }
  const iriun = $("lc-iriun");
  if (iriun) {
    iriun.hidden = running || starting || !(livecam.status && livecam.status.iriun_installed) ||
      !!(livecam.status && livecam.status.iriun_running);
  }

  const toggle = $("lc-toggle");
  if (toggle) {
    toggle.classList.toggle("on", running);
    const label = toggle.querySelector("span");
    if (label) label.textContent = running ? "Stopp" : "Start";
  }
  ["lc-snap", "lc-analyze", "lc-auto"].forEach(id => {
    const el = $(id);
    if (el) el.disabled = !running;
  });
  const auto = $("lc-auto");
  if (auto) {
    auto.classList.toggle("on", livecam.auto);
    auto.setAttribute("aria-pressed", livecam.auto ? "true" : "false");
    auto.title = "KI-Auto " + (livecam.auto ? "aus" : "an") + " · alle " + livecam.interval + " s";
  }
  lcFootText();
  lcRenderSettings();
  if (live.on) liveRender();
}

function lcRenderSettings() {
  const box = $("cam-settings-status");
  if (!box) return;
  const s = livecam.status;
  if (!s) {
    box.className = "t4f-box";
    box.textContent = "Iriun-Status wird geprüft …";
    return;
  }
  box.className = "t4f-box" + (s.capture_ready ? " ok" : "");
  const state = s.iriun_running ? "Empfänger läuft" : "Empfänger gestoppt";
  const ready = s.iriun_device ? "Iriun-Gerät bereit"
    : s.capture_ready ? "Kamera-Gerät bereit" : "wartet auf Kamera";
  box.innerHTML = "<b>Iriun:</b> " + esc(state) + " · <b>" + esc(ready) + "</b><br>" + esc(s.hint || "");
  const startBtn = $("cam-start-iriun");
  if (startBtn) startBtn.disabled = !s.iriun_installed || s.iriun_running;
  const stopBtn = $("cam-stop-iriun");
  if (stopBtn) stopBtn.disabled = !s.iriun_running;
}

async function lcRefreshStatus() {
  try {
    const data = await api("/api/camera/status");
    livecam.status = data;
    lcRender();
    return data;
  } catch (e) {
    lcSetError("Iriun-Status nicht erreichbar: " + (e.message || e));
    lcRender();
    return null;
  }
}

async function lcMaybeAutoConnect() {
  if (livecam.autoTried || livecam.running || livecam.starting) return;
  if (!livecam.status || !livecam.status.capture_ready) return;
  if (!$("livecam") || $("livecam").hidden) return;
  livecam.autoTried = true;
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const p = await navigator.permissions.query({ name: "camera" });
      if (p.state === "granted") lcStart();
    }
  } catch {}
}

async function lcStart(deviceId) {
  if (!lcSupported()) {
    lcSetError("Dieser Browser unterstützt die Kamera-API nicht.");
    lcRender();
    return;
  }
  if (livecam.starting || livecam.running) return;
  const gen = ++livecam.gen;
  livecam.starting = true;
  livecam.autoTried = true;
  lcSetError("");
  lcRender();

  const wanted = deviceId !== undefined ? deviceId :
    (($("lc-device") && $("lc-device").value) || livecam.deviceId || "");
  let probe = null;
  let stream = null;
  try {
    if (!wanted) {
      probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      if (gen !== livecam.gen) { probe.getTracks().forEach(t => t.stop()); return; }
      await lcListDevices();
      const iriun = (livecam.devices || []).find(d => /iriun/i.test(d.label || ""));
      if (iriun && iriun.deviceId) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: iriun.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          });
          probe.getTracks().forEach(t => t.stop());
          probe = null;
        } catch {
          stream = probe;
          probe = null;
        }
      } else {
        stream = probe;
        probe = null;
      }
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: wanted }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    }
    if (gen !== livecam.gen) {
      if (stream) stream.getTracks().forEach(t => t.stop());
      return;
    }

    const video = $("lc-video");
    if (!video) throw new Error("Live-Fenster fehlt");
    video.srcObject = stream;
    video.muted = true;
    await video.play().catch(() => {});

    livecam.stream = stream;
    livecam.running = true;
    livecam.starting = false;
    const track = stream.getVideoTracks()[0];
    if (track) {
      const settings = track.getSettings ? track.getSettings() : {};
      if (settings.deviceId) livecam.deviceId = settings.deviceId;
      if (!livecam.deviceId) livecam.deviceId = wanted || "";
      track.addEventListener("ended", () => {
        if (livecam.stream === stream) lcStop({ silent: true });
      });
    }
    lcSavePrefs();
    lcClipStart();
    await lcListDevices();
    lcSetError("");
    lcRender();
    showToast("Live-Kamera verbunden");
    if (livecam.autoDefault && !live.on && !livecam.auto) lcSetAuto(true);
  } catch (e) {
    if (probe) probe.getTracks().forEach(t => t.stop());
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (gen !== livecam.gen) return;
    livecam.starting = false;
    livecam.running = false;
    livecam.stream = null;
    lcSetError(lcErrorText(e && e.name));
    lcRender();
  }
}

function lcStop(opts = {}) {
  lcClipStop();
  livecam.gen++;
  const was = livecam.running || livecam.starting;
  const stream = livecam.stream;
  livecam.stream = null;
  if (stream) stream.getTracks().forEach(t => t.stop());
  const video = $("lc-video");
  if (video) video.srcObject = null;
  livecam.running = false;
  livecam.starting = false;
  if (livecam.auto) lcSetAuto(false);
  lcRender();
  if (was && !opts.silent) showToast("Live-Kamera gestoppt");
}

function lcToggle() {
  if (livecam.running || livecam.starting) lcStop();
  else lcStart();
}

const liveClip = { fps: 2, max: 6, edge: 384, frames: [], timer: null };

function lcClipGrab() {
  if (!livecam.running) return;
  const data = lcCaptureData(liveClip.edge);
  if (!data) return;
  liveClip.frames.push(data);
  if (liveClip.frames.length > liveClip.max) liveClip.frames.shift();
}

function lcClipStart() {
  if (liveClip.timer) return;
  lcClipGrab();
  liveClip.timer = setInterval(lcClipGrab, Math.round(1000 / liveClip.fps));
}

function lcClipStop() {
  clearInterval(liveClip.timer);
  liveClip.timer = null;
  liveClip.frames = [];
}

function lcClipSnapshot() {
  return liveClip.frames.slice();
}

function lcCaptureData(maxEdge) {
  const video = $("lc-video");
  if (!livecam.running || !video || !video.videoWidth || !video.videoHeight) return "";
  let w = video.videoWidth, h = video.videoHeight;
  const max = maxEdge || 960;
  const scale = Math.min(1, max / Math.max(w, h));
  w = Math.max(1, Math.round(w * scale));
  h = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.drawImage(video, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.82);
}

function lcAttach(data) {
  if (!data) return false;
  state.imgs.push(data);
  if (state.imgs.length > 4) state.imgs.splice(0, state.imgs.length - 4);
  renderImgStrip();
  return true;
}

function lcSnapAttach() {
  const data = lcCaptureData();
  if (!data) { showToast("Noch kein Kamerabild verfügbar."); return; }
  lcAttach(data);
  if (!$("input").value.trim()) $("input").value = "Live-Kamera: Kurz und direkt — nur das, was wirklich zu sehen ist.";
  state.camTone = true;
  $("input").focus();
  showToast("Foto angehängt · Enter zum Senden");
}

function lcAnalyze() {
  const data = lcCaptureData();
  if (!data) { showToast("Noch kein Kamerabild verfügbar."); return; }
  if (state.busy) {
    lcAttach(data);
    showToast("Foto angehängt · die KI ist gerade beschäftigt.");
    return;
  }
  if (!lcAttach(data)) return;
  if (!$("input").value.trim()) {
    $("input").value = "Live-Kamera: Kurz und direkt — nur das, was wirklich zu sehen ist.";
    state.camTone = true;
  }
  send();
}

function lcStopAuto() {
  if (livecam.autoTimer) clearTimeout(livecam.autoTimer);
  livecam.autoTimer = null;
  livecam.autoAt = 0;
}

function lcAutoTick() {
  livecam.autoTimer = null;
  if (!livecam.auto) return;
  if (!$("livecam") || $("livecam").hidden) { lcSetAuto(false); return; }
  if (Date.now() < livecam.autoAt) {
    lcFootText();
    livecam.autoTimer = setTimeout(lcAutoTick, 500);
    return;
  }
  const idle = !state.busy && !mcu.active && !mcu.starting && !live.on &&
    !$("input").value.trim() && !state.imgs.length;
  if (livecam.running && !document.hidden && idle && lcClipSnapshot().length >= 2) {
    $("input").value = "Live-Kamera: Kurz und direkt — nur das, was wirklich zu sehen ist.";
    state.camTone = true;
    send();
  }
  livecam.autoAt = Date.now() + livecam.interval * 1000;
  lcFootText();
  livecam.autoTimer = setTimeout(lcAutoTick, 500);
}

function lcSetAuto(on) {
  // Im Live-Modus wird bei jeder Frage ohnehin ein Bild aufgenommen.  Ein
  // zusätzlicher Auto-Timer würde nur doppelt auslösen und nie feuern.
  if (on && live.on) {
    showToast("Im Live-Modus wird bei jeder Frage automatisch ein Bild aufgenommen.");
    return;
  }
  livecam.auto = !!on;
  lcStopAuto();
  if (livecam.auto && livecam.running) {
    livecam.autoAt = Date.now() + livecam.interval * 1000;
    livecam.autoTimer = setTimeout(lcAutoTick, 500);
  }
  lcRender();
}

async function lcStartIriun() {
  lcSetError("");
  showToast("Iriun wird gestartet …");
  try {
    const data = await api("/api/camera/start", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    livecam.status = data;
    if (data.error) lcSetError(data.error);
    else showToast(data.started ? "Iriun gestartet · Handy-App öffnen" : "Iriun läuft bereits");
    lcRender();
    setTimeout(() => lcRefreshStatus(), 1200);
  } catch (e) {
    lcSetError("Iriun konnte nicht gestartet werden: " + (e.message || e));
    lcRender();
  }
}

async function lcStopIriun() {
  if (!confirm("Iriun-Empfänger beenden?\n\nDie Live-Kamera wird getrennt.")) return;
  lcStop({ silent: true });
  try {
    const data = await api("/api/camera/stop", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    livecam.status = data;
    showToast(data.stopped ? "Iriun gestoppt" : "Iriun läuft noch");
    lcRender();
  } catch (e) {
    lcSetError("Iriun konnte nicht gestoppt werden: " + (e.message || e));
    lcRender();
  }
}

async function lcShow(show) {
  const panel = $("livecam");
  const top = $("btn-cam");
  if (!panel) return;
  if (!show) {
    livecam.userClosed = true;
    if (livecam.auto) lcSetAuto(false);
    lcStop({ silent: true });
    panel.hidden = true;
    if (top) {
      top.classList.remove("on");
      top.setAttribute("aria-expanded", "false");
    }
    return;
  }
  livecam.userClosed = false;
  panel.hidden = false;
  lcWinPlace();
  if (top) {
    top.classList.add("on");
    top.setAttribute("aria-expanded", "true");
  }
  await lcRefreshStatus();
  await lcListDevices();
  lcRender();
  lcMaybeAutoConnect();
}

function lcInit() {
  lcLoadPrefs();
  lcWinInit();
  if (!lcSupported()) {
    lcSetError("Dieser Browser unterstützt die Kamera-API nicht.");
  }
  lcRender();
  lcRefreshStatus().then(data => {
    // Auf Smartphones/Tablets nicht ungefragt ein Kamerafenster über den
    // Chat legen – nur auf Wunsch per Kamera-Button öffnen.
    if (data && data.iriun_running && !livecam.userClosed && !isMobile()) lcShow(true);
    else lcRender();
    lcMaybeAutoConnect();
  });
  if (!livecam.pollTimer) {
    livecam.pollTimer = setInterval(() => {
      if ($("livecam") && !$("livecam").hidden) lcRefreshStatus();
    }, 4000);
  }
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", () => {
      lcListDevices();
      lcRefreshStatus();
    });
  }
}

/* ============================== LIVE-Gespräch · hören · sehen · sprechen ===== */
/* Freihändiges Gespräch wie der Sprachmodus der Grok-App: Vollbild-„Anruf“,
   die Antwort wird Satz für Satz gesprochen, während das Modell noch schreibt,
   und Reinsprechen unterbricht die KI sofort (Barge-in). */
const LIVE_PREFS_KEY = "nackedee.live.prefs.v1";
const LIVE_RESTART_MS = 280;
const LIVE_BARGE_RMS = 0.035;       // Mikrofonpegel (nach Echo-Unterdrückung) für echtes Reinsprechen
const LIVE_ECHO_SCORE = 0.55;       // ab diesem Wort-Überlapp gilt Gehörtes als eigenes Echo
const LIVE_ECHO_TAIL_MS = 1500;     // so lange nach dem Sprechen noch auf Echo prüfen
const LIVE_PAUSE_OPTIONS = [700, 900, 1100, 1400, 1800, 2500];
const LiveSp = window.LiveSpeech || null;

const live = {
  on: false, phase: "off", stream: null, track: null, rec: null, gen: 0, turn: 0,
  finalText: "", interim: "", silenceTimer: null, restartTimer: null,
  imageOn: true, autoStart: false, autoWasOn: false,
  bargeIn: true, short: true, captions: true, pauseMs: 1100, voice: "",
  muted: false, minimized: false, sending: false,
  lastError: "", startedAt: 0, netFails: 0,
  queue: [], current: null, streamDone: true,
  lastSpoken: "", spokenRecent: "", echoUntil: 0, lastSubmitted: "",
  capUser: "", capAi: "",
  ctx: null, micSrc: null, micAn: null, outAn: null, raf: 0,
  micPeakAt: 0, orbLevel: 0, timerText: "",
};

function liveLoadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LIVE_PREFS_KEY) || "{}");
    if (typeof p.imageOn === "boolean") live.imageOn = p.imageOn;
    if (typeof p.autoStart === "boolean") live.autoStart = p.autoStart;
    if (typeof p.bargeIn === "boolean") live.bargeIn = p.bargeIn;
    if (typeof p.short === "boolean") live.short = p.short;
    if (typeof p.captions === "boolean") live.captions = p.captions;
    if (Number.isFinite(p.pauseMs)) live.pauseMs = Math.max(500, Math.min(3000, p.pauseMs));
    if (typeof p.voice === "string") live.voice = p.voice;
  } catch {}
}

function liveSavePrefs() {
  try {
    localStorage.setItem(LIVE_PREFS_KEY, JSON.stringify({
      imageOn: live.imageOn, autoStart: live.autoStart, bargeIn: live.bargeIn,
      short: live.short, captions: live.captions, pauseMs: live.pauseMs, voice: live.voice,
    }));
  } catch {}
}

function liveNearestPause(ms) {
  return LIVE_PAUSE_OPTIONS.reduce((best, v) =>
    Math.abs(v - ms) < Math.abs(best - ms) ? v : best, LIVE_PAUSE_OPTIONS[0]);
}

function liveSyncSettings() {
  const set = (id, prop, value) => { const el = $(id); if (el) el[prop] = value; };
  set("set-live-camera", "checked", live.imageOn);
  set("set-live-autostart", "checked", live.autoStart);
  set("set-live-bargein", "checked", live.bargeIn);
  set("set-live-short", "checked", live.short);
  set("set-live-captions", "checked", live.captions);
  set("set-live-pause", "value", String(liveNearestPause(live.pauseMs)));
  set("set-live-voice", "value", live.voice);
  set("lv-voice", "value", live.voice);
}

function liveApplyConfig(c) {
  if (!c) return;
  if (typeof c.live_camera === "boolean") live.imageOn = c.live_camera;
  if (typeof c.live_autostart === "boolean") live.autoStart = c.live_autostart;
  if (typeof c.live_bargein === "boolean") live.bargeIn = c.live_bargein;
  if (typeof c.live_short === "boolean") live.short = c.live_short;
  if (typeof c.live_captions === "boolean") live.captions = c.live_captions;
  if (Number.isFinite(Number(c.live_pause_ms))) {
    live.pauseMs = Math.max(500, Math.min(3000, Math.round(Number(c.live_pause_ms))));
  }
  if (typeof c.live_voice === "string") live.voice = c.live_voice;
  liveSyncSettings();
  liveSavePrefs();
  liveRender();
}

function liveSettingsStatus(text, kind) {
  const el = $("live-settings-status");
  if (!el) return;
  el.className = "t4f-box" + (kind ? " " + kind : "");
  el.textContent = text || "Live-Modus: bereit.";
}

function liveStatusText() {
  switch (live.phase) {
    case "starting": return "Verbinde …";
    case "listening":
      if (live.muted) return "Stummgeschaltet – tippe auf das Mikrofon";
      return mcuJoin(live.finalText, live.interim) ? "Ich höre …" : "Ich höre zu – sprich einfach";
    case "thinking": return "Denke nach …";
    case "speaking": return live.bargeIn ? "Spricht … rede einfach dazwischen" : "Spricht …";
    case "error": return live.lastError || "Fehler";
    default: return "";
  }
}

function liveCamVisible() {
  return live.on && live.imageOn && livecam.running && !!livecam.stream;
}

function liveRender() {
  const btn = $("btn-live");
  if (btn) {
    btn.classList.toggle("on", live.on);
    btn.classList.toggle("live", live.on);
    btn.classList.toggle("dialog", live.on && live.phase === "listening");
    btn.classList.toggle("error", live.phase === "error");
    btn.setAttribute("aria-pressed", live.on ? "true" : "false");
    btn.title = live.on
      ? (live.minimized ? "Live-Gespräch läuft · zurück zum Gespräch" : "Live-Gespräch läuft")
      : "Live-Gespräch starten · hören · sehen · sprechen";
  }
  const panel = $("live-panel");
  if (panel) {
    panel.hidden = !live.on || !live.minimized;
    panel.className = "mcu-panel live-panel" +
      (live.phase === "listening" ? " listening" :
        live.phase === "starting" ? " loading" :
          live.phase === "thinking" || live.phase === "speaking" ? " thinking" :
            live.phase === "error" ? " error" : "");
    panel.title = "Klicken: zurück zum Live-Gespräch";
  }
  const stateEl = $("live-state");
  if (stateEl) stateEl.textContent = "LIVE · " + liveStatusText();
  const interim = $("live-interim");
  if (interim) interim.textContent = (live.phase === "listening"
    ? mcuJoin(live.finalText, live.interim) : live.capAi).slice(-140);
  const dev = $("live-device");
  if (dev) dev.textContent = (live.track && live.track.label) || mcu.deviceLabel || "Mikrofon";

  const call = $("live-call");
  if (!call) return;
  call.hidden = !live.on || live.minimized;
  call.dataset.phase = live.phase;
  const camOn = liveCamVisible();
  call.classList.toggle("cam", camOn);
  call.classList.toggle("no-cc", !live.captions);
  const video = $("lv-cam");
  if (video) {
    const want = camOn ? livecam.stream : null;
    if (video.srcObject !== want) {
      video.srcObject = want;
      if (want) video.play().catch(() => {});
    }
  }
  const status = $("lv-status");
  if (status) status.textContent = liveStatusText();
  const agent = typeof activeAgent === "function" ? activeAgent() : null;
  const name = $("lv-name");
  if (name) name.textContent = agent ? agent.name : "Nacke*Dei";
  const heard = live.phase === "listening" ? mcuJoin(live.finalText, live.interim) : "";
  const capUser = $("lv-cap-user");
  if (capUser) capUser.textContent = heard || live.capUser;
  const capAi = $("lv-cap-ai");
  if (capAi) {
    const t = heard ? "" : live.capAi;
    capAi.textContent = t.length > 240 ? "…" + t.slice(-240) : t;
  }
  const camBtn = $("lv-cam-btn");
  if (camBtn) {
    camBtn.classList.toggle("on", live.imageOn);
    camBtn.setAttribute("aria-pressed", live.imageOn ? "true" : "false");
    camBtn.title = live.imageOn ? "Kamera aus – keine Bilder mehr mitschicken" : "Kamera an – bei jeder Frage ein Bild mitschicken";
  }
  const mute = $("lv-mute");
  if (mute) {
    mute.classList.toggle("muted", live.muted);
    mute.setAttribute("aria-pressed", live.muted ? "true" : "false");
    const use = mute.querySelector("use");
    if (use) use.setAttribute("href", live.muted ? "#i-mic-off" : "#i-mic");
    const label = mute.querySelector("small");
    if (label) label.textContent = live.muted ? "Stumm an" : "Stumm";
  }
  const cc = $("lv-cc");
  if (cc) {
    cc.classList.toggle("on", live.captions);
    cc.setAttribute("aria-pressed", live.captions ? "true" : "false");
  }
}

/* ------------------------------ Mikrofon & Spracherkennung */
function liveStopRec() {
  const rec = live.rec;
  live.rec = null;
  clearTimeout(live.restartTimer);
  live.restartTimer = null;
  if (rec) {
    try {
      rec.onstart = null; rec.onend = null; rec.onresult = null; rec.onerror = null;
      rec.abort();
    } catch {}
  }
}

function liveStopStream() {
  const s = live.stream;
  live.stream = null;
  live.track = null;
  if (s) s.getTracks().forEach(t => { try { t.stop(); } catch {} });
}

function liveScheduleSilence(ms) {
  clearTimeout(live.silenceTimer);
  live.silenceTimer = setTimeout(liveSilence, ms || live.pauseMs);
}

function liveSilence() {
  live.silenceTimer = null;
  if (!live.on || live.muted || live.phase !== "listening") return;
  const text = mcuJoin(live.finalText, live.interim).trim();
  if (!text) return;
  live.finalText = "";
  live.interim = "";
  const WC = window.WakeCommands;
  const cmd = WC && typeof WC.detect === "function" ? WC.detect(text) : null;
  if (cmd) liveRunCommand(cmd);
  else liveSubmit(text);
}

function liveIsEcho(heard) {
  if (!LiveSp || !live.spokenRecent) return false;
  return LiveSp.echoScore(heard, live.spokenRecent) >= LIVE_ECHO_SCORE;
}

/* Während die KI denkt oder spricht: Ist das Gehörte echtes Reinsprechen
   oder nur das eigene Echo aus den Lautsprechern? */
function liveMaybeBargeIn(heard, gotFinal) {
  const discard = () => { live.finalText = ""; live.interim = ""; };
  if (live.phase === "speaking" && liveIsEcho(heard)) { discard(); return; }
  const WC = window.WakeCommands;
  const cmd = WC && typeof WC.detect === "function" ? WC.detect(heard) : null;
  if (cmd && (cmd.cmd === "stop" || cmd.cmd === "live_off")) {
    liveInterrupt(false);
    if (cmd.cmd === "live_off") liveSetEnabled(false);
    return;
  }
  if (!live.bargeIn) { discard(); return; }
  if (LiveSp && live.lastSubmitted &&
      LiveSp.echoScore(heard, live.lastSubmitted) >= 0.8) { discard(); return; }
  const meterOk = !!(live.micAn && live.ctx && live.ctx.state === "running");
  const loud = !meterOk || Date.now() - live.micPeakAt < 700;
  if (!loud) { if (gotFinal) discard(); return; }
  const n = LiveSp ? LiveSp.words(heard).length : heard.split(/\s+/).length;
  if (n < 2 && !gotFinal) return;
  liveInterrupt(true);
}

function liveAttachRec() {
  if (!live.on || live.rec || live.muted) return;
  const SR = mcuSR();
  if (!SR) { liveStop(mcuErrorText("NotSupportedError")); return; }
  if (!live.track || live.track.readyState === "ended") {
    liveStop("Mikrofonverbindung getrennt.");
    return;
  }
  let rec;
  try { rec = new SR(); }
  catch (e) { liveStop(mcuErrorText(e && e.name, "Live-Erkennung konnte nicht starten")); return; }
  rec.lang = mcu.lang || "de-DE";
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    if (live.rec !== rec || !live.on || live.muted) {
      try { rec.abort(); } catch {}
      return;
    }
    live.recAliveAt = Date.now();
    live.netFails = 0;
    if (live.lastError) { live.lastError = ""; liveRender(); }
  };

  rec.onresult = ev => {
    if (live.rec !== rec || !live.on || live.muted) return;
    let interim = "";
    let gotFinal = false;
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const txt = ((res[0] && res[0].transcript) || "").trim();
      if (!txt) continue;
      if (res.isFinal) { live.finalText = mcuJoin(live.finalText, txt); gotFinal = true; }
      else interim = mcuJoin(interim, txt);
    }
    live.interim = interim;
    const heard = mcuJoin(live.finalText, live.interim);
    if (!heard) return;
    if (live.phase === "thinking" || live.phase === "speaking") {
      liveMaybeBargeIn(heard, gotFinal);
      return;
    }
    if (live.phase !== "listening") return;
    if (Date.now() < live.echoUntil && liveIsEcho(heard)) {
      live.finalText = "";
      live.interim = "";
      return;
    }
    liveRender();
    liveScheduleSilence(live.interim ? live.pauseMs + 500 : live.pauseMs);
  };

  rec.onerror = ev => {
    if (live.rec !== rec) return;
    const code = (ev && ev.error) || "";
    if (code === "aborted" || code === "no-speech") return;
    if (code === "network") {
      live.netFails = (live.netFails || 0) + 1;
      if (live.netFails <= 2) {
        live.lastError = "Sprachdienst nicht erreichbar – neuer Versuch …";
        liveRender();
        return;
      }
      liveStop("Browser-Sprachdienst nicht erreichbar. Internet prüfen (Chrome/Edge).");
      return;
    }
    if (code === "not-allowed" || code === "service-not-allowed" ||
        code === "audio-capture" || code === "language-not-supported") {
      liveStop(mcuErrorText(code));
    }
  };

  rec.onend = () => {
    if (live.rec === rec) live.rec = null;
    else if (live.rec) return;
    if (!live.on || live.muted) return;
    const rapid = speechRestartDelay(live, LIVE_RESTART_MS);
    if (rapid < 0) {
      liveStop(SPEECH_RESTART_GAVE_UP);
      return;
    }
    clearTimeout(live.restartTimer);
    const delay = Math.max(rapid, live.netFails ? Math.min(900 * live.netFails, 4500) : 0);
    live.restartTimer = setTimeout(() => {
      if (live.on && !live.muted && !live.rec) liveAttachRec();
    }, delay);
  };

  live.rec = rec;
  try {
    srStartTrack(rec, live.track);
  } catch (e) {
    const code = e && e.name;
    if (code === "InvalidStateError") {
      live.rec = null;
      live.restartTimer = setTimeout(() => {
        if (live.on && !live.rec && !live.muted) liveAttachRec();
      }, 300);
      return;
    }
    liveStop(mcuErrorText(code, "Live-Erkennung konnte nicht starten"));
  }
}

function liveSetMuted(muted) {
  if (!live.on) return;
  live.muted = !!muted;
  if (live.track) live.track.enabled = !live.muted;
  if (live.muted) {
    clearTimeout(live.silenceTimer);
    live.silenceTimer = null;
    live.finalText = "";
    live.interim = "";
    liveStopRec();
  } else {
    liveAttachRec();
  }
  liveRender();
}

/* ------------------------------ Sprachausgabe (Satz für Satz) */
function liveTtsUrl(text) {
  let url = "/api/tts/stream?text=" + encodeURIComponent(text);
  if (live.voice) url += "&voice=" + encodeURIComponent(live.voice);
  return url;
}

function livePrepare(item) {
  if (item.au) return item.au;
  const au = new Audio();
  au.preload = "auto";
  au.src = liveTtsUrl(item.text);
  item.au = au;
  if (live.ctx && live.outAn && live.ctx.state === "running") {
    try {
      item.node = live.ctx.createMediaElementSource(au);
      item.node.connect(live.outAn);
    } catch { item.node = null; }
  }
  return au;
}

function livePrefetch() {
  live.queue.slice(0, 2).forEach(livePrepare);
}

function liveReleaseItem(item) {
  if (!item) return;
  clearTimeout(item.timer);
  const au = item.au;
  item.au = null;
  if (au) {
    au.onended = au.onerror = null;
    try { au.pause(); } catch {}
    try { au.removeAttribute("src"); au.load(); } catch {}
  }
  if (item.node) { try { item.node.disconnect(); } catch {} item.node = null; }
}

function liveAudioStop() {
  const items = [live.current, ...live.queue];
  live.current = null;
  live.queue = [];
  items.forEach(liveReleaseItem);
}

function liveSpeak(text, turn) {
  if (!live.on || turn !== live.turn || !text) return;
  live.queue.push({ text, turn, au: null, node: null, timer: null });
  livePrefetch();
  if (!live.current) livePlayNext();
}

function livePlayNext() {
  let item = live.queue.shift();
  while (item && item.turn !== live.turn) { liveReleaseItem(item); item = live.queue.shift(); }
  if (!item) {
    live.current = null;
    if (live.on && !live.streamDone && live.phase === "speaking") {
      live.phase = "thinking";
      liveRender();
    }
    liveMaybeFinishTurn(live.turn);
    return;
  }
  live.current = item;
  const au = livePrepare(item);
  livePrefetch();
  live.spokenRecent = mcuJoin(live.lastSpoken, item.text);
  live.lastSpoken = item.text;
  live.phase = "speaking";
  liveRender();
  let done = false;
  const next = () => {
    if (done) return;
    done = true;
    liveReleaseItem(item);
    if (live.current !== item) return;
    live.current = null;
    livePlayNext();
  };
  au.onended = next;
  au.onerror = next;
  item.timer = setTimeout(next, 45000);
  const p = au.play();
  if (p && p.catch) p.catch(err => { if (!err || err.name !== "AbortError") next(); });
}

function liveMaybeFinishTurn(turn) {
  if (!live.on || turn !== live.turn) return;
  if (!live.streamDone || live.current || live.queue.length) return;
  if (live.phase === "listening") return;
  live.echoUntil = Date.now() + LIVE_ECHO_TAIL_MS;
  live.finalText = "";
  live.interim = "";
  live.phase = "listening";
  liveRender();
  if (!live.rec && !live.muted) liveAttachRec();
}

/* KI sofort zum Schweigen bringen; keepText = das Reinsprechen ist schon
   der Anfang der nächsten Frage. */
function liveInterrupt(keepText) {
  if (!live.on) return;
  live.turn++;
  liveAudioStop();
  if (live.sending && state.ctrl) { try { state.ctrl.abort(); } catch {} }
  live.streamDone = true;
  live.echoUntil = Date.now() + 600;
  if (!keepText) { live.finalText = ""; live.interim = ""; }
  live.capUser = "";
  live.capAi = "";
  live.phase = "listening";
  liveRender();
  if (keepText && mcuJoin(live.finalText, live.interim)) liveScheduleSilence(live.pauseMs + 500);
  if (!live.rec && !live.muted) liveAttachRec();
}

async function liveSubmit(text) {
  if (!live.on) return;
  const msg = String(text || "").replace(/\s+/g, " ").trim();
  if (!msg) return;
  const turn = ++live.turn;
  clearTimeout(live.silenceTimer);
  live.silenceTimer = null;
  live.finalText = "";
  live.interim = "";
  live.lastSubmitted = msg;
  liveAudioStop();
  live.phase = "thinking";
  live.capUser = msg;
  live.capAi = "";
  live.streamDone = false;
  live.lastSpoken = "";
  liveRender();
  // Erkenner neu starten: verwirft verspätete Teilergebnisse der gerade
  // gesendeten Frage, hört aber sofort weiter (zum Unterbrechen).
  liveStopRec();
  liveAttachRec();

  if (state.busy && state.ctrl) { try { state.ctrl.abort(); } catch {} }
  for (let i = 0; i < 60 && state.busy; i++) await new Promise(r => setTimeout(r, 50));
  if (!live.on || turn !== live.turn) return;
  if (state.busy) {
    showToast("Die KI ist noch beschäftigt – bitte gleich nochmal.");
    live.streamDone = true;
    liveMaybeFinishTurn(turn);
    return;
  }

  const input = $("input");
  if (input) input.value = msg;
  if (live.imageOn && livecam.running && lcClipSnapshot().length < 2) {
    const frame = lcCaptureData();
    if (frame) lcAttach(frame);
  }
  const chunker = LiveSp ? LiveSp.createChunker() : null;
  let raw = "";
  live.sending = true;
  try {
    await send({
      live: true,
      onDelta: (piece, full) => {
        if (turn !== live.turn) return;
        raw = full;
        live.capAi = LiveSp ? LiveSp.clean(full) : full;
        if (chunker) chunker.push(piece).forEach(t => liveSpeak(t, turn));
        liveRender();
      },
    });
  } catch (e) {
    if (turn === live.turn) showToast("Live-Senden fehlgeschlagen: " + (e && e.message ? e.message : e));
  } finally {
    live.sending = false;
  }
  if (!live.on || turn !== live.turn) return;
  if (chunker) chunker.flush().forEach(t => liveSpeak(t, turn));
  else if (raw.trim()) liveSpeak(raw, turn);
  if (!raw.trim()) showToast("Keine Antwort vom Modell erhalten.");
  live.streamDone = true;
  liveMaybeFinishTurn(turn);
}

async function liveRunCommand(cmd) {
  if (!live.on) return;
  if (cmd.cmd === "live_off") { liveSetEnabled(false); return; }
  if (cmd.cmd === "stop" || cmd.cmd === "live_on") { liveInterrupt(false); return; }
  const WC = window.WakeCommands;
  showToast("Live · " + (WC && WC.label ? WC.label(cmd) : "Sprachbefehl"));
  if (cmd.cmd === "photo") { await appCmdPhoto(); return; }
  if (cmd.cmd === "camera" || cmd.cmd === "camera_auto") {
    live.imageOn = true;
    liveSavePrefs();
    liveSyncSettings();
    await liveEnsureCamera();
    return;
  }
  if (cmd.cmd === "send") {
    const text = $("input") ? $("input").value.trim() : "";
    if (text) liveSubmit(text);
    else showToast("Kein Text zum Absenden vorhanden.");
    return;
  }
  if (cmd.cmd === "custom") {
    if (cmd.action === "say") {
      const text = String(cmd.say || cmd.phrase || "").trim();
      if (text) liveSubmit(text);
      else showToast("Der Sprachbefehl hat keinen Text.");
      return;
    }
    if (cmd.action) return liveRunCommand({ cmd: cmd.action });
  }
}

/* ------------------------------ Kugel (Web Audio + Canvas) */
function liveAudioSetup() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    if (!live.ctx || live.ctx.state === "closed") live.ctx = new AC();
    if (live.ctx.state === "suspended") live.ctx.resume().catch(() => {});
    if (!live.outAn) {
      live.outAn = live.ctx.createAnalyser();
      live.outAn.fftSize = 512;
      live.outAn.connect(live.ctx.destination);
    }
  } catch {
    live.ctx = null;
    live.outAn = null;
  }
}

function liveMicMeter(stream) {
  if (!live.ctx || !stream) return;
  try {
    live.micSrc = live.ctx.createMediaStreamSource(stream);
    live.micAn = live.ctx.createAnalyser();
    live.micAn.fftSize = 512;
    live.micSrc.connect(live.micAn);
  } catch {
    live.micSrc = null;
    live.micAn = null;
  }
}

function liveAudioTeardown() {
  try { if (live.micSrc) live.micSrc.disconnect(); } catch {}
  try { if (live.outAn) live.outAn.disconnect(); } catch {}
  live.micSrc = null;
  live.micAn = null;
  live.outAn = null;
  const ctx = live.ctx;
  live.ctx = null;
  if (ctx) ctx.close().catch(() => {});
}

const liveSamples = new Float32Array(512);
function liveRms(an) {
  if (!an) return 0;
  an.getFloatTimeDomainData(liveSamples);
  let sum = 0;
  for (let i = 0; i < liveSamples.length; i++) sum += liveSamples[i] * liveSamples[i];
  return Math.sqrt(sum / liveSamples.length);
}

const LIVE_ORB_PALETTE = {
  listening: { halo: "194,43,49", blobs: ["214,178,74", "255,107,111", "243,223,160"] },
  speaking: { halo: "214,178,74", blobs: ["243,223,160", "214,178,74", "255,241,223"] },
  thinking: { halo: "142,26,32", blobs: ["142,26,32", "214,178,74", "255,107,111"] },
  idle: { halo: "60,48,36", blobs: ["90,74,54", "58,47,34", "127,112,87"] },
};

function liveOrbDraw(ts) {
  const canvas = $("lv-orb");
  if (!canvas) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext("2d");
  if (!g) return;
  const t = ts / 1000;
  const mic = live.muted ? 0 : liveRms(live.micAn);
  if (mic > LIVE_BARGE_RMS) live.micPeakAt = Date.now();
  let target;
  let pal = LIVE_ORB_PALETTE.idle;
  if (live.muted || live.phase === "starting" || live.phase === "error") {
    target = 0.04 + 0.03 * Math.sin(t * 1.5);
  } else if (live.phase === "speaking") {
    const out = live.outAn && live.current && live.current.node ? liveRms(live.outAn) : 0;
    target = out ? Math.min(1, out * 5.5) : 0.35 + 0.25 * Math.abs(Math.sin(t * 5.3));
    pal = LIVE_ORB_PALETTE.speaking;
  } else if (live.phase === "thinking") {
    target = 0.18 + 0.1 * Math.sin(t * 3.2);
    pal = LIVE_ORB_PALETTE.thinking;
  } else {
    target = Math.min(1, mic * 9);
    pal = LIVE_ORB_PALETTE.listening;
  }
  live.orbLevel += (target - live.orbLevel) * 0.18;
  const lvl = Math.max(0, live.orbLevel);
  const cx = w / 2, cy = h / 2;
  const base = Math.min(w, h) * 0.27;
  const r0 = base * (1 + lvl * 0.32);
  g.clearRect(0, 0, w, h);

  const halo = g.createRadialGradient(cx, cy, r0 * 0.3, cx, cy, Math.min(w, h) * 0.5);
  halo.addColorStop(0, `rgba(${pal.halo},${0.32 + lvl * 0.3})`);
  halo.addColorStop(1, `rgba(${pal.halo},0)`);
  g.fillStyle = halo;
  g.fillRect(0, 0, w, h);

  g.globalCompositeOperation = "lighter";
  const spin = live.phase === "thinking" ? 2.4 : 1;
  pal.blobs.forEach((rgb, k) => {
    const rr = r0 * (0.8 + k * 0.07);
    const amp = 0.05 + lvl * 0.13;
    g.beginPath();
    for (let i = 0; i <= 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      const wob = 1 + amp * Math.sin(a * 3 + t * (1.1 + k * 0.45) * spin + k * 2.1)
        + 0.035 * Math.sin(a * 5 - t * 1.7 * spin + k * 1.3);
      const x = cx + Math.cos(a) * rr * wob, y = cy + Math.sin(a) * rr * wob;
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.closePath();
    const fill = g.createRadialGradient(cx - rr * 0.25, cy - rr * 0.3, rr * 0.05, cx, cy, rr * 1.1);
    fill.addColorStop(0, `rgba(${rgb},0.62)`);
    fill.addColorStop(0.7, `rgba(${rgb},0.22)`);
    fill.addColorStop(1, `rgba(${rgb},0)`);
    g.fillStyle = fill;
    g.fill();
  });
  g.globalCompositeOperation = "source-over";
  const core = g.createRadialGradient(cx - r0 * 0.2, cy - r0 * 0.25, 0, cx, cy, r0 * 0.75);
  core.addColorStop(0, `rgba(255,248,232,${0.28 + lvl * 0.35})`);
  core.addColorStop(1, "rgba(255,248,232,0)");
  g.fillStyle = core;
  g.beginPath();
  g.arc(cx, cy, r0 * 0.75, 0, Math.PI * 2);
  g.fill();
}

function liveFrame(ts) {
  live.raf = 0;
  if (!live.on) return;
  if (!live.minimized && !document.hidden) liveOrbDraw(ts);
  else if (!live.muted && liveRms(live.micAn) > LIVE_BARGE_RMS) live.micPeakAt = Date.now();
  const timer = live.startedAt ? mcuFmt(Date.now() - live.startedAt) : "00:00";
  if (timer !== live.timerText) {
    live.timerText = timer;
    const el = $("lv-timer");
    if (el) el.textContent = timer;
  }
  live.raf = requestAnimationFrame(liveFrame);
}

/* ------------------------------ Steuerung */
async function liveEnsureCamera() {
  if (!live.on || !live.imageOn) return;
  try {
    if (!livecam.running && !livecam.starting) {
      if ($("livecam") && $("livecam").hidden) await lcShow(true);
      if (!live.on) return;
      if (!livecam.running && !livecam.starting) await lcStart();
    }
  } catch {}
  if (live.on) liveRender();
}

async function liveToggleCamera() {
  live.imageOn = !live.imageOn;
  liveSavePrefs();
  liveSyncSettings();
  liveRender();
  if (!live.imageOn) return;
  await liveEnsureCamera();
  if (live.on && live.imageOn && !livecam.running) {
    showToast("Kamera nicht bereit: " + ((livecam.status && livecam.status.hint) ||
      livecam.lastError || "Iriun und Handy prüfen."));
  }
}

function liveToggleCaptions() {
  live.captions = !live.captions;
  liveSavePrefs();
  liveSyncSettings();
  liveRender();
}

function liveSetVoice(voice) {
  live.voice = String(voice || "");
  liveSavePrefs();
  liveSyncSettings();
  api("/api/config", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ live_voice: live.voice }),
  }).then(d => { if (d && d.config) state.cfg = d.config; }).catch(() => {});
  if (live.on && live.phase === "listening" && !live.sending) {
    const turn = ++live.turn;
    live.streamDone = true;
    live.capAi = "So klinge ich jetzt.";
    liveSpeak(live.capAi, turn);
  }
}

function liveOrbTap() {
  if (!live.on) return;
  if (live.phase === "speaking" || live.phase === "thinking") { liveInterrupt(false); return; }
  if (live.muted) { liveSetMuted(false); return; }
  if (live.phase === "listening" && mcuJoin(live.finalText, live.interim)) {
    clearTimeout(live.silenceTimer);
    liveSilence();
  }
}

function liveSetMinimized(min) {
  if (!live.on) return;
  live.minimized = !!min;
  liveRender();
}

function liveStop(message) {
  if (message) {
    live.lastError = message;
    live.phase = "error";
    liveRender();
    liveSettingsStatus("Live-Modus: " + message, "err");
    showToast("Live-Modus: " + message);
  }
  liveSetEnabled(false, { silent: !!message, noWake: false, keepError: !!message });
}

async function liveSetEnabled(on, opts = {}) {
  on = !!on;
  if (on === live.on) return;
  if (on) {
    if (!mcuSR() || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
      const msg = !mcuSR() ? mcuErrorText("NotSupportedError") : "Mikrofon-API nicht verfügbar.";
      live.lastError = msg;
      live.phase = "error";
      liveRender();
      liveSettingsStatus("Live-Modus: " + msg, "err");
      showToast("Live-Modus: " + msg);
      return;
    }
    if (mcu.active || mcu.starting) mcuStop({ manual: false, noWake: true });
    if (wake.enabled) wakePause("live");
    stopAudio();
    live.on = true;
    live.rapidRestarts = 0;
    live.recAliveAt = 0;
    live.gen++;
    live.turn++;
    const gen = live.gen;
    live.phase = "starting";
    live.lastError = "";
    live.finalText = "";
    live.interim = "";
    live.capUser = "";
    live.capAi = "";
    live.muted = false;
    live.minimized = false;
    live.sending = false;
    live.streamDone = true;
    live.netFails = 0;
    live.lastSpoken = "";
    live.spokenRecent = "";
    live.lastSubmitted = "";
    live.startedAt = Date.now();
    live.timerText = "";
    live.autoWasOn = livecam.auto;
    if (livecam.auto) lcSetAuto(false);
    liveAudioSetup();
    liveRender();
    if (!live.raf) live.raf = requestAnimationFrame(liveFrame);
    liveSettingsStatus("Live-Modus: Mikrofon wird vorbereitet …", "");
    try {
      const stream = await mcuOpenMic();
      if (!live.on || gen !== live.gen) {
        stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
        return;
      }
      live.stream = stream;
      live.track = stream.getAudioTracks()[0] || null;
      if (!live.track) {
        const e = new Error("Kein Audiotrack"); e.name = "NotFoundError"; throw e;
      }
      const track = live.track;
      if (track.label) mcu.deviceLabel = track.label;
      track.addEventListener("ended", () => {
        if (live.track !== track) return;
        liveStop("Mikrofonverbindung getrennt.");
      });
      liveMicMeter(stream);
      live.phase = "listening";
      liveRender();
      liveSettingsStatus("Live-Modus: aktiv · hört zu.", "ok");
      liveAttachRec();
    } catch (e) {
      if (gen !== live.gen) return;
      liveStop(mcuErrorText(e && e.name, "Live-Modus konnte das Mikrofon nicht öffnen"));
      return;
    }
    liveEnsureCamera();
  } else {
    const wasOn = live.on;
    live.on = false;
    live.gen++;
    live.turn++;
    clearTimeout(live.silenceTimer);
    live.silenceTimer = null;
    clearTimeout(live.restartTimer);
    live.restartTimer = null;
    liveStopRec();
    liveAudioStop();
    if (live.sending && state.ctrl) { try { state.ctrl.abort(); } catch {} }
    liveStopStream();
    liveAudioTeardown();
    if (live.raf) cancelAnimationFrame(live.raf);
    live.raf = 0;
    live.muted = false;
    live.minimized = false;
    live.finalText = "";
    live.interim = "";
    live.capUser = "";
    live.capAi = "";
    live.phase = "off";
    liveRender();
    const video = $("lv-cam");
    if (video) video.srcObject = null;
    if (!opts.keepError) liveSettingsStatus("Live-Modus: bereit.", "");
    if (!opts.noWake) wakeResume("live");
    if (wasOn && live.autoWasOn && livecam.running) lcSetAuto(true);
    live.autoWasOn = false;
    if (wasOn && !opts.silent) showToast("Live-Gespräch beendet.");
  }
}

/* ============================== Gemeinsame Sprachbefehle ====================== */
async function appCommandRun(cmd) {
  switch (cmd && cmd.cmd) {
    case "send": return appCmdSend();
    case "camera": return appCmdCamera();
    case "photo": return appCmdPhoto();
    case "camera_auto": return appCmdCameraAuto();
    case "live_on": if (!live.on) await liveSetEnabled(true); return;
    case "live_off": if (live.on) await liveSetEnabled(false); return;
    case "stop": return appCmdStop();
    case "custom":
      if (cmd.action && cmd.action !== "say") return appCommandRun({ cmd: cmd.action });
      return appCmdSay(cmd.say || cmd.phrase);
    default: return;
  }
}

function appCmdSay(text) {
  const value = String(text || "").trim();
  if (!value) { showToast("Der Sprachbefehl hat keinen Text."); return; }
  if (state.busy) { showToast("Die KI antwortet noch – bitte kurz warten."); return; }
  if ($("input")) $("input").value = value;
  return send();
}

function appCmdSend() {
  if (state.busy) { showToast("Die KI antwortet noch – bitte kurz warten."); return; }
  const text = $("input") ? $("input").value.trim() : "";
  if (!text && !state.imgs.length) { showToast("Kein Text zum Absenden vorhanden."); return; }
  return send();
}

function appCmdStop() {
  const wasLive = live.on;
  const hadAudio = !!audioState.au;
  const hadAnswer = !!(state.busy && state.ctrl);
  if (hadAudio) stopAudio();
  if (hadAnswer) state.ctrl.abort();
  if (wasLive) liveSetEnabled(false);
  if (hadAudio && hadAnswer) showToast("Stimme gestoppt · Antwort abgebrochen.");
  else if (hadAudio) showToast("Stimme gestoppt.");
  else if (hadAnswer) showToast("Antwort abgebrochen.");
  else if (!wasLive) showToast("Nichts zu stoppen.");
}

async function appCmdPhoto() {
  showToast("Foto wird aufgenommen …");
  if ($("livecam") && $("livecam").hidden) await lcShow(true);
  if (!livecam.running && !livecam.starting) await appCmdCamera();
  for (let i = 0; i < 12 && !lcCaptureData(); i++) {
    await new Promise(r => setTimeout(r, 250));
  }
  lcSnapAttach();
}

async function appCmdCamera() {
  showToast("Kamera wird verbunden …");
  await lcShow(true);
  await lcRefreshStatus();
  const before = livecam.status || {};
  let startedIriun = false;
  if (before.iriun_installed && !before.iriun_running) {
    try {
      const data = await api("/api/camera/start", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      livecam.status = data;
      if (data.error) lcSetError(data.error);
      startedIriun = !!data.started;
    } catch (e) {
      lcSetError("Iriun konnte nicht gestartet werden: " + (e.message || e));
    }
    // Dem Handy einen Moment Zeit geben, sich mit dem frisch gestarteten
    // Empfänger zu verbinden (Iriun-Gerät erscheint erst dann in /dev/video*).
    for (let i = 0; i < 8 && !livecam.running; i++) {
      await new Promise(r => setTimeout(r, 700));
      const s = await lcRefreshStatus();
      if (s && (s.iriun_device || s.capture_ready)) break;
    }
  }
  if (!livecam.running && !livecam.starting) await lcStart();
  if (livecam.running) {
    showToast("Kamera verbunden." + (startedIriun ? " Iriun läuft." : ""));
  } else {
    const hint = (livecam.status && livecam.status.hint) || livecam.lastError || "Kamera noch nicht bereit.";
    showToast("Kamera: " + hint);
  }
}

async function appCmdCameraAuto() {
  if (!livecam.running && !livecam.starting) await appCmdCamera();
  if (live.on) {
    showToast(livecam.running
      ? "Im Live-Modus wird bei jeder Frage automatisch ein Bild aufgenommen."
      : "Kamera ist nicht bereit – Auto-Modus kann nicht starten.");
    return;
  }
  if (livecam.running) {
    lcSetAuto(true);
    showToast("KI-Auto aktiv · alle " + livecam.interval + " s ein Bild.");
  } else {
    showToast("Kamera ist nicht bereit – Auto-Modus kann nicht starten.");
  }
}

/* ============================== TTSForFree ============================== */
const T4F = window.TTSForFree;
const t4fApi = T4F ? new T4F.Api() : null;
const t4fPendingStore = T4F ? new T4F.PendingStore() : null;
const t4fSubmitGuard = T4F && t4fApi ? new T4F.SubmitGuard(t4fApi) : null;
const t4f = {
  configured: false, server: null,
  languages: [], languagesAt: 0, language: "",
  max: null, maxAt: 0,
  groups: { favorites: [], custom: [], catalog: [] },
  map: new Map(), selected: null, detail: null,
  loading: false, loadingLang: false, maxLoading: false, busy: false,
  maxError: "", poll: null, jobId: null, preview: null,
  voicesAt: 0, catalogOk: false, languageDirty: false, autoRecommended: false,
};
const chatTtsPollers = new Map();

/* Terminal-Zustand (xterm + WebSocket/PTY) */
const term = {
  inst: null, fit: null, ws: null, open: false, maxed: false,
  started: false, lastError: "",
};

/* ============================== API ============================== */
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error((await r.text().catch(() => "")) || r.statusText);
  return r.json();
}

/* ============================== Markdown-lite ============================== */
const DIR_RE = /\[\[(?:SUCHE|LESE|MCP|VERSCHIEBE|LOESCHE)[:\s][^\]]*\]\]|\[\[MCP[:\s][\s\S]*?\]\]|\[\[SCHREIBE[:\s][^\]]*\n[\s\S]*?\]\]|\[\[SCHREIBE[^\]]*\]\][\s\S]*?\[\[\/SCHREIBE\]\]|\[\[\/?SCHREIBE\]\]/gi;

function renderMD(raw) {
  let s = String(raw ?? "").replace(DIR_RE, "").trim();
  s = esc(s);
  if (!s) s = "";
  // Code-Blöcke
  s = s.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, l, c) =>
    `<pre><code>${c.replace(/\n$/, "")}</code></pre>`);
  // Inline-Code
  s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // **bold** / *italic*
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  // Links
  s = s.replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/(^|[^"'>\w])((?:https?:\/\/)[^\s<]+)/g,
    '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  // Zeilen & Listen
  const lines = s.split(/\n/);
  let inUl = false, inPre = false;
  s = lines.map(l => {
    const asm = /<pre>/.test(l) && !/<\/pre>/.test(l);
    const apreo = /<\/pre>/.test(l);
    if (inPre) { if (apreo) inPre = false; return l; }
    const m = l.match(/^(?:\s*)([-*•]|\d+\.)\s+(.*)$/);
    let out;
    if (m) { if (!inUl) { out = "<ul><li>" + m[2] + "</li>"; inUl = true; } else out = "<li>" + m[2] + "</li>"; }
    else { if (inUl && l.trim() === "") { out = "</ul>"; inUl = false; } else out = l.replace(/^#{1,4}\s+(.*)$/, "<b>$1</b>") + "<br>"; }
    if (asm) inPre = true;
    return out;
  }).join("\n").replace(/<br>\s*<pre>/g, "\n<pre>").replace(/<br>\s*<\/ul>/g, "</ul>");
  if (inUl) s += "</ul>";
  return `<p>${s.replace(/<br>(\s*)<br>/g, "$1<br>")}</p>`;
}

/* ============================== Bubbles ============================== */
function addBubble(role, htmlOpts = {}) {
  const wrap = document.createElement("div");
  wrap.className = "msg " + role;
  wrap._idx = Number.isInteger(htmlOpts.index) ? htmlOpts.index : null;
  wrap._text = "";
  wrap._images = [];
  wrap._audioUrl = null;
  const agent = role === "assistant" ? activeAgent() : null;
  const avatar = agent
    ? `<div class="avatar agent" title="${esc(agent.name)}">${esc(agent.emoji || "🤖")}</div>`
    : (role === "assistant"
      ? '<div class="avatar"><svg class="ic"><use href="#i-heart"/></svg></div>'
      : '<div class="avatar"><svg class="ic"><use href="#i-user"/></svg></div>');
  wrap.innerHTML = `${avatar}
    <div class="bubble"><div class="bdy"></div>${htmlOpts.footer === false ? "" : '<div class="bft"></div>'}</div>
    <div class="msg-menu-wrap"><button class="msg-menu-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="msg-menu" aria-label="Nachrichtenmenü" title="Nachrichtenmenü"><span class="msg-dots" aria-hidden="true"><i></i><i></i><i></i></span></button></div>`;
  $("messages").appendChild(wrap);
  scrollToBottom();
  return wrap;
}
function setBubble(wrap, text) {
  wrap._text = String(text ?? "");
  const bd = wrap.querySelector(".bdy");
  bd.innerHTML = renderMD(text);
  // setBubble ersetzt das innerHTML der Bubble: bereits bekannte Bilder
  // (z. B. ComfyUI-Bilder nach SSE-done) danach wieder anhängen.
  if (Array.isArray(wrap._images) && wrap._images.length) {
    appendBubbleImages(wrap, wrap._images, wrap._imageCls || "thumb",
      { scroll: false });
  }
  scrollToBottom();
}
function appendBubbleImages(wrap, urls, cls, opts) {
  if (!wrap || !Array.isArray(urls) || !urls.length) return;
  const bd = wrap.querySelector(".bdy");
  if (!bd) return;
  if (!Array.isArray(wrap._images)) wrap._images = [];
  const imgCls = cls || wrap._imageCls || "thumb";
  wrap._imageCls = imgCls;
  urls.forEach(url => {
    if (!url) return;
    if ([...bd.querySelectorAll("img.thumb")].some(img => img.getAttribute("src") === url)) return;
    const t = document.createElement("img");
    t.className = imgCls;
    t.loading = "lazy";
    t.src = url;
    t.title = "Klicken zum Öffnen";
    t.onclick = () => window.open(url, "_blank");
    bd.appendChild(t);
    if (!wrap._images.includes(url)) wrap._images.push(url);
  });
  if (!opts || opts.scroll !== false) scrollToBottom();
}
function setStatus(wrap, msg) {
  const el = wrap.querySelector(".bft");
  el.innerHTML = msg ? `<div class="status-line">${esc(msg)}<span class="typing"><i></i><i></i><i></i></span></div>` : "";
}
function scrollToBottom() { const m = $("messages"); m.scrollTop = m.scrollHeight; }

/* ============================== Bilder ============================== */
function renderImgStrip() {
  const st = $("img-strip"); st.innerHTML = "";
  state.imgs.forEach((d, i) => {
    const chip = document.createElement("div");
    chip.className = "chip";
    chip.innerHTML = `<img src="${d}"><button title="Entfernen">✕</button>`;
    chip.querySelector("button").onclick = () => { state.imgs.splice(i, 1); renderImgStrip(); };
    st.appendChild(chip);
  });
}

function readImages(files) {
  [...files].slice(0, 4).forEach(f => {
    if (!/^image\//.test(f.type)) return;
    const fr = new FileReader();
    fr.onload = () => { state.imgs.push(fr.result); renderImgStrip(); };
    fr.readAsDataURL(f);
  });
}

/* ============================== Senden ============================== */
/* opts.live: Antwort für das Live-Gespräch (kurz, keine Server-Sprachausgabe);
   opts.onDelta(stück, gesamt): jeder gestreamte Textteil. */
async function send(opts = {}) {
  if (state.busy) return;
  const liveReq = !!(opts && opts.live === true);
  const cameraReq = !!state.camTone;
  state.camTone = false;
  const onDelta = opts && typeof opts.onDelta === "function" ? opts.onDelta : null;
  if (wake.phase === "dictating") wakeStopDictation("manual");
  if (mcu.active || mcu.starting) mcuStop({ manual: false });
  const input = $("input");
  const text = input.value.trim();
  if (!text && !state.imgs.length) return;

  stopAudio();                       // laufende Stimme stoppen, bevor neu gesendet wird
  state.busy = true;
  state.ctrl = new AbortController();
  $("btn-stop").hidden = false;
  $("btn-send").disabled = true;

  const clip = (liveReq || cameraReq) ? lcClipSnapshot() : [];
  const useClip = clip.length >= 2;
  const thumbs = useClip ? [clip[clip.length - 1]] : state.imgs.slice();
  const baseIdx = $("messages").querySelectorAll(".msg").length;
  const u = addBubble("user", { index: baseIdx });
  setBubble(u, text || (useClip ? "(Live-Clip)" : "(Bild gesendet)"));
  if (thumbs.length) {
    const bd = u.querySelector(".bdy");
    thumbs.forEach(d => { const t = document.createElement("img"); t.className = "thumb"; t.src = d; t.onclick = () => window.open(d, "_blank"); bd.appendChild(t); });
    u._images = thumbs.slice();
  }
  const imgs = useClip ? [] : state.imgs.slice();
  state.imgs = []; renderImgStrip();
  input.value = ""; input.style.height = "auto";

  const a = addBubble("assistant", { index: baseIdx + 1 });
  setBubble(a, "");
  setStatus(a, useClip ? ("Analysiere Live-Clip · " + clip.length + " Frames …")
    : (text && imgs.length ? "Analysiere Bild …" : "Denke nach …"));

  let raw = "", sources = null;
  try {
    const r = await fetch("/api/chat", {
      method: "POST", signal: state.ctrl.signal,
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ session_id: state.sid, text, images: imgs,
        video_frames: useClip ? clip : undefined,
        search: state.searchOn, agent_id: state.agentId, live: liveReq || undefined,
        camera: cameraReq || undefined }),
    });
    if (!r.ok || !r.body) throw new Error(r.status + " " + r.statusText);

    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "", firstChunk = true;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let ix;
      while ((ix = buf.indexOf("\n\n")) !== -1) {
        const line = buf.slice(0, ix).trim(); buf = buf.slice(ix + 2);
        if (!line.startsWith("data:")) continue;
        let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }

        if (ev.type === "meta") {
          state.sid = ev.session; state.title = ev.title;
          $("top-title").textContent = ev.title;
          if ("agent_id" in ev) setActiveAgent(ev.agent_id, { silent: true, sync: false });
        }
        else if (ev.type === "status") setStatus(a, ev.msg);
        else if (ev.type === "sources") sources = (ev.items || []);
        else if (ev.type === "delta") {
          if (firstChunk) { setStatus(a, ""); firstChunk = false; }
          raw += ev.text; scheduleBubbleRender(a, raw);
          if (onDelta) onDelta(ev.text, raw);
        }
        else if (ev.type === "file") {
          const ft = a.querySelector(".bft");
          const icons = { create: "💾", move: "📁", delete: "🗑" };
          const verb  = { create: "gespeichert", move: "verschoben", delete: "gelöscht" };
          ft.insertAdjacentHTML("beforeend",
            `<span class="mini-file">${icons[ev.kind] || "💾"} ${esc(ev.name)} ${verb[ev.kind] || "gespeichert"}</span>`);
          loadNotes();
        }
        else if (ev.type === "done") {
          raw = ev.text || raw;
          flushBubbleRender(a, raw);
          if (Array.isArray(ev.images) && ev.images.length) {
            appendBubbleImages(a, ev.images, "thumb gen");
          }
          if (sources && sources.length) {
            const ch = document.createElement("div"); ch.className = "src-chips";
            ch.innerHTML = sources.map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(s.snippet || "")}">🔗 ${esc((s.title || s.url).slice(0, 60))}</a>`).join("");
            a.querySelector(".bubble").insertBefore(ch, a.querySelector(".bft"));
          }
          // Wiedergabe-Knopf gibt es jetzt immer; bei aktivem 🔊 startet er automatisch
          if (ev.audio) { state.voiceOn ? playAudio(a, ev.audio) : ensurePlayBtn(a, ev.audio); }
          if (ev.session) {
            state.title = ev.session.title; $("top-title").textContent = ev.session.title;
            if ("agent_id" in ev.session) setActiveAgent(ev.session.agent_id, { silent: true, sync: false });
          }
          if (ev.engine === "espeak") a.querySelector(".bft").insertAdjacentHTML("beforeend", '<span class="mini-file" title="edge-tts offline → espeak-ng-Fallback">🎙 Offline-Stimme</span>');
          setStatus(a, "");
          if (ev.tts_job) startChatTtsPoll(ev.tts_job, a, { autoPlay: true });
          if (ev.tts_error) t4fChatNote(a, ev.tts_error, true);
          if (ev.tts_warning) t4fChatNote(a, ev.tts_warning, false);
        }
        else if (ev.type === "error") {
          setStatus(a, ""); setBubble(a, raw + (raw ? "\n\n" : "") + `**⚠ ${ev.msg}**`);
        }
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") setBubble(a, raw + `\n\n**⚠ Verbindungsfehler: ${esc(e.message)}**`);
  } finally {
    if (raw.trim()) flushBubbleRender(a, raw);
    state.busy = false; state.ctrl = null;
    $("btn-stop").hidden = true; $("btn-send").disabled = false;
    if (!raw.trim()) setStatus(a, "");
    loadSessions();
    scrollToBottom();
    if (state.sid) reconcileMessageIndices(state.sid);
  }
}

/* ============================== TTSForFree · Chat-Bubbles ============== */
function t4fChatBox(wrap) {
  if (!wrap) return null;
  let box = wrap.querySelector(".bubble > .t4f-chat-status");
  if (!box) {
    box = document.createElement("div");
    box.className = "t4f-chat-status";
    const bubble = wrap.querySelector(".bubble");
    if (!bubble) return null;
    bubble.appendChild(box);
  }
  return box;
}

function t4fChatDownload(wrap, url, jobId) {
  if (!wrap || !url) return;
  let link = wrap.querySelector(".bft .dlbtn");
  if (!link) {
    link = document.createElement("a");
    link.className = "dlbtn";
    link.target = "_blank";
    link.rel = "noopener";
    const footer = wrap.querySelector(".bft");
    if (!footer) return;
    footer.appendChild(link);
  }
  link.href = url;
  link.download = "nackedee-tts-" + (jobId || "audio") + ".mp3";
  link.textContent = "⬇ Audio";
  link.title = "TTSForFree-Audio herunterladen";
}

function t4fChatRender(wrap, job, info) {
  info = info || {};
  const box = t4fChatBox(wrap);
  if (!box || !wrap) return;
  const kind = info.state || (job && job.state) || "pending";
  box.className = "t4f-chat-status " +
    (kind === "success" ? "ok" : kind === "error" ? "err" : "wait");
  const jobId = (job && job.id !== undefined && job.id !== null)
    ? String(job.id) : (info.jobId || "");
  const bits = [];
  if (kind === "success") bits.push("🎙 <b>Cloud-Stimme fertig</b>");
  else if (kind === "error") bits.push(info.local
    ? "🔊 <b>Sprachausgabe fehlgeschlagen</b>"
    : "🎙 <b>Cloud-Stimme fehlgeschlagen</b>");
  else if (kind === "paused") bits.push("🎙 <b>Cloud-Stimme pausiert</b>");
  else bits.push("🎙 <b>Cloud-Stimme</b>");
  if (jobId) bits.push("Job #" + esc(jobId));
  if (job && job.status) bits.push("Status: " + esc(String(job.status)));
  const message = info.message || (job && job.message) || "";
  if (message && kind !== "success") bits.push(esc(message));
  const url = (job && (job.audio_url || job.remote_audio_url)) || info.audioUrl || "";
  let html = bits.join(" · ");
  if (["pending", "waiting", "creating"].includes(kind)) {
    html += '<div class="t4f-progress"><i></i></div>';
  }
  if (kind === "success" && url) {
    html += '<div class="t4f-chat-actions"><a class="t4f-chat-link" href="' +
      esc(url) + '" target="_blank" rel="noopener" download="nackedee-tts-' +
      esc(jobId || "audio") + '.mp3">⬇ Audio herunterladen</a></div>';
  }
  if (kind === "pending" || kind === "waiting" || kind === "creating") {
    html += '<div class="t4f-chat-actions"><button type="button" class="t4f-chat-stop" data-t4f-chat-stop="' +
      esc(jobId) + '">Polling stoppen</button></div>';
  } else if (kind === "paused") {
    html += '<div class="t4f-chat-actions"><button type="button" class="t4f-chat-retry" data-t4f-chat-retry="' +
      esc(jobId) + '">Status erneut prüfen</button></div>';
  }
  box.innerHTML = html;
  const stop = box.querySelector("[data-t4f-chat-stop]");
  if (stop) stop.onclick = () => stopChatTtsPoll(jobId, wrap);
  const retry = box.querySelector("[data-t4f-chat-retry]");
  if (retry && jobId) retry.onclick = () => startChatTtsPoll(jobId, wrap);
  if (kind === "success" && url) {
    t4fChatDownload(wrap, url, jobId);
    if (info.autoPlay && state.voiceOn) playAudio(wrap, url);
    else ensurePlayBtn(wrap, url);
  }
}

function startChatTtsPoll(jobId, wrap, options) {
  options = options || {};
  if (!T4F || !t4fApi || !jobId) return;
  const id = String(jobId);
  const existing = chatTtsPollers.get(id);
  if (existing && existing.poll && existing.poll.isRunning()) {
    if (wrap) existing.wrap = wrap;
    return;
  }
  if (existing && existing.poll) {
    try { existing.poll.stop(); } catch (_) {}
  }
  const timeoutSeconds = Math.max(60, Number(
    (state.cfg && state.cfg.ttsforfree_poll_timeout_sec) ||
    (t4f.server && t4f.server.poll_timeout_sec) || 600
  ));
  const entry = { poll: null, wrap: wrap || null, autoPlay: options.autoPlay !== false };
  const controller = new T4F.PollController({
    api: t4fApi,
    jobId: id,
    intervalMs: 5000,
    timeoutMs: timeoutSeconds * 1000,
    onUpdate: job => {
      if (!job) return;
      const target = entry.wrap;
      if (target && target.isConnected) {
        t4fChatRender(target, { ...job, id: job.id || id }, {
          state: job.state || "pending",
          autoPlay: false,
        });
      }
    },
    onSuccess: job => {
      chatTtsPollers.delete(id);
      const target = entry.wrap;
      if (target && target.isConnected) {
        t4fChatRender(target, { ...job, id: job.id || id }, {
          state: "success",
          autoPlay: entry.autoPlay,
          message: "Fertig – Audio kann abgespielt werden.",
        });
      }
    },
    onError: (message, job, resumable) => {
      chatTtsPollers.delete(id);
      const target = entry.wrap;
      if (target && target.isConnected) {
        t4fChatRender(target, job || { id, state: resumable ? "paused" : "error" }, {
          state: resumable ? "paused" : "error",
          message: message || "TTSForFree-Fehler",
        });
      }
    },
    onStop: () => {
      const current = chatTtsPollers.get(id);
      if (current === entry) chatTtsPollers.delete(id);
    },
  });
  entry.poll = controller;
  chatTtsPollers.set(id, entry);
  t4fChatRender(wrap, { id, state: "pending", status: "PENDING" }, {
    state: "pending",
    message: "Status wird abgefragt …",
  });
  controller.start().catch(() => {});
}

function stopChatTtsPoll(jobId, wrap) {
  const id = String(jobId || "");
  const entry = chatTtsPollers.get(id);
  if (!entry) return;
  try { entry.poll.stop(); } catch (_) {}
  chatTtsPollers.delete(id);
  const target = wrap || entry.wrap;
  if (target && target.isConnected) {
    t4fChatRender(target, { id, state: "paused", status: "PAUSED" }, {
      state: "paused",
      message: "Polling gestoppt. Der Auftrag läuft eventuell weiter – Status erneut prüfen.",
    });
  }
}

function stopChatTtsPollers() {
  for (const entry of chatTtsPollers.values()) {
    try { entry.poll.stop(); } catch (_) {}
  }
  chatTtsPollers.clear();
}

function t4fChatNote(wrap, text, isError) {
  if (!wrap || !text) return;
  const footer = wrap.querySelector(".bft");
  if (!footer) return;
  const note = document.createElement("div");
  note.className = "mini-file";
  note.style.color = isError ? "#ffb9c4" : "";
  note.textContent = (isError ? "⚠ " : "ℹ ") + text;
  footer.appendChild(note);
}

function t4fChatFromMessage(wrap, message) {
  if (!wrap || !message) return;
  if (message.tts_job) {
    const jobId = String(message.tts_job);
    if (message.audio) {
      t4fChatRender(wrap, {
        id: jobId, state: "success", status: message.tts_status || "SUCCESS",
        audio_url: message.audio,
      }, { state: "success", autoPlay: false });
    } else if (message.tts_status === "ERROR") {
      t4fChatRender(wrap, { id: jobId, state: "error", status: "ERROR" }, {
        state: "error",
        message: message.tts_error || "TTSForFree meldet einen Fehler.",
      });
    } else {
      startChatTtsPoll(jobId, wrap, { autoPlay: false });
    }
  } else if (message.tts_error) {
    t4fChatRender(wrap, { state: "error", status: "ERROR" }, {
      state: "error", message: message.tts_error,
      local: message.tts_provider !== "ttsforfree",
    });
  }
  if (message.tts_warning) t4fChatNote(wrap, message.tts_warning, false);
}

/* ============================== Audio (global: nur EINE Stimme) ============== */
const audioState = { au: null, url: null, wrap: null, btn: null };

function stopAudio() {
  const s = audioState;
  if (s.au) {
    try { s.au.pause(); s.au.currentTime = 0; } catch {}
    s.au.onended = s.au.onerror = null;
  }
  if (s.btn) setPlayBtn(s.btn, false);
  audioState.au = null; audioState.url = null; audioState.wrap = null; audioState.btn = null;
}

function setPlayBtn(btn, playing) {
  if (!btn) return;
  btn.classList.toggle("playing", !!playing);
  btn.textContent = playing ? "⏹ Stoppen (spricht …)" : "🔇 Erneut anhören";
}

function ensurePlayBtn(wrap, url) {
  let b = wrap.querySelector(".playbtn");
  if (!b) {
    b = document.createElement("button");
    b.className = "playbtn";
    b.textContent = "🔇 Erneut anhören";
    wrap.querySelector(".bft").appendChild(b);
  }
  b.dataset.audio = url;
  wrap._audioUrl = url;
  b.onclick = () => playAudio(wrap, url);
  return b;
}

function playAudio(wrap, url) {
  const s = audioState;
  // Gleiche Datei in derselben Bubble läuft bereits? → Toggle: stoppen
  if (s.au && s.url === url && s.wrap === wrap && !s.au.paused) { stopAudio(); return; }
  stopAudio();                       // niemals zwei Stimmen gleichzeitig
  const b = ensurePlayBtn(wrap, url);
  const au = new Audio(url);
  audioState.au = au; audioState.url = url; audioState.wrap = wrap; audioState.btn = b;
  setPlayBtn(b, true);
  const finish = () => {
    if (audioState.au === au) { setPlayBtn(b, false); audioState.au = null; audioState.url = null; audioState.wrap = null; audioState.btn = null; }
  };
  au.onended = finish;
  au.onerror = finish;
  try { au.currentTime = 0; } catch {}
  const p = au.play();
  if (p && p.catch) p.catch(() => {
    // Autoplay blockiert → Button zum manuellen Abspielen umlabeln
    if (audioState.au === au) {
      setPlayBtn(b, false);
      b.textContent = "🔇 Klicken zum Abspielen";
      audioState.au = null; audioState.url = null; audioState.wrap = null; audioState.btn = null;
    }
  });
}

/* Markdown-Neuaufbau drosseln: Renders alle ~120 ms statt bei jedem
   Token-Delta — verhindert CPU-Spitzen (-> Ton-Stottern) beim Streaming. */
let _lastRender = 0, _renderTimer = null;
function scheduleBubbleRender(wrap, text) {
  const now = performance.now();
  if (now - _lastRender >= 120) { _lastRender = now; setBubble(wrap, text); return; }
  if (!_renderTimer) _renderTimer = setTimeout(() => {
    _renderTimer = null; _lastRender = performance.now(); setBubble(wrap, text);
  }, 120);
}
function flushBubbleRender(wrap, text) {
  if (_renderTimer) { clearTimeout(_renderTimer); _renderTimer = null; }
  setBubble(wrap, text);
}

/* ============================== Nachrichten-Menü ============================== */
const msgTtsPending = new Set();
let msgMenuEl = null, msgMenuWrap = null, msgMenuTrigger = null;

async function msgPost(path, payload) {
  const r = await fetch(path, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await r.json(); } catch (_) {}
  if (!r.ok || !data || data.ok === false) {
    throw new Error((data && data.error) || ("Serverfehler " + r.status));
  }
  return data;
}

function msgMenuItem(act, icon, label, disabled, danger) {
  return `<button type="button" class="msg-menu-item${danger ? " danger" : ""}" role="menuitem"` +
    ` data-act="${act}"${disabled ? " disabled" : ""}>` +
    `<svg class="ic sm" aria-hidden="true"><use href="#i-${icon}"/></svg>` +
    `<span>${esc(label)}</span></button>`;
}

function msgMenuEnsure() {
  if (msgMenuEl) return msgMenuEl;
  msgMenuEl = document.createElement("div");
  msgMenuEl.id = "msg-menu";
  msgMenuEl.className = "msg-menu";
  msgMenuEl.setAttribute("role", "menu");
  msgMenuEl.setAttribute("aria-label", "Nachrichtenaktionen");
  msgMenuEl.hidden = true;
  msgMenuEl.addEventListener("click", e => {
    const btn = e.target.closest(".msg-menu-item");
    if (!btn || btn.disabled) return;
    const wrap = msgMenuWrap, trigger = msgMenuTrigger;
    if (!wrap) return;
    closeMsgMenu(false);
    msgMenuAction(btn.dataset.act, wrap, trigger);
  });
  msgMenuEl.addEventListener("keydown", e => {
    const items = [...msgMenuEl.querySelectorAll(".msg-menu-item:not([disabled])")];
    if (e.key === "Tab") { closeMsgMenu(false); return; }
    if (!items.length) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const cur = items.indexOf(document.activeElement);
    let next = 0;
    if (e.key === "ArrowDown") next = cur < 0 ? 0 : (cur + 1) % items.length;
    else if (e.key === "ArrowUp") next = cur <= 0 ? items.length - 1 : cur - 1;
    else if (e.key === "End") next = items.length - 1;
    items[next].focus();
  });
  document.body.appendChild(msgMenuEl);
  return msgMenuEl;
}

function closeMsgMenu(restoreFocus) {
  const trigger = msgMenuTrigger;
  if (msgMenuEl && !msgMenuEl.hidden) {
    msgMenuEl.hidden = true;
    msgMenuEl.innerHTML = "";
  }
  document.querySelectorAll(".msg-menu-btn[aria-expanded='true']")
    .forEach(b => b.setAttribute("aria-expanded", "false"));
  msgMenuWrap = null;
  msgMenuTrigger = null;
  if (restoreFocus && trigger && trigger.isConnected) {
    try { trigger.focus({ preventScroll: true }); } catch (_) { trigger.focus(); }
  }
}

function positionMsgMenu(trigger, menu) {
  const r = trigger.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const mw = menu.offsetWidth || 220;
  const mh = menu.offsetHeight || 200;
  const pad = 8;
  let left = r.right - mw;
  if (left < pad) left = pad;
  if (left + mw > vw - pad) left = Math.max(pad, vw - pad - mw);
  let top = r.bottom + 6;
  if (top + mh > vh - pad) {
    const above = r.top - mh - 6;
    top = above >= pad ? above : Math.max(pad, vh - pad - mh);
  }
  menu.style.left = Math.round(left) + "px";
  menu.style.top = Math.round(top) + "px";
}

function openMsgMenu(wrap, trigger) {
  if (!wrap || !trigger) return;
  if (msgMenuWrap === wrap && msgMenuEl && !msgMenuEl.hidden) {
    closeMsgMenu(true);
    return;
  }
  closeMsgMenu(false);
  const menu = msgMenuEnsure();
  const idx = wrap._idx;
  const ready = Number.isInteger(idx) && !!state.sid;
  const busy = !!state.busy;
  const text = String(wrap._text || "");
  const key = (state.sid || "") + ":" + idx;
  const pending = msgTtsPending.has(key);
  const playing = !!(audioState.wrap === wrap && audioState.au && !audioState.au.paused);
  const canListen = !!(wrap._audioUrl || text.trim());
  const parts = [];
  parts.push(msgMenuItem("edit", "edit", "Bearbeiten", busy || !ready, false));
  parts.push(msgMenuItem("branch", "branch", "Neue Unterhaltung ab hier", busy || !ready, false));
  parts.push(msgMenuItem("listen", playing ? "stop" : "vol",
    pending ? "Stimme wird erzeugt …" : (playing ? "Wiedergabe stoppen" : "Anhören"),
    pending || !canListen || !ready, false));
  parts.push(msgMenuItem("copy", "copy", "Kopieren", !text.trim(), false));
  parts.push('<div class="msg-menu-sep" role="separator"></div>');
  parts.push(msgMenuItem("delete", "trash", "Löschen", busy || !ready, true));
  menu.innerHTML = parts.join("");
  menu.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  msgMenuWrap = wrap;
  msgMenuTrigger = trigger;
  positionMsgMenu(trigger, menu);
  const first = menu.querySelector(".msg-menu-item:not([disabled])");
  if (first) {
    try { first.focus({ preventScroll: true }); } catch (_) { first.focus(); }
  }
}

function msgMenuAction(act, wrap, trigger) {
  if (act === "edit") startEditMessage(wrap);
  else if (act === "branch") branchFromMessage(wrap);
  else if (act === "listen") listenToMessage(wrap);
  else if (act === "copy") copyMessageText(wrap);
  else if (act === "delete") deleteMessage(wrap);
}

function renderMessageFromData(wrap, msg) {
  if (!wrap || !msg) return;
  const role = wrap.classList.contains("user") ? "user" : "assistant";
  if (audioState.wrap === wrap) stopAudio();
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.innerHTML = '<div class="bdy"></div><div class="bft"></div>';
  const old = wrap.querySelector(".bubble");
  if (old) old.replaceWith(bubble); else wrap.appendChild(bubble);
  wrap.classList.remove("editing");
  wrap._text = String(msg.text ?? "");
  wrap._audioUrl = null;
  const keepImgs = Array.isArray(wrap._images) ? wrap._images.slice() : [];
  const msgImgs = Array.isArray(msg.images) ? msg.images : [];
  wrap._images = msgImgs.length ? msgImgs.slice() : keepImgs;
  wrap.querySelector(".bdy").innerHTML = renderMD(wrap._text);
  appendBubbleImages(wrap, wrap._images, role === "assistant" ? "thumb gen" : "thumb");
  if (msg.audio) {
    wrap._audioUrl = msg.audio;
    ensurePlayBtn(wrap, msg.audio);
  }
  if (role === "assistant") t4fChatFromMessage(wrap, msg);
}

function startEditMessage(wrap) {
  if (!wrap || wrap.classList.contains("editing")) return;
  if (state.busy) { showToast("Bitte warten, bis die Antwort fertig ist."); return; }
  if (!state.sid || !Number.isInteger(wrap._idx)) {
    showToast("Bearbeiten ist gerade nicht möglich.");
    return;
  }
  const bubble = wrap.querySelector(".bubble");
  if (!bubble) return;
  if (audioState.wrap === wrap) stopAudio();
  const original = String(wrap._text ?? "");
  const form = document.createElement("form");
  form.className = "msg-edit";
  form.innerHTML = `<textarea class="msg-edit-input" rows="3" aria-label="Nachricht bearbeiten"></textarea>
    <div class="msg-edit-err" role="alert"></div>
    <div class="msg-edit-actions">
      <span class="msg-edit-hint">Enter speichert · Shift+Enter neue Zeile · Esc bricht ab</span>
      <button class="msg-edit-cancel" type="button">Abbrechen</button>
      <button class="msg-edit-save" type="submit">Speichern</button>
    </div>`;
  const ta = form.querySelector(".msg-edit-input");
  const err = form.querySelector(".msg-edit-err");
  const saveBtn = form.querySelector(".msg-edit-save");
  const cancelBtn = form.querySelector(".msg-edit-cancel");
  ta.value = original;
  wrap.classList.add("editing");
  bubble.appendChild(form);
  let saving = false, closed = false;
  const autosize = () => {
    ta.style.height = "auto";
    const limit = Math.max(120, Math.round((window.innerHeight || 800) * 0.42));
    ta.style.height = Math.max(74, Math.min(ta.scrollHeight, limit)) + "px";
  };
  autosize();
  ta.focus();
  try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (_) {}
  ta.addEventListener("input", autosize);
  const refocusTrigger = () => {
    const btn = wrap.querySelector(".msg-menu-btn");
    if (btn) { try { btn.focus({ preventScroll: true }); } catch (_) { btn.focus(); } }
  };
  const cancel = restore => {
    if (saving || closed) return;
    closed = true;
    form.remove();
    wrap.classList.remove("editing");
    if (restore) refocusTrigger();
  };
  ta.addEventListener("keydown", e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel(true);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!saving) form.requestSubmit();
    }
  });
  cancelBtn.onclick = () => cancel(true);
  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (saving || closed) return;
    const value = ta.value;
    if (!value.trim()) {
      err.textContent = "Die Nachricht darf nicht leer sein.";
      err.style.display = "block";
      ta.focus();
      return;
    }
    if (value.trim() === original.trim()) { cancel(true); return; }
    saving = true;
    err.style.display = "none";
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    ta.readOnly = true;
    saveBtn.textContent = "Speichert …";
    const sid = state.sid, idx = wrap._idx;
    try {
      const d = await msgPost("/api/session/message/edit", { id: sid, index: idx, text: value });
      saving = false;
      if (closed) return;
      if (state.sid !== sid || !wrap.isConnected) { closed = true; form.remove(); wrap.classList.remove("editing"); return; }
      closed = true;
      renderMessageFromData(wrap, d.message || {
        role: wrap.classList.contains("user") ? "user" : "assistant",
        text: value,
        images: wrap._images || [],
      });
      if (d.title) { state.title = d.title; $("top-title").textContent = d.title; }
      loadSessions();
      showToast("Nachricht gespeichert.");
      refocusTrigger();
    } catch (ex) {
      saving = false;
      if (closed) return;
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
      ta.readOnly = false;
      saveBtn.textContent = "Speichern";
      err.textContent = "Speichern fehlgeschlagen: " + (ex && ex.message ? ex.message : ex);
      err.style.display = "block";
      ta.focus();
    }
  });
}

async function copyToClipboard(text) {
  const value = String(text ?? "");
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(value); return true; } catch (_) {}
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (_) { return false; }
}

function copyMessageText(wrap) {
  const text = String(wrap && wrap._text != null ? wrap._text : "");
  if (!text.trim()) { showToast("Diese Nachricht enthält keinen Text."); return; }
  copyToClipboard(text).then(ok => {
    showToast(ok ? "Nachricht kopiert." : "Kopieren hat nicht geklappt.");
  });
}

async function branchFromMessage(wrap) {
  if (state.busy) { showToast("Bitte warten, bis die Antwort fertig ist."); return; }
  if (!state.sid || !Number.isInteger(wrap._idx)) return;
  const sid = state.sid, idx = wrap._idx;
  try {
    const d = await msgPost("/api/session/message/branch", { id: sid, index: idx });
    if (!d.session || !d.session.id) throw new Error("Keine neue Unterhaltung erhalten.");
    if (state.sid !== sid) return;
    await loadSession(d.session.id);
    const inp = $("input");
    if (inp) inp.focus();
    showToast("Neue Unterhaltung ab hier gestartet.");
  } catch (e) {
    showToast("Neue Unterhaltung fehlgeschlagen: " + (e && e.message ? e.message : e));
  }
}

async function listenToMessage(wrap) {
  if (!wrap) return;
  const existing = wrap._audioUrl;
  if (existing) { playAudio(wrap, existing); return; }
  if (!state.sid || !Number.isInteger(wrap._idx)) return;
  const sid = state.sid, idx = wrap._idx;
  const key = sid + ":" + idx;
  if (msgTtsPending.has(key)) return;
  if (!String(wrap._text || "").trim()) {
    showToast("Kein vorlesbarer Text in dieser Nachricht.");
    return;
  }
  msgTtsPending.add(key);
  showToast("Stimme wird erzeugt …");
  try {
    const d = await msgPost("/api/session/message/tts", { id: sid, index: idx });
    if (state.sid !== sid || !wrap.isConnected) return;
    if (!d.audio) throw new Error("Keine Audiodatei erhalten.");
    wrap._audioUrl = d.audio;
    playAudio(wrap, d.audio);
  } catch (e) {
    showToast("Anhören fehlgeschlagen: " + (e && e.message ? e.message : e));
  } finally {
    msgTtsPending.delete(key);
  }
}

async function deleteMessage(wrap) {
  if (state.busy) { showToast("Bitte warten, bis die Antwort fertig ist."); return; }
  if (!state.sid || !Number.isInteger(wrap._idx)) return;
  const kind = wrap.classList.contains("user") ? "Nutzer-Nachricht" : "Antwort";
  if (!confirm("Diese " + kind + " wirklich löschen?")) return;
  const sid = state.sid, idx = wrap._idx;
  try {
    const d = await msgPost("/api/session/message/delete", { id: sid, index: idx });
    if (state.sid !== sid) return;
    await loadSession(sid);
    if (d.title) $("top-title").textContent = d.title;
    showToast("Nachricht gelöscht.");
  } catch (e) {
    showToast("Löschen fehlgeschlagen: " + (e && e.message ? e.message : e));
  }
}

async function reconcileMessageIndices(sid) {
  try {
    const d = await api("/api/session?id=" + encodeURIComponent(sid));
    if (state.sid !== sid) return;
    const msgs = Array.isArray(d.messages) ? d.messages : [];
    const wraps = [...$("messages").querySelectorAll(".msg")];
    if (wraps.length > msgs.length) {
      const last = wraps[wraps.length - 1];
      if (last.classList.contains("assistant") && !String(last._text || "").trim()
          && !(last._images || []).length) {
        last.remove();
        wraps.pop();
      }
    }
    if (wraps.length === msgs.length) {
      wraps.forEach((w, i) => {
        w._idx = i;
        if (!String(w._text || "").trim() && msgs[i] && msgs[i].text) {
          w._text = msgs[i].text || "";
        }
      });
    }
    if (d.title) { state.title = d.title; $("top-title").textContent = d.title; }
  } catch (_) {}
}

/* ============================== Sitzungen ============================== */
async function loadSessions() {
  const d = await api("/api/sessions");
  state.sessions = d.sessions;
  const count = $("sessions-count");
  if (count) count.textContent = state.sessions.length;
  const box = $("sessions"); box.innerHTML = "";
  state.sessions.forEach(s => {
    const agent = agentById(s.agent_id);
    const agentBadge = agent
      ? `<span class="s-agent-emoji" title="Agent: ${esc(agent.name)}">${esc(agent.emoji || "🤖")}</span>`
      : "";
    const el = document.createElement("div");
    el.className = "s-item" + (s.id === state.sid ? " active" : "");
    el.innerHTML = `<span class="t" title="Klicken: laden · Doppelt: umbenennen">${agentBadge}${esc(s.title)}</span><button class="mini del" title="Löschen"><svg class="ic sm"><use href="#i-trash"/></svg></button>`;
    el.onclick = e => { if (e.target.closest(".del")) return; loadSession(s.id); };
    el.ondblclick = async ev => {
      if (ev.target.closest(".del")) return;
      const t = prompt("Neuer Titel:", s.title); if (!t) return;
      await api("/api/session/rename", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ id: s.id, title: t }) });
      loadSessions(); if (s.id === state.sid) $("top-title").textContent = t;
    };
    el.querySelector(".del").onclick = async ev => {
      ev.stopPropagation();
      if (!confirm("Unterhaltung „" + s.title + "“ wirklich löschen?")) return;
      await api("/api/session/delete", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ id: s.id }) });
      if (s.id === state.sid) { stopChatTtsPollers(); state.sid = null; $("messages").innerHTML = ""; $("top-title").textContent = "Neue Unterhaltung"; }
      loadSessions();
    };
    box.appendChild(el);
  });
}

async function loadSession(id) {
  stopChatTtsPollers();
  stopAudio();
  closeMsgMenu();
  const d = await api("/api/session?id=" + encodeURIComponent(id));
  state.sid = id; state.title = d.title || "Neue Unterhaltung";
  $("top-title").textContent = d.title || id;
  setActiveAgent(d.agent_id || null, { silent: true, sync: false });
  const box = $("messages"); box.innerHTML = "";
  (d.messages || []).forEach((m, i) => {
    const w = addBubble(m.role === "assistant" ? "assistant" : "user", { index: i });
    setBubble(w, m.text || "");
    appendBubbleImages(w, m.images || [],
      m.role === "assistant" ? "thumb gen" : "thumb");
    if (m.audio) ensurePlayBtn(w, m.audio);
    if (m.role === "assistant") t4fChatFromMessage(w, m);
  });
  loadSessions(); scrollToBottom(); closeMobileSidebar();
}

async function newSession() {
  stopChatTtsPollers();
  stopAudio();
  closeMsgMenu();
  const d = await api("/api/session/new", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ agent_id: state.agentId }),
  });
  state.sid = d.session.id; state.title = d.session.title;
  $("top-title").textContent = d.session.title;
  setActiveAgent(d.session.agent_id || null, { silent: true, sync: false });
  $("messages").innerHTML = ""; loadSessions(); closeMobileSidebar();
}

/* ============================== Notizen ============================== */
async function loadNotes() {
  const d = await api("/api/notes");
  state.notes = d.notes;
  const count = $("notes-count");
  if (count) count.textContent = state.notes.length;
  const box = $("notes"); box.innerHTML = "";
  if (!state.notes.length) { box.innerHTML = '<div class="s-empty">Noch keine Notizen. Die KI kann Dateien über [[SCHREIBE]] ablegen.</div>'; return; }
  state.notes.forEach(n => {
    const el = document.createElement("div");
    el.className = "s-item file";
    el.innerHTML = `<span class="t"><svg class="ic sm"><use href="#i-file"/></svg><span class="nm">${esc(n.name)}</span></span>
      <button class="mini ren" title="Umbenennen/Verschieben"><svg class="ic sm"><use href="#i-edit"/></svg></button>
      <button class="mini del" title="Löschen"><svg class="ic sm"><use href="#i-trash"/></svg></button>`;
    el.onclick = e => {
      if (e.target.closest(".del") || e.target.closest(".ren")) return;
      window.open("/api/notes/download?name=" + encodeURIComponent(n.name));
    };
    el.querySelector(".ren").onclick = async ev2 => {
      ev2.stopPropagation();
      const neu = prompt("Neuer Name oder Unterordner (beispielweise: ordner/neu.txt):", n.name);
      if (!neu || !neu.trim() || neu.trim() === n.name) return;
      try {
        const d = await api("/api/files/move", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ from: n.name, to: neu.trim() }) });
        if (d && d.ok === false) alert("⚠ Verschieben fehlgeschlagen:\n" + (d.error || "(unbekannter Fehler)"));
      } catch (e) { alert("⚠ Verschieben fehlgeschlagen:\n" + e.message); }
      loadNotes();
    };
    el.querySelector(".del").onclick = async ev2 => {
      ev2.stopPropagation();
      if (!confirm("Notiz „" + n.name + "“ löschen?")) return;
      await api("/api/notes/delete", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ name: n.name }) });
      loadNotes();
    };
    el.title = n.bytes + " Bytes · " + n.mtime;
    box.appendChild(el);
  });
}

/* ============================== Agenten ============================== */
function agentsList() {
  const list = state.cfg && state.cfg.agents;
  return Array.isArray(list) ? list : [];
}

function agentById(id) {
  const wanted = String(id || "");
  return wanted ? agentsList().find(a => a && a.id === wanted) || null : null;
}

function activeAgent() {
  return agentById(state.agentId);
}

function rememberActiveAgent(id) {
  try {
    if (id) localStorage.setItem(AGENT_ACTIVE_KEY, id);
    else localStorage.removeItem(AGENT_ACTIVE_KEY);
  } catch {}
}

function setActiveAgent(id, opts = {}) {
  const agent = agentById(id);
  state.agentId = agent ? agent.id : null;
  rememberActiveAgent(state.agentId);
  renderAgents();
  updateAgentUI();
  if (state.sid && !state.busy && opts.sync !== false) {
    api("/api/session/agent", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ id: state.sid, agent_id: state.agentId }),
    }).catch(() => {});
  }
  if (!opts.silent) {
    showToast(agent ? `Agent „${agent.name}“ ist aktiv` : "Agent abgewählt");
  }
}

function inputPlaceholder(agent) {
  const short = window.matchMedia("(max-width: 640px)").matches;
  if (short) return agent ? `An ${agent.name} …` : "Nachricht …";
  return agent
    ? `Nachricht an ${agent.name} …`
    : "Nachricht an Nacke*Dei …";
}

function updateAgentUI() {
  const agent = activeAgent();
  const badge = $("top-agent");
  if (badge) {
    badge.hidden = !agent;
    if (agent) {
      $("top-agent-emoji").textContent = agent.emoji || "🤖";
      $("top-agent-name").textContent = agent.name;
      badge.title = `Agent „${agent.name}“ ist aktiv – klicken zum Abwählen`;
    }
  }
  const input = $("input");
  if (input) input.placeholder = inputPlaceholder(agent);
}

function agentSubline(agent) {
  const bits = [];
  if (Array.isArray(agent.mcp) && agent.mcp.length) {
    bits.push(agent.mcp.length + " MCP" + (agent.mcp.length === 1 ? "" : "s"));
  } else if (Array.isArray(agent.mcp)) {
    bits.push("ohne MCP");
  }
  const tasks = String(agent.tasks || "").replace(/\s+/g, " ").trim();
  if (tasks) bits.push(tasks.slice(0, 34) + (tasks.length > 34 ? "…" : ""));
  if (!bits.length) bits.push(agent.profile ? "Eigenes Profil" : "Standard-Profil");
  return bits.join(" · ");
}

function renderAgents() {
  const box = $("agents");
  if (!box) return;
  const agents = agentsList();
  const count = $("agents-count");
  if (count) count.textContent = agents.length;
  box.innerHTML = "";
  if (!agents.length) {
    box.innerHTML = '<div class="s-empty"><b>Noch keine Agenten.</b><br>Eigenes Profil, Aufgaben und MCPs anlegen.</div>';
    return;
  }
  agents.forEach(agent => {
    const active = agent.id === state.agentId;
    const el = document.createElement("div");
    el.className = "s-item agent" + (active ? " active" : "");
    el.dataset.agent = agent.id;
    el.innerHTML = `
      <span class="agent-avatar" aria-hidden="true">${esc(agent.emoji || "🤖")}</span>
      <span class="t">
        <span class="nm">${esc(agent.name)}</span>
        <span class="agent-sub">${esc(agentSubline(agent))}</span>
      </span>
      ${active ? '<span class="agent-live">AKTIV</span>' : ""}
      <button class="mini agent-edit" type="button" title="Agent bearbeiten"><svg class="ic sm"><use href="#i-edit"/></svg></button>
      <button class="mini del" type="button" title="Agent löschen"><svg class="ic sm"><use href="#i-trash"/></svg></button>`;
    el.onclick = e => {
      if (e.target.closest(".agent-edit") || e.target.closest(".del")) return;
      setActiveAgent(active ? null : agent.id);
    };
    el.querySelector(".agent-edit").onclick = e => {
      e.stopPropagation();
      openAgentModal(agent);
    };
    el.querySelector(".del").onclick = e => {
      e.stopPropagation();
      deleteAgent(agent);
    };
    box.appendChild(el);
  });
}

function renderAgentMcpList(selected) {
  const box = $("agent-mcp-list");
  if (!box) return;
  const servers = (state.cfg && Array.isArray(state.cfg.mcp_servers))
    ? state.cfg.mcp_servers : [];
  if (!servers.length) {
    box.innerHTML = `<div class="agent-mcp-empty"><span>Noch keine MCP-Server konfiguriert. Richte zuerst Server unter Einstellungen → Dateien &amp; MCP ein.</span><button id="agent-open-mcp" class="btn-ghost" type="button">MCPs einrichten</button></div>`;
    const open = $("agent-open-mcp");
    if (open) open.onclick = () => { closeAgentModal(); openSettingsAt("sec-files"); };
    return;
  }
  const chosen = new Set(selected == null
    ? servers.filter(s => s.enabled !== false).map(s => s.name)
    : (selected || []));
  box.innerHTML = servers.map(server => {
    const enabled = server.enabled !== false;
    const checked = enabled && chosen.has(server.name);
    const transport = server.url ? "HTTP" : "stdio";
    return `<label class="agent-mcp-item${enabled ? "" : " off"}">
      <input type="checkbox" value="${esc(server.name)}" ${checked ? "checked" : ""} ${enabled ? "" : "disabled"}>
      <span class="agent-mcp-name">${esc(server.name)}</span>
      <small>${esc(transport)} · ${enabled ? "aktiv" : "deaktiviert"}</small>
    </label>`;
  }).join("");
}

function openAgentModal(agent = null) {
  $("agent-id").value = agent ? agent.id : "";
  $("agent-modal-title").textContent = agent ? "Agent bearbeiten" : "Agent anlegen";
  $("agent-name").value = agent ? agent.name : "";
  $("agent-emoji").value = agent ? (agent.emoji || "🤖") : "🤖";
  $("agent-profile").value = agent ? (agent.profile || "") : "";
  $("agent-tasks").value = agent ? (agent.tasks || "") : "";
  $("agent-keep-persona").checked = agent ? !!agent.keep_persona : false;
  renderAgentMcpList(agent ? (Array.isArray(agent.mcp) ? agent.mcp : null) : null);
  $("agent-modal").classList.remove("hidden");
  setTimeout(() => $("agent-name").focus(), 60);
}

function closeAgentModal() {
  $("agent-modal").classList.add("hidden");
}

async function saveAgent() {
  const name = $("agent-name").value.trim();
  if (!name) {
    alert("Bitte einen Namen für den Agenten eingeben.");
    $("agent-name").focus();
    return;
  }
  const id = $("agent-id").value.trim();
  const existing = id ? agentById(id) : null;
  const mcp = [...document.querySelectorAll("#agent-mcp-list input[type=checkbox]")]
    .filter(input => input.checked && !input.disabled)
    .map(input => input.value);
  const fallbackId = "agent-" + (crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Date.now().toString(36));
  const agent = {
    id: existing ? existing.id : fallbackId,
    name,
    emoji: $("agent-emoji").value.trim() || "🤖",
    profile: $("agent-profile").value.trim(),
    tasks: $("agent-tasks").value.trim(),
    keep_persona: $("agent-keep-persona").checked,
    mcp,
    created: existing ? existing.created : new Date().toISOString(),
  };
  const agents = existing
    ? agentsList().map(item => item.id === existing.id ? agent : item)
    : [...agentsList(), agent];
  try {
    const data = await api("/api/agents", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ agents }),
    });
    state.cfg = { ...(state.cfg || {}), agents: data.agents || agents };
    closeAgentModal();
    renderAgents();
    updateAgentUI();
    showToast(existing ? `Agent „${agent.name}“ gespeichert` : `Agent „${agent.name}“ angelegt`);
  } catch (error) {
    alert("Agent speichern fehlgeschlagen:\n" + error.message);
  }
}

async function deleteAgent(agent) {
  if (!confirm(`Agent „${agent.name}“ wirklich löschen?`)) return;
  const agents = agentsList().filter(item => item.id !== agent.id);
  try {
    const data = await api("/api/agents", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ agents }),
    });
    state.cfg = { ...(state.cfg || {}), agents: data.agents || agents };
    if (state.agentId === agent.id) {
      state.agentId = null;
      rememberActiveAgent(null);
      if (state.sid) {
        api("/api/session/agent", {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({ id: state.sid, agent_id: null }),
        }).catch(() => {});
      }
    }
    renderAgents();
    updateAgentUI();
    showToast(`Agent „${agent.name}“ gelöscht`);
  } catch (error) {
    alert("Agent löschen fehlgeschlagen:\n" + error.message);
  }
}

/* ---------- Sidebar-Kategorien merken ---------- */
function initSidebarCats() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SIDEBAR_CATS_KEY) || "{}"); } catch {}
  document.querySelectorAll("#sidebar details.s-cat").forEach(cat => {
    if (typeof saved[cat.id] === "boolean") cat.open = saved[cat.id];
    cat.addEventListener("toggle", () => {
      saved[cat.id] = cat.open;
      try { localStorage.setItem(SIDEBAR_CATS_KEY, JSON.stringify(saved)); } catch {}
    });
  });
}

/* ============================== TTSForFree UI ============================== */
function t4fErr(error) {
  return (error && (error.message || error.error)) || String(error || "Unbekannter Fehler");
}

function t4fLanguageIsGerman(code) {
  return String(code || "").toLowerCase().startsWith("de");
}

function t4fPickGermanLanguage() {
  const codes = (t4f.languages || []).map(x => x.code).filter(Boolean);
  return codes.find(c => String(c).toLowerCase() === "de-de") ||
    codes.find(c => String(c).toLowerCase().startsWith("de")) || "";
}

function t4fSetStatus(kind, html) {
  const el = $("t4f-status");
  if (!el) return;
  el.className = "t4f-box" + (kind ? " " + kind : "");
  el.innerHTML = html;
}

function t4fStatusRetry(kind, fn) {
  const el = $("t4f-status");
  if (!el) return;
  const btn = el.querySelector(`[data-t4f-retry="${kind}"]`);
  if (btn) btn.onclick = fn;
}

function t4fSetControlsEnabled(enabled) {
  ["set-t4f-lang", "set-t4f-type", "set-t4f-voice", "t4f-recommend", "t4f-preview"].forEach(id => {
    const el = $(id);
    if (el) el.disabled = !enabled;
  });
  if (!enabled) {
    const g = $("t4f-generate");
    if (g) g.disabled = true;
  } else {
    t4fUpdateCost();
  }
}

function t4fVoiceCredits(voice) {
  const value = Number(voice && voice.credits_per_character);
  return Number.isFinite(value) ? value : null;
}

function t4fVoiceOptionLabel(voice) {
  const bits = [voice.name || "Stimme"];
  if (voice.gender) bits.push(voice.gender);
  if (voice.language) bits.push(voice.language);
  const credits = t4fVoiceCredits(voice);
  if (credits !== null) bits.push(credits + " Cr/Zeichen");
  if (voice.source === "favorite") bits.push("Favorit");
  else if (voice.source === "custom") bits.push("Eigene");
  else if (voice.source === "recommended") bits.push("Empfohlen");
  return bits.join(" · ");
}

function t4fLangMatches(voice, language) {
  const code = String((voice && voice.language) || "").toLowerCase();
  const want = String(language || "").toLowerCase();
  if (!code || !want) return true;
  return code === want || code.split("-")[0] === want.split("-")[0];
}

function t4fMergeVoice(voice) {
  if (!voice || !voice.voice) return null;
  const old = t4f.map.get(voice.voice) || {};
  const merged = { ...old, ...voice };
  if (old.source && old.source !== "recommended") merged.source = old.source;
  t4f.map.set(voice.voice, merged);
  return merged;
}

function t4fRenderVoiceOptions(placeholder) {
  const sel = $("set-t4f-voice");
  if (!sel) return;
  t4f.map.clear();
  const groups = [
    ["favorites", "★ Favoriten"],
    ["custom", "✨ Eigene Stimmen"],
    ["catalog", "🌍 Katalog"],
  ];
  const seen = new Set();
  let html = `<option value="">${esc(placeholder || "Bitte Stimme wählen …")}</option>`;
  for (const [key, label] of groups) {
    const items = [];
    for (const voice of (t4f.groups[key] || [])) {
      if (!voice || !voice.voice || seen.has(voice.voice)) continue;
      if (!t4fLangMatches(voice, t4f.language)) continue;
      const merged = t4fMergeVoice(voice);
      if (!merged) continue;
      seen.add(voice.voice);
      items.push(merged);
    }
    html += `<optgroup label="${label} (${items.length})">`;
    if (!items.length) html += '<option value="" disabled>— keine passenden Stimmen —</option>';
    else items.forEach(voice => {
      html += `<option value="${esc(voice.voice)}">${esc(t4fVoiceOptionLabel(voice))}</option>`;
    });
    html += "</optgroup>";
  }
  // A live recommendation may not be part of the groups loaded so far (for
  // example when GetListVoice used a fallback language).  Keep it selectable.
  if (t4f.selected && t4f.selected.voice && !seen.has(t4f.selected.voice)) {
    const merged = t4fMergeVoice(t4f.selected);
    if (merged) {
      html += `<optgroup label="✨ Live-Empfehlung (1)"><option value="${esc(merged.voice)}">${esc(t4fVoiceOptionLabel(merged))}</option></optgroup>`;
    }
  }
  sel.innerHTML = html;
  if (t4f.selected && t4f.selected.voice && t4f.map.has(t4f.selected.voice)) {
    sel.value = t4f.selected.voice;
  }
  sel.disabled = !t4f.configured || t4f.map.size === 0;
  if (!t4f.selected) t4fRenderDetail(null);
  t4fUpdateCost();
}

function t4fRenderDetail(voice, extraHtml) {
  const box = $("t4f-detail");
  if (!box) return;
  if (!voice) {
    box.innerHTML = '<span class="t4f-warn">Noch keine Stimme ausgewählt. Die Live-Liste wird nach der Sprachwahl geladen.</span>';
    const preview = $("t4f-preview");
    if (preview) preview.disabled = true;
    return;
  }
  const tags = [];
  if (voice.gender) tags.push(`<span class="t4f-tag">${esc(voice.gender)}</span>`);
  if (voice.language) tags.push(`<span class="t4f-tag">${esc(voice.language)}</span>`);
  if (voice.accent) tags.push(`<span class="t4f-tag">${esc(voice.accent)}</span>`);
  if (voice.source) tags.push(`<span class="t4f-tag">${esc(voice.source)}</span>`);
  const credits = t4fVoiceCredits(voice);
  const cost = credits === null
    ? "Kosten: laut API nicht angegeben"
    : `<b>${credits}</b> Credits pro Zeichen`;
  let html = `<b>${esc(voice.name || "Stimme")}</b> ${tags.join(" ")}<br>${cost}`;
  if (voice.persona) html += `<br><b>Persona:</b> ${esc(voice.persona)}`;
  if (voice.use_case) html += `<br><b>Use Case:</b> ${esc(voice.use_case)}`;
  if (voice.description) html += `<br>${esc(voice.description)}`;
  if (voice.style_list) html += `<br><b>Stile:</b> ${esc(voice.style_list)}`;
  if (Array.isArray(voice.tags) && voice.tags.length) {
    html += `<br>${voice.tags.map(t => `<span class="t4f-tag">${esc(t)}</span>`).join("")}`;
  }
  if (voice.can_use === false) {
    html += '<br><span class="t4f-err">Diese Stimme ist laut API für den Account nicht nutzbar (CanUse=false).</span>';
  }
  if (extraHtml) html += `<br>${extraHtml}`;
  box.innerHTML = html;
  const preview = $("t4f-preview");
  if (preview) preview.disabled = !voice || !t4fApi;
}

function t4fSelectVoice(token, options) {
  options = options || {};
  const voice = t4f.map.get(token) || null;
  t4f.selected = voice;
  t4f.detail = voice;
  if (voice) t4f.languageDirty = false;
  const sel = $("set-t4f-voice");
  if (sel && voice) sel.value = token;
  t4fRenderDetail(voice);
  t4fUpdateCost();
  if (voice && options.fetchDetail !== false) {
    t4fLoadDetail(token).catch(() => {});
  }
}

async function t4fLoadDetail(token) {
  if (!t4fApi || !token) return;
  const current = t4f.map.get(token);
  if (!current) return;
  try {
    const data = await t4fApi.voiceDetail(token);
    const detail = data && data.voice;
    if (!detail || detail.voice !== token) return;
    const merged = { ...current, ...detail };
    t4f.map.set(token, merged);
    if (t4f.selected && t4f.selected.voice === token) {
      t4f.selected = merged;
      t4f.detail = merged;
      const extra = data.detail_fallback
        ? '<span class="t4f-warn">GetVoiceDetail nicht verfügbar – Katalogdaten werden verwendet.</span>'
        : "";
      t4fRenderDetail(merged, extra);
    }
  } catch (error) {
    if (t4f.selected && t4f.selected.voice === token) {
      t4fRenderDetail(current,
        `<span class="t4f-warn">Details nicht abrufbar: ${esc(t4fErr(error))}</span>`);
    }
  }
}

function t4fStopPreview() {
  if (t4f.preview) {
    try { t4f.preview.pause(); t4f.preview.currentTime = 0; } catch (_) {}
    t4f.preview = null;
  }
}

async function t4fPreviewVoice() {
  const voice = t4f.selected;
  if (!voice) {
    t4fRenderDetail(null, '<span class="t4f-warn">Bitte zuerst eine Stimme auswählen.</span>');
    return;
  }
  let url = voice.review_audio;
  if (!url && t4fApi) {
    try {
      const data = await t4fApi.voiceDetail(voice.voice);
      if (data && data.voice && data.voice.review_audio) {
        url = data.voice.review_audio;
        const merged = { ...voice, ...data.voice };
        t4f.map.set(voice.voice, merged);
        t4f.selected = merged;
      }
    } catch (_) {}
  }
  if (!url) {
    t4fRenderDetail(voice, '<span class="t4f-warn">Keine ReviewAudio-Vorschau vorhanden.</span>');
    return;
  }
  t4fStopPreview();
  const audio = new Audio(url);
  t4f.preview = audio;
  audio.onended = () => { if (t4f.preview === audio) t4f.preview = null; };
  audio.onerror = () => {
    if (t4f.preview === audio) t4f.preview = null;
    t4fRenderDetail(voice, '<span class="t4f-err">Vorschau konnte nicht abgespielt werden.</span>');
  };
  try {
    await audio.play();
    t4fRenderDetail(voice, '<span class="t4f-tag">Vorschau läuft …</span>');
  } catch (_) {
    t4fRenderDetail(voice, '<span class="t4f-warn">Vorschau blockiert – bitte erneut auf ▶ klicken.</span>');
  }
}

function t4fTextValue() {
  return String(($("t4f-text") && $("t4f-text").value) || "").trim();
}

function t4fCanGenerate() {
  if (!t4fApi || !t4f.configured || t4f.busy) return false;
  if (!t4f.selected || t4f.selected.can_use === false) return false;
  if (t4f.poll && t4f.poll.isRunning()) return false;
  const text = t4fTextValue();
  if (!text) return false;
  const max = Number(t4f.max && t4f.max.max_length || 0);
  if (max > 0 && text.length > max) return false;
  const remaining = t4f.max && t4f.max.remaining_characters;
  if (remaining !== null && remaining !== undefined && Number(remaining) > 0 &&
      text.length > Number(remaining)) return false;
  return true;
}

function t4fUpdateCost() {
  const meta = $("t4f-meta");
  if (!meta) return;
  const text = t4fTextValue();
  const length = text.length;
  const max = Number(t4f.max && t4f.max.max_length || 0);
  const remaining = t4f.max ? t4f.max.remaining_characters : null;
  const credits = t4fVoiceCredits(t4f.selected);
  const cost = T4F && credits !== null ? T4F.computeCredits(text, credits) : null;
  const parts = [];
  if (length) parts.push(`Text: <b>${length}</b> Zeichen`);
  if (max > 0) parts.push(`Max.: <b>${max}</b>`);
  else if (t4f.maxError) parts.push(`Max.: <span class="t4f-err">${esc(t4f.maxError)}</span>`);
  else parts.push("Max.: unbekannt");
  if (remaining !== null && remaining !== undefined) {
    parts.push(`Kontingent: <b>${esc(String(remaining))}</b>`);
  }
  if (credits !== null) {
    parts.push(`Kosten: <b>${cost !== null ? cost.toFixed(2) : "—"}</b> Credits (${credits} / Zeichen)`);
  } else {
    parts.push("Kosten: laut API nicht angegeben");
  }
  let cls = "t4f-meta";
  let extra = "";
  if (!t4f.configured) {
    cls += " err";
    extra = '<br><span class="t4f-err">TTSForFree ist nicht konfiguriert.</span>';
  } else if (!t4f.selected) {
    cls += " warn";
    extra = '<br><span class="t4f-warn">Bitte eine Stimme auswählen.</span>';
  } else if (max > 0 && length > max) {
    cls += " err";
    extra = `<br><span class="t4f-err">Text zu lang: ${length} / ${max} Zeichen.</span>`;
  } else if (remaining !== null && remaining !== undefined && Number(remaining) > 0 &&
             length > Number(remaining)) {
    cls += " err";
    extra = `<br><span class="t4f-err">Kontingent reicht nicht: ${length} / ${remaining} Zeichen.</span>`;
  } else if (length && max > 0) {
    cls += " ok";
  }
  meta.className = cls;
  meta.innerHTML = parts.join(" · ") + extra;
  const generate = $("t4f-generate");
  if (generate) generate.disabled = t4f.busy || !t4fCanGenerate();
  t4fUpdateButtons();
}

function t4fRenderJob(job, info) {
  info = info || {};
  const box = $("t4f-job");
  if (!box) return;
  box.hidden = false;
  const state = info.state || (job && job.state) || "pending";
  box.className = "t4f-job " + (state === "success" ? "ok" : state === "error" ? "err" : "wait");
  const bits = [];
  if (job && job.id !== undefined && job.id !== null) {
    bits.push(`<b>Job #${esc(String(job.id))}</b>`);
  }
  if (job && job.status) bits.push(`Status: <b>${esc(job.status)}</b>`);
  if (job && job.status_id !== undefined && job.status_id !== null) {
    bits.push(`StatusId: ${esc(String(job.status_id))}`);
  }
  if (info.message) bits.push(esc(info.message));
  else if (job && job.message) bits.push(esc(job.message));
  let html = bits.join(" · ");
  if (["pending", "waiting", "creating"].includes(state)) {
    html += '<div class="t4f-progress"><i></i></div>';
  }
  if (job && job.audio_warning) {
    html += `<br><span class="t4f-warn">${esc(job.audio_warning)}</span>`;
  }
  box.innerHTML = html || "…";
  const jobIdInput = $("t4f-jobid");
  if (jobIdInput && job && job.id !== undefined && job.id !== null) {
    jobIdInput.value = String(job.id);
  }
  t4fUpdateButtons();
}

function t4fClearAudio() {
  const audio = $("t4f-audio");
  if (audio) {
    try { audio.pause(); audio.removeAttribute("src"); audio.load(); } catch (_) {}
    audio.hidden = true;
  }
  const download = $("t4f-download");
  if (download) {
    download.hidden = true;
    download.removeAttribute("href");
  }
}

function t4fShowAudio(job) {
  const url = job && (job.audio_url || job.remote_audio_url);
  if (!url) {
    t4fRenderJob(job, { state: "error", message: "Erfolgreich, aber keine Audio-URL erhalten." });
    return;
  }
  const audio = $("t4f-audio");
  if (audio) {
    audio.hidden = false;
    audio.src = url;
    try { audio.load(); } catch (_) {}
  }
  const download = $("t4f-download");
  if (download) {
    download.hidden = false;
    download.href = url;
    download.download = "nackedee-tts-" + ((job && job.id) || "audio") + ".mp3";
  }
  t4fRenderJob(job, {
    state: "success",
    message: "Fertig – Audio kann abgespielt oder heruntergeladen werden.",
  });
}

function t4fUpdateButtons() {
  const pending = t4fPendingStore ? t4fPendingStore.get() : null;
  const polling = !!(t4f.poll && t4f.poll.isRunning());
  const generate = $("t4f-generate");
  if (generate) generate.disabled = t4f.busy || !t4fCanGenerate();
  const cancel = $("t4f-cancel");
  if (cancel) cancel.hidden = !polling;
  const retry = $("t4f-retry");
  if (retry) {
    retry.hidden = !pending || polling ||
      (pending.state === "success" && pending.audioUrl) ||
      (pending.state === "error" && pending.terminal);
  }
  const reset = $("t4f-reset");
  if (reset) reset.hidden = !pending;
}

function t4fSetBusy(busy) {
  t4f.busy = !!busy;
  ["set-t4f-lang", "set-t4f-type", "set-t4f-voice", "t4f-recommend", "t4f-preview"].forEach(id => {
    const el = $(id);
    if (el) {
      el.disabled = !!busy || !t4f.configured ||
        (id === "set-t4f-voice" && t4f.map.size === 0);
    }
  });
  t4fUpdateCost();
  t4fUpdateButtons();
}

function t4fRenderPending() {
  if (!t4fPendingStore) return;
  const pending = t4fPendingStore.get();
  if (!pending) {
    const box = $("t4f-job");
    if (box) box.hidden = true;
    const jobIdInput = $("t4f-jobid");
    if (jobIdInput) jobIdInput.value = "";
    t4fUpdateButtons();
    return;
  }
  if (pending.jobId) {
    t4f.jobId = String(pending.jobId);
    const jobIdInput = $("t4f-jobid");
    if (jobIdInput) jobIdInput.value = String(pending.jobId);
  }
  if (pending.state === "success" && pending.audioUrl) {
    t4fShowAudio({
      id: pending.jobId, state: "success", status: pending.status || "SUCCESS",
      audio_url: pending.audioUrl,
    });
  } else if (pending.state === "error" && pending.terminal) {
    t4fRenderJob({
      id: pending.jobId, state: "error", status: pending.status || "ERROR",
      message: pending.error || "",
    }, { state: "error" });
  } else if (pending.jobId) {
    t4fRenderJob({
      id: pending.jobId, state: "waiting", status: pending.status || "PAUSED",
      message: pending.message || "Auftrag gespeichert – Status wird beim Fortsetzen geprüft.",
    }, { state: "waiting" });
  } else if (pending.error) {
    t4fRenderJob({ state: "error", status: "ERROR", message: pending.error }, { state: "error" });
  } else if (pending.state === "creating") {
    t4fRenderJob({ state: "creating", status: "CREATING", message: "Auftrag wird vorbereitet …" }, { state: "creating" });
  }
  t4fUpdateButtons();
}

async function t4fLoadConfig() {
  if (!t4fApi) {
    t4fSetStatus("err", "<b>TTSForFree-Modul konnte nicht geladen werden.</b>");
    return null;
  }
  try {
    const data = await t4fApi.config();
    t4f.server = data;
    t4f.configured = !!data.configured;
    if (data.configured) {
      const active = data.provider === "ttsforfree";
      t4fSetStatus("ok",
        `<b>TTSForFree-Key gefunden.</b> ${active
          ? "Die Cloud-Stimme ist aktiv und verbraucht Credits."
          : "Die Cloud ist aus – die <b>kostenlose edge-Stimme</b> ist aktiv."}
         Base: ${esc(data.base_url || "")}. Der API-Key bleibt auf dem Server.`);
    } else {
      t4fSetStatus("warn",
        '<b>Kein API-Key gefunden.</b> Die Cloud ist optional; der Chat nutzt die <b>kostenlose edge-Stimme</b>. Für die Cloud: <code>.env</code> mit <code>TTSFORFREE_API_KEY=…</code> anlegen und den Server neu starten.');
    }
    return data;
  } catch (error) {
    t4f.configured = false;
    t4fSetStatus("err",
      `<b>TTSForFree-Status nicht erreichbar.</b> ${esc(t4fErr(error))}`);
    return null;
  }
}

async function t4fLoadLanguages(force) {
  if (!t4fApi || !t4f.configured) return;
  if (t4f.loadingLang) return;
  if (!force && t4f.languages.length && Date.now() - t4f.languagesAt < 10 * 60 * 1000) return;
  t4f.loadingLang = true;
  const select = $("set-t4f-lang");
  if (select) {
    select.disabled = true;
    select.innerHTML = '<option value="">Lade Sprachen …</option>';
  }
  try {
    const data = await t4fApi.languages();
    t4f.languages = Array.isArray(data.languages) ? data.languages : [];
    t4f.languagesAt = Date.now();
    if (!t4f.languages.length) {
      if (select) select.innerHTML = '<option value="">Keine Sprachen geliefert</option>';
      t4fSetStatus("warn", "<b>Die Live-API lieferte keine Sprachen.</b> Bitte später erneut laden.");
      return;
    }
    const preferred = (state.cfg && state.cfg.ttsforfree_language) || "de-DE";
    const actual = t4f.languages.some(x => x.code === preferred)
      ? preferred
      : (t4fPickGermanLanguage() || t4f.languages[0].code);
    if (select) {
      select.innerHTML = t4f.languages.map(language =>
        `<option value="${esc(language.code)}">${esc(language.name || language.code)} (${esc(language.code)})</option>`
      ).join("");
      select.value = actual;
      select.disabled = false;
    }
    t4f.language = actual;
  } catch (error) {
    if (select) select.innerHTML = '<option value="">Sprachen konnten nicht geladen werden</option>';
    t4fSetStatus("err",
      `<b>Sprachen konnten nicht geladen werden.</b> ${esc(t4fErr(error))} <button class="btn-ghost" type="button" data-t4f-retry="languages">Erneut versuchen</button>`);
    t4fStatusRetry("languages", () => t4fLoadLanguages(true));
  } finally {
    t4f.loadingLang = false;
  }
}

async function t4fLoadMaxLength(force) {
  if (!t4fApi || !t4f.configured || t4f.maxLoading) return;
  if (!force && t4f.max && Date.now() - t4f.maxAt < 30 * 1000) return;
  t4f.maxLoading = true;
  t4f.maxError = "";
  const meta = $("t4f-meta");
  if (meta) {
    meta.className = "t4f-meta";
    meta.textContent = "Maximallänge wird geladen …";
  }
  try {
    const data = await t4fApi.maxLength();
    t4f.max = data;
    t4f.maxAt = Date.now();
    t4f.maxError = "";
  } catch (error) {
    t4f.max = null;
    t4f.maxError = t4fErr(error);
  } finally {
    t4f.maxLoading = false;
    t4fUpdateCost();
  }
}

async function t4fLoadVoices(force) {
  if (!t4fApi || !t4f.configured || t4f.loading) return;
  const select = $("set-t4f-lang");
  const language = (select && select.value) || t4f.language ||
    (state.cfg && state.cfg.ttsforfree_language) || "de-DE";
  if (!language) return;
  if (!force && t4f.voicesAt && language === t4f.language &&
      Date.now() - t4f.voicesAt < 60 * 1000 && t4f.map.size) return;

  const previous = t4f.selected && t4f.selected.voice
    ? t4f.selected.voice
    : (state.cfg && state.cfg.ttsforfree_voice) || "";
  t4f.loading = true;
  t4f.language = language;
  t4f.voicesAt = 0;
  t4f.catalogOk = false;
  t4f.groups = { favorites: [], custom: [], catalog: [] };
  t4f.map.clear();
  t4f.selected = null;
  t4f.detail = null;
  const voiceSelect = $("set-t4f-voice");
  if (voiceSelect) {
    voiceSelect.disabled = true;
    voiceSelect.innerHTML = '<option value="">Lade Favoriten &amp; eigene Stimmen …</option>';
  }
  t4fRenderDetail(null);

  const errors = [];
  const results = await Promise.allSettled([
    t4fApi.favorites(),
    t4fApi.customVoices(),
  ]);
  if (results[0].status === "fulfilled") {
    t4f.groups.favorites = Array.isArray(results[0].value.voices) ? results[0].value.voices : [];
  } else {
    errors.push("Favoriten: " + t4fErr(results[0].reason));
  }
  if (results[1].status === "fulfilled") {
    t4f.groups.custom = Array.isArray(results[1].value.voices) ? results[1].value.voices : [];
  } else {
    errors.push("Eigene Stimmen: " + t4fErr(results[1].reason));
  }
  t4fRenderVoiceOptions("Lade Katalog …");

  let catalogError = null;
  try {
    const data = await t4fApi.voices(language, "singlevoice");
    t4f.groups.catalog = Array.isArray(data.voices) ? data.voices : [];
    t4f.catalogOk = true;
  } catch (error) {
    catalogError = error;
    t4f.catalogOk = false;
    errors.push("Katalog: " + t4fErr(error));
  }
  t4f.voicesAt = Date.now();
  t4f.loading = false;

  const anyVoices = t4f.groups.favorites.length + t4f.groups.custom.length +
    t4f.groups.catalog.length;
  t4fRenderVoiceOptions(catalogError
    ? "Katalog nicht verfügbar – gespeicherte Stimme prüfen"
    : (anyVoices ? "Bitte Stimme wählen …" : "Keine Stimmen für diese Sprache"));

  let invalidStored = false;
  if (previous && t4f.map.has(previous)) {
    t4fSelectVoice(previous, { fetchDetail: true });
  } else if (previous) {
    invalidStored = true;
  }

  if (errors.length) {
    t4fSetStatus(anyVoices ? "warn" : "err",
      `<b>Einige Live-Daten konnten nicht geladen werden.</b><br>${errors.map(esc).join("<br>")} <button class="btn-ghost" type="button" data-t4f-retry="voices">Erneut</button>`);
    t4fStatusRetry("voices", () => t4fLoadVoices(true));
  } else if ($("t4f-status") && $("t4f-status").classList.contains("err")) {
    t4fLoadConfig();
  }

  if (!t4f.selected && (!previous || invalidStored) &&
      t4fLanguageIsGerman(language) && !t4f.autoRecommended) {
    t4f.autoRecommended = true;
    t4fRecommend({ save: true, silent: true, auto: true });
  }
  t4fUpdateCost();
}

async function t4fRecommend(options) {
  options = options || {};
  if (!t4fApi || !t4f.configured) {
    if (!options.silent) t4fSetStatus("err", "<b>TTSForFree ist nicht konfiguriert.</b>");
    return;
  }
  let language = ($("set-t4f-lang") && $("set-t4f-lang").value) ||
    t4f.language || (state.cfg && state.cfg.ttsforfree_language) || "de-DE";
  if (options.forceGerman) {
    const german = t4fPickGermanLanguage();
    if (german) {
      language = german;
      if ($("set-t4f-lang")) $("set-t4f-lang").value = german;
      t4f.language = german;
    }
  }
  const button = $("t4f-recommend");
  if (button) button.disabled = true;
  if (!options.silent) {
    t4fRenderDetail(t4f.selected, '<span class="t4f-tag">Live-Empfehlung wird geladen …</span>');
  }
  try {
    const data = await t4fApi.recommend(language, true);
    const voice = data && data.voice;
    if (!voice || !voice.voice) throw new Error("Keine Empfehlung erhalten.");
    if (data.resolved_language && $("set-t4f-lang")) {
      const hasOption = Array.from($("set-t4f-lang").options)
        .some(option => option.value === data.resolved_language);
      if (hasOption) {
        $("set-t4f-lang").value = data.resolved_language;
        t4f.language = data.resolved_language;
      }
    }
    t4f.selected = t4fMergeVoice(voice);
    t4fRenderVoiceOptions("Bitte Stimme wählen …");
    const select = $("set-t4f-voice");
    if (select) select.value = voice.voice;
    t4fSelectVoice(voice.voice, { fetchDetail: false });
    t4fRenderDetail(t4f.selected,
      `<span class="t4f-tag">Live empfohlen</span>${data.reason ? " · " + esc(data.reason) : ""}` +
      (Array.isArray(data.warnings) && data.warnings.length
        ? `<br><span class="t4f-warn">${data.warnings.map(esc).join("<br>")}</span>` : ""));
    if (state.cfg) {
      state.cfg.ttsforfree_language = language;
      state.cfg.ttsforfree_voice = voice.voice;
      state.cfg.ttsforfree_voice_label = voice.name || "";
      state.cfg.ttsforfree_voice_source = voice.source || "";
    }
    if (!options.silent) {
      t4fSetStatus("ok",
        `<b>Standardstimme gewählt:</b> ${esc(voice.name || "Stimme")} (${esc(voice.language || language)}). ${data.reason ? esc(data.reason) : ""}`);
    }
    t4fUpdateCost();
    if (!options.auto) t4fLoadDetail(voice.voice).catch(() => {});
  } catch (error) {
    if (!options.silent) {
      t4fSetStatus("err", `<b>Keine Empfehlung möglich.</b> ${esc(t4fErr(error))}`);
    } else {
      t4fRenderDetail(t4f.selected,
        `<span class="t4f-warn">Automatische Standardwahl fehlgeschlagen: ${esc(t4fErr(error))}</span>`);
    }
  } finally {
    if (button) button.disabled = !t4f.configured;
  }
}

function t4fPausePolling(reason) {
  if (!(t4f.poll && t4f.poll.isRunning())) return;
  t4f.poll.stop();
  t4f.poll = null;
  const pending = t4fPendingStore && t4fPendingStore.get();
  if (pending && pending.jobId) {
    t4fPendingStore.update({
      state: "paused",
      terminal: false,
      updatedAt: Date.now(),
      message: "Polling gestoppt. Der Auftrag läuft eventuell weiter – Status erneut prüfen.",
    });
  }
  if (reason !== "modal") {
    t4fRenderJob({
      id: pending && pending.jobId,
      state: "waiting",
      status: "PAUSED",
      message: "Polling gestoppt. Der Auftrag läuft eventuell weiter – Status erneut prüfen.",
    }, { state: "waiting" });
  }
  t4fUpdateButtons();
}

function t4fStartPolling(jobId, options) {
  options = options || {};
  if (!t4fApi || !jobId) return;
  if (t4f.poll && t4f.poll.isRunning() && String(t4f.jobId) === String(jobId)) return;
  if (t4f.poll) {
    try { t4f.poll.stop(); } catch (_) {}
    t4f.poll = null;
  }
  t4f.jobId = String(jobId);
  t4fPendingStore.update({
    jobId: t4f.jobId,
    state: "pending",
    terminal: false,
    error: null,
    updatedAt: Date.now(),
  });
  const timeoutSeconds = Math.max(60, Number(
    (state.cfg && state.cfg.ttsforfree_poll_timeout_sec) ||
    (t4f.server && t4f.server.poll_timeout_sec) || 600
  ));
  const poll = new T4F.PollController({
    api: t4fApi,
    jobId: t4f.jobId,
    intervalMs: 5000,
    timeoutMs: timeoutSeconds * 1000,
    onUpdate: job => {
      if (!job) return;
      if (job.id) t4f.jobId = String(job.id);
      t4fPendingStore.update({
        status: job.status || "PENDING",
        state: job.state || "pending",
        message: job.message || "",
        updatedAt: Date.now(),
      });
      t4fRenderJob(job, { state: job.state || "pending" });
    },
    onSuccess: job => {
      const url = job.audio_url || job.remote_audio_url || "";
      t4f.poll = null;
      t4fPendingStore.update({
        state: "success",
        terminal: true,
        status: job.status || "SUCCESS",
        audioUrl: url,
        error: null,
        message: job.message || "",
        updatedAt: Date.now(),
      });
      t4fShowAudio(job);
    },
    onError: (message, job, resumable) => {
      t4f.poll = null;
      t4fPendingStore.update({
        state: resumable ? "paused" : "error",
        terminal: !resumable,
        status: (job && job.status) || (resumable ? "WAITING" : "ERROR"),
        error: message || "TTSForFree-Fehler",
        updatedAt: Date.now(),
      });
      t4fRenderJob(job || {
        state: resumable ? "waiting" : "error",
        status: resumable ? "WAITING" : "ERROR",
      }, {
        state: resumable ? "waiting" : "error",
        message: message || "",
      });
    },
    onStop: () => t4fUpdateButtons(),
  });
  t4f.poll = poll;
  t4fRenderJob({
    id: t4f.jobId, state: "pending", status: "PENDING",
    message: "Status wird abgefragt …",
  }, { state: "pending" });
  t4fUpdateButtons();
  poll.start().catch(() => {});
}

async function t4fGenerate(options) {
  options = options || {};
  if (t4f.busy) return;
  if (!t4fApi || !t4f.configured) {
    t4fSetStatus("err", "<b>TTSForFree ist nicht konfiguriert.</b>");
    return;
  }
  const text = t4fTextValue();
  const voice = ($("set-t4f-voice") && $("set-t4f-voice").value) || "";
  if (!text) {
    t4fRenderJob({ state: "error", status: "ERROR", message: "Bitte einen Text eingeben." }, { state: "error" });
    return;
  }
  if (!voice) {
    t4fRenderJob({ state: "error", status: "ERROR", message: "Bitte eine Stimme auswählen." }, { state: "error" });
    return;
  }
  if (!t4fCanGenerate()) {
    t4fRenderJob({
      state: "error", status: "ERROR",
      message: "Text, Kontingent oder Stimme ist für die aktuelle Maximallänge ungültig.",
    }, { state: "error" });
    return;
  }

  let pending = t4fPendingStore.get();
  if (pending && pending.jobId && !pending.terminal) {
    if (pending.text === text && pending.voice === voice) {
      t4fStartPolling(pending.jobId, { resume: true });
      return;
    }
    if (!confirm("Ein anderer Cloud-Auftrag läuft noch. Trotzdem einen neuen Auftrag erstellen?")) {
      return;
    }
  }

  let requestId = pending && pending.requestId;
  if (!requestId || !pending || pending.text !== text || pending.voice !== voice ||
      pending.jobId || pending.terminal) {
    requestId = T4F.createClientRequestId();
  }
  t4fPendingStore.set({
    requestId,
    text,
    voice,
    language: ($("set-t4f-lang") && $("set-t4f-lang").value) || t4f.language,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    state: "creating",
    jobId: null,
    terminal: false,
    error: null,
    status: "CREATING",
  });
  t4fSetBusy(true);
  t4fClearAudio();
  t4fRenderJob({ state: "creating", status: "CREATING", message: "Auftrag wird erstellt …" }, { state: "creating" });

  try {
    const data = await t4fSubmitGuard.submit({
      text,
      voice,
      pitch: ($("set-t4f-pitch-on") && $("set-t4f-pitch-on").checked)
        ? Number($("set-t4f-pitch").value) : null,
      clientRequestId: requestId,
    });
    const job = (data && data.job) || data;
    if (!job || !job.id) throw new Error((data && data.error) || "Keine Job-ID erhalten.");
    t4f.jobId = String(job.id);
    t4fPendingStore.update({
      jobId: job.id,
      status: job.status || "PENDING",
      state: job.state || "pending",
      terminal: false,
      error: null,
      updatedAt: Date.now(),
    });
    const note = data && data.deduplicated
      ? "Dieser Auftrag existiert bereits – kein zweiter bezahlter Job wurde erstellt."
      : "";
    t4fRenderJob(job, { state: job.state || "pending", message: note });
    t4fSetBusy(false);
    if (job.state === "success") {
      t4fPendingStore.update({
        state: "success", terminal: true, updatedAt: Date.now(),
        audioUrl: job.audio_url || job.remote_audio_url || "",
      });
      t4fShowAudio(job);
    } else if (job.state === "error") {
      t4fPendingStore.update({
        state: "error", terminal: true, updatedAt: Date.now(),
        error: job.message || "TTSForFree-Fehler",
      });
      t4fRenderJob(job, { state: "error" });
    } else {
      t4fStartPolling(job.id);
    }
  } catch (error) {
    t4fSetBusy(false);
    const message = t4fErr(error);
    t4fPendingStore.update({
      state: "error",
      terminal: false,
      status: "ERROR",
      error: message,
      ambiguous: !!(error && error.ambiguous),
      updatedAt: Date.now(),
    });
    t4fRenderJob({ state: "error", status: "ERROR", message }, { state: "error" });
    t4fUpdateButtons();
  }
}

function t4fRetry() {
  const pending = t4fPendingStore && t4fPendingStore.get();
  if (!pending) {
    t4fGenerate();
    return;
  }
  if (pending.jobId) {
    t4fStartPolling(pending.jobId, { resume: true });
  } else if (pending.ambiguous) {
    t4fSetStatus("warn",
      "<b>Der vorherige CreateBy-Auftrag ist unklar.</b> Bitte zuerst die letzten Cloud-Aufträge prüfen. " +
      "Erst wenn dort kein passender Auftrag erscheint, über „Auftrag vergessen“ einen neuen Versuch erlauben.");
    const details = document.querySelector(".m-adv");
    if (details) details.open = true;
    t4fLoadHistory();
  } else {
    t4fGenerate({ retry: true });
  }
}

function t4fCancelPoll() {
  t4fPausePolling("user");
}

async function t4fResetPending() {
  const pending = t4fPendingStore && t4fPendingStore.get();
  if (t4f.poll) {
    try { t4f.poll.stop(); } catch (_) {}
    t4f.poll = null;
  }
  if (pending && pending.ambiguous && pending.requestId && t4fApi) {
    try {
      await t4fApi.forget(pending.requestId);
    } catch (error) {
      alert("Der unklare Auftrag konnte serverseitig nicht freigegeben werden:\n" + t4fErr(error));
      return;
    }
  }
  if (t4fPendingStore) t4fPendingStore.clear();
  t4f.jobId = null;
  t4fClearAudio();
  const box = $("t4f-job");
  if (box) box.hidden = true;
  const jobIdInput = $("t4f-jobid");
  if (jobIdInput) jobIdInput.value = "";
  t4fUpdateCost();
  t4fUpdateButtons();
}

async function t4fResumePending() {
  if (!T4F || !t4fApi || !t4fPendingStore) return;
  const pending = t4fPendingStore.get();
  if (!pending) return;
  if (pending.jobId) {
    t4f.jobId = String(pending.jobId);
    if (pending.state === "success" && pending.audioUrl) {
      t4fShowAudio({
        id: pending.jobId, state: "success", status: pending.status || "SUCCESS",
        audio_url: pending.audioUrl,
      });
      return;
    }
    if (pending.state === "error" && pending.terminal) {
      t4fRenderJob({
        id: pending.jobId, state: "error", status: pending.status || "ERROR",
        message: pending.error || "",
      }, { state: "error" });
      return;
    }
    if (t4f.poll && t4f.poll.isRunning()) return;
    if (!t4f.configured) {
      try {
        const data = await t4fApi.config();
        t4f.configured = !!(data && data.configured);
        t4f.server = data;
      } catch (_) {
        return;
      }
    }
    if (!t4f.configured) return;
    t4fStartPolling(pending.jobId, { resume: true });
  } else if (pending.error) {
    t4fRenderJob({ state: "error", status: "ERROR", message: pending.error }, { state: "error" });
  }
}

async function t4fLoadHistory() {
  const box = $("t4f-history-list");
  if (!box) return;
  if (!t4fApi || !t4f.configured) {
    box.textContent = "TTSForFree ist nicht konfiguriert.";
    return;
  }
  box.textContent = "Lade letzte Aufträge …";
  try {
    const data = await t4fApi.history({ jobType: "Tts", page: 1, pageSize: 10 });
    const jobs = (data.jobs || []).filter(job => job && job.id !== null && job.id !== undefined);
    if (!jobs.length) {
      box.textContent = "Keine Aufträge gefunden.";
      return;
    }
    box.innerHTML = jobs.map(job => {
      const date = job.created ? new Date(job.created).toLocaleString() : "";
      const audio = job.audio_url
        ? ` <a href="${esc(job.audio_url)}" target="_blank" rel="noopener">▶ Audio</a>`
        : "";
      return `<div class="t4f-hist-item"><b>#${esc(String(job.id))}</b> · ${esc(job.status || job.state || "")} · ${esc(date)}${audio} <button class="btn-ghost" type="button" data-t4f-job="${esc(String(job.id))}">Status prüfen</button></div>`;
    }).join("");
    box.querySelectorAll("[data-t4f-job]").forEach(button => {
      button.onclick = () => {
        const jobId = button.dataset.t4fJob;
        t4fPendingStore.set({
          jobId,
          state: "pending",
          terminal: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        t4fStartPolling(jobId, { resume: true });
      };
    });
  } catch (error) {
    box.innerHTML = `<span class="t4f-err">${esc(t4fErr(error))}</span>`;
  }
}

async function t4fOpen() {
  const cfg = state.cfg || {};
  const provider = $("set-t4f-on");
  // Erst nach der Statusprüfung freigeben: Ohne Key darf die kostenlose
  // edge-Stimme nicht versehentlich auf den Cloud-Provider umgestellt werden.
  if (provider) { provider.checked = false; provider.disabled = true; }
  const fallback = $("set-t4f-fallback");
  if (fallback) fallback.checked = cfg.ttsforfree_fallback_edge !== false;
  const timeout = $("set-t4f-timeout");
  if (timeout) timeout.value = cfg.ttsforfree_poll_timeout_sec || 600;
  const storedPitch = cfg.ttsforfree_pitch;
  const hasPitch = storedPitch !== null && storedPitch !== undefined && storedPitch !== "";
  if ($("set-t4f-pitch-on")) $("set-t4f-pitch-on").checked = hasPitch;
  if ($("set-t4f-pitch")) $("set-t4f-pitch").value = hasPitch ? Number(storedPitch) : 0;
  if ($("t4f-pitch-out")) $("t4f-pitch-out").textContent = ($("set-t4f-pitch") && $("set-t4f-pitch").value) || "0";

  t4f.autoRecommended = false;
  t4f.languageDirty = false;
  t4fRenderPending();
  const status = await t4fLoadConfig();
  if (!status || !status.configured) {
    if (provider) { provider.checked = false; provider.disabled = true; }
    t4fSetControlsEnabled(false);
    if ($("set-t4f-lang")) {
      $("set-t4f-lang").innerHTML = '<option value="">Nicht konfiguriert</option>';
    }
    if ($("set-t4f-voice")) {
      $("set-t4f-voice").innerHTML = '<option value="">Nicht konfiguriert</option>';
    }
    t4fUpdateCost();
    return;
  }
  if (provider) {
    provider.disabled = false;
    provider.checked = status.provider === "ttsforfree";
  }
  t4fSetControlsEnabled(true);
  await Promise.allSettled([t4fLoadLanguages(), t4fLoadMaxLength(true)]);
  if ($("set-t4f-lang") && $("set-t4f-lang").value) {
    await t4fLoadVoices();
  }
  t4fResumePending();
}

function t4fClose() {
  t4fPausePolling("modal");
  t4fStopPreview();
}

function t4fSaveFields() {
  const old = state.cfg || {};
  const selectValue = ($("set-t4f-voice") && $("set-t4f-voice").value) || "";
  const selected = (selectValue && t4f.map.get(selectValue)) ||
    (t4f.selected && t4f.selected.voice === selectValue ? t4f.selected : null);
  // Never wipe a previously selected opaque token just because the live list
  // is unavailable (no key, offline, API error).  An explicit language change
  // clears the select value and intentionally saves an empty token.
  const preserveOld = !t4f.languageDirty &&
    (!t4f.configured || !t4f.catalogOk);
  const voice = selectValue || (preserveOld ? (old.ttsforfree_voice || "") : "");
  const voiceInfo = selected || (voice && t4f.map.get(voice)) || null;
  return {
    tts_provider: ($("set-t4f-on") && $("set-t4f-on").checked) ? "ttsforfree" : "edge",
    ttsforfree_language: ($("set-t4f-lang") && $("set-t4f-lang").value) ||
      old.ttsforfree_language || "de-DE",
    ttsforfree_voice: voice,
    ttsforfree_voice_label: voiceInfo ? (voiceInfo.name || "") :
      (voice && voice === old.ttsforfree_voice ? (old.ttsforfree_voice_label || "") : ""),
    ttsforfree_voice_source: voiceInfo ? (voiceInfo.source || "") :
      (voice && voice === old.ttsforfree_voice ? (old.ttsforfree_voice_source || "") : ""),
    ttsforfree_fallback_edge: !!($("set-t4f-fallback") && $("set-t4f-fallback").checked),
    ttsforfree_pitch: ($("set-t4f-pitch-on") && $("set-t4f-pitch-on").checked)
      ? Number($("set-t4f-pitch").value) : null,
    ttsforfree_poll_timeout_sec: Math.max(60, Math.min(1800,
      parseInt(($("set-t4f-timeout") && $("set-t4f-timeout").value) || "600", 10) || 600)),
  };
}

function wireTtsForFree() {
  const lang = $("set-t4f-lang");
  if (lang) lang.onchange = async () => {
    t4fStopPreview();
    t4f.language = lang.value;
    t4f.languageDirty = true;
    t4f.selected = null;
    t4f.detail = null;
    t4f.map.clear();
    t4f.groups = { favorites: [], custom: [], catalog: [] };
    t4f.autoRecommended = false;
    t4fRenderDetail(null);
    t4fRenderVoiceOptions("Lade Stimmen für die gewählte Sprache …");
    await Promise.allSettled([t4fLoadVoices(true), t4fLoadMaxLength(true)]);
  };

  const type = $("set-t4f-type");
  if (type) type.onchange = () => {
    if (type.value !== "singlevoice") type.value = "singlevoice";
    t4fLoadVoices(true).catch(() => {});
  };

  const voice = $("set-t4f-voice");
  if (voice) voice.onchange = () => {
    t4fStopPreview();
    if (voice.value) t4fSelectVoice(voice.value, { fetchDetail: true });
    else {
      t4f.selected = null;
      t4f.detail = null;
      t4fRenderDetail(null);
      t4fUpdateCost();
    }
  };

  const reload = $("t4f-reload");
  if (reload) reload.onclick = async () => {
    t4f.autoRecommended = false;
    t4f.languagesAt = 0;
    t4f.maxAt = 0;
    t4f.voicesAt = 0;
    const status = await t4fLoadConfig();
    if (!status || !status.configured) {
      t4fSetControlsEnabled(false);
      t4fUpdateCost();
      return;
    }
    t4fSetControlsEnabled(true);
    await Promise.allSettled([t4fLoadLanguages(true), t4fLoadMaxLength(true)]);
    if ($("set-t4f-lang") && $("set-t4f-lang").value) await t4fLoadVoices(true);
  };

  const recommend = $("t4f-recommend");
  if (recommend) recommend.onclick = () => t4fRecommend({ forceGerman: true });
  const preview = $("t4f-preview");
  if (preview) preview.onclick = () => t4fPreviewVoice();
  const generate = $("t4f-generate");
  if (generate) generate.onclick = () => t4fGenerate();
  const cancel = $("t4f-cancel");
  if (cancel) cancel.onclick = () => t4fCancelPoll();
  const retry = $("t4f-retry");
  if (retry) retry.onclick = () => t4fRetry();
  const reset = $("t4f-reset");
  if (reset) reset.onclick = () => {
    const pending = t4fPendingStore && t4fPendingStore.get();
    const extra = pending && pending.ambiguous
      ? "\n\nAchtung: Der vorherige Auftrag war unklar. Prüfe zuerst die letzten Cloud-Aufträge, bevor du einen neuen erstellst."
      : "";
    if (confirm("Gespeicherten Cloud-Auftrag aus dieser Ansicht entfernen? Der bezahlte Auftrag wird nicht storniert." + extra)) {
      t4fResetPending();
    }
  };
  const history = $("t4f-history");
  if (history) history.onclick = () => t4fLoadHistory();

  const pitch = $("set-t4f-pitch");
  const pitchOut = $("t4f-pitch-out");
  if (pitch) pitch.oninput = () => {
    if (pitchOut) pitchOut.textContent = pitch.value;
  };
  const pitchOn = $("set-t4f-pitch-on");
  if (pitchOn) pitchOn.onchange = () => {
    if (pitchOn.checked && pitch) pitch.focus();
  };
  const text = $("t4f-text");
  if (text) text.oninput = () => t4fUpdateCost();
}

/* ============================== Einstellungen ============================== */
function mcpDot(st) {
  if (st === "verbunden") return "ok";
  if ((st || "").startsWith("Fehler")) return "err";
  return "off";
}

async function renderMcp(servers) {
  const box = $("mcp-list");
  try {
    const d = servers ? { servers } : await api("/api/mcp");
    const list = d.servers || [];
    if (!list.length) { box.innerHTML = '<span class="mcp-tools">keine MCP-Server konfiguriert</span>'; return; }
    box.innerHTML = list.map(s => `
      <div class="mcp-srv">
        <span class="mcp-dot ${mcpDot(s.status)}" title="${(s.error || s.status || "").replace(/"/g, "&quot;")}"></span>
        <b>${esc(s.name)}</b> <span class="mcp-tools">(${esc(s.transport)} · ${esc(s.status)}${s.tools.length ? " · " + s.tools.length + " Werkzeuge" : ""})</span>
        <button class="mcp-conn" data-conn="${esc(s.name)}" title="verbinden/aktualisieren">↻</button>
      </div>
      ${s.tools.length ? `<div class="mcp-tools">${s.tools.map(t =>
        `🔧 ${esc(t.name)} — ${esc(t.description || "")}<button class="mcp-call" data-srv="${esc(s.name)}" data-tool="${esc(t.name)}" title="Werkzeug jetzt direkt testen">▶</button>`).join("<br>")}</div>` : ""}
    `).join("");
    box.querySelectorAll("[data-conn]").forEach(b => b.onclick = () => connectMcp(b.dataset.conn));
    box.querySelectorAll(".mcp-call").forEach(b => b.onclick = () => callMcpTool(b.dataset.srv, b.dataset.tool));
  } catch (e) { box.textContent = "MCP-Status nicht abrufbar: " + e.message; }
}

async function connectMcp(name) {
  const d = await api("/api/mcp/connect", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ name }) });
  if (d.error) alert("MCP-Verbindungsfehler (" + name + "):\n" + d.error);
  await renderMcp(d.servers);
}

async function callMcpTool(srv, tool) {
  const toolFull = srv && tool ? srv + "." + tool : (tool || "");
  let args = prompt(`Werkzeug „${toolFull}“ testen\nArgumente als JSON (leer = keine):`, "{}");
  if (args === null) return;
  try { args = JSON.parse(args || "{}"); }
  catch (e) { alert("Argumente sind kein gültiges JSON:\n" + e.message); return; }
  const d = await api("/api/mcp/call", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ tool: toolFull, args }) });
  alert((d.isError ? "⚠ Werkzeug-Fehler:\n" : "✔ Ergebnis:\n") + (d.text || "(leer)"));
}

/* ---------------- MCP-Karteneditor (Direkt-Verwaltung in den Settings) ----- */
function mcpCard(s = {}) {
  const card = document.createElement("div");
  card.className = "mcp-card";
  const transport = s.url ? "http" : "stdio";
  const cmd = Array.isArray(s.command) ? s.command.join(" ") : (s.command || "");
  let envStr = "{}";
  try { envStr = JSON.stringify(s.env || {}, null, 1); } catch {}
  card.innerHTML = `
    <div class="mcp-row">
      <input class="mcp-f-name" type="text" placeholder="Name (z. B. gedaechtnis)" value="${esc(s.name || "")}" spellcheck="false">
      <label class="mcp-en" title="Server aktivieren/deaktivieren"><input class="mcp-f-en" type="checkbox" ${s.enabled !== false ? "checked" : ""}> aktiv</label>
      <button class="mcp-del" title="Server aus der Liste entfernen">🗑</button>
    </div>
    <div class="mcp-row">
      <select class="mcp-f-transport" title="Transport-Art">
        <option value="stdio"${transport === "stdio" ? " selected" : ""}>stdio · Programm starten</option>
        <option value="http"${transport === "http" ? " selected" : ""}>HTTP · Server verbinden</option>
      </select>
      <input class="mcp-f-cmd" type="text" placeholder="Befehl, z. B. python3 mcp/memory-server.py" value="${esc(cmd)}" spellcheck="false" ${transport === "stdio" ? "" : "hidden"}>
      <input class="mcp-f-url" type="text" placeholder="URL, z. B. http://127.0.0.1:8931/mcp" value="${esc(s.url || "")}" spellcheck="false" ${transport === "http" ? "" : "hidden"}>
    </div>
    <details>
      <summary>Erweitert (Timeout, Arbeitsordner, Umgebungsvariablen)</summary>
      <div class="mcp-row">
        <span>Timeout&nbsp;s</span>
        <input class="mcp-f-timeout" type="number" min="5" max="600" value="${esc(String(s.timeout || 120))}">
        <input class="mcp-f-cwd" type="text" placeholder="Arbeitsordner (optional)" value="${esc(s.cwd || ".")}" spellcheck="false">
      </div>
      <textarea class="mcp-f-env" rows="2" placeholder='{"API_KEY": "…"}' spellcheck="false">${esc(envStr)}</textarea>
    </details>
    <div class="mcp-row">
      <button class="mcp-test">🔌 Verbinden & testen</button>
      <span class="mcp-card-status"></span>
    </div>`;

  card.querySelector(".mcp-f-transport").onchange = e => {
    card.querySelector(".mcp-f-cmd").hidden = e.target.value === "http";
    card.querySelector(".mcp-f-url").hidden = e.target.value !== "http";
  };
  card.querySelector(".mcp-del").onclick = () => card.remove();
  card.querySelector(".mcp-test").onclick = () => testMcpCard(card);
  return card;
}

function renderMcpEditor(servers) {
  const ed = $("mcp-editor");
  ed.innerHTML = "";
  if (!(servers || []).length) {
    const hint = document.createElement("div");
    hint.className = "mcp-hint";
    hint.textContent = "Noch kein MCP-Server konfiguriert. Beispiele — stdio: „python3 mcp/memory-server.py“ · HTTP: URL eines MCP-HTTP-Servers.";
    ed.appendChild(hint);
    return;
  }
  servers.forEach(s => ed.appendChild(mcpCard(s)));
}

function addMcpCard() {
  const ed = $("mcp-editor");
  const hint = ed.querySelector(".mcp-hint");
  if (hint) hint.remove();
  const card = mcpCard({ name: "neuer-server", command: "python3 mcp/memory-server.py", timeout: 60 });
  ed.appendChild(card);
  card.querySelector(".mcp-f-name").focus();
}

function collectMcpEditor() {
  return [...document.querySelectorAll("#mcp-editor .mcp-card")].map(collectCard);
}

async function saveMcp() {
  const servers = collectMcpEditor();
  for (const s of servers) {
    if (!s.name) { alert("Jeder MCP-Server braucht einen Namen."); return; }
    if (!s.url && !(s.command && s.command.length)) { alert(`Server „${s.name}“ braucht einen Befehl (stdio) oder eine URL (HTTP).`); return; }
  }
  try {
    const d = await api("/api/mcp", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ servers }) });
    state.cfg = { ...(state.cfg || {}), mcp_servers: servers };
    await renderMcp(d.servers);
    // Hintergrund-Verbindung läuft asynchron — Status kurz danach auffrischen
    [2, 5, 10].forEach(s => setTimeout(() => renderMcp().catch(() => {}), s * 1000));
  } catch (e) { alert("MCP speichern fehlgeschlagen:\n" + e.message); }
}

async function testMcpCard(card) {
  const st = card.querySelector(".mcp-card-status");
  const name = card.querySelector(".mcp-f-name").value.trim();
  if (!name) { st.textContent = "⚠ Erst einen Namen vergeben."; st.className = "mcp-card-status err"; return; }
  // Karte sammeln → Liste → speichern → explizit verbinden → Status zeigen
  const cards = [...document.querySelectorAll("#mcp-editor .mcp-card")];
  const servers = cards.map(collectCard);
  try {
    await api("/api/mcp", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ servers }) });
    state.cfg = { ...(state.cfg || {}), mcp_servers: servers };
  } catch (e) { st.textContent = "⚠ Speichern fehlgeschlagen: " + e.message; st.className = "mcp-card-status err"; return; }
  st.textContent = "… verbinde …"; st.className = "mcp-card-status";
  const d = await api("/api/mcp/connect", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ name }) });
  if (d.error) { st.textContent = "⚠ " + d.error; st.className = "mcp-card-status err"; }
  else { st.textContent = `✔ verbunden · ${d.tools.length} Werkzeuge`; st.className = "mcp-card-status ok"; }
  renderMcp(d.servers).catch(() => {});
}

// eine einzelne Karte → Server-Eintrag (used by testMcpCard & saveMcp via collectMcpEditor)
function collectCard(card) {
  const name = card.querySelector(".mcp-f-name").value.trim();
  const transport = card.querySelector(".mcp-f-transport").value;
  const enabled = card.querySelector(".mcp-f-en").checked;
  const e = { name, enabled };
  if (transport === "http") {
    e.url = card.querySelector(".mcp-f-url").value.trim();
  } else {
    e.command = card.querySelector(".mcp-f-cmd").value.trim().split(/\s+/).filter(Boolean);
  }
  const timeout = parseInt(card.querySelector(".mcp-f-timeout").value, 10);
  if (timeout > 0) e.timeout = timeout;
  const cwd = card.querySelector(".mcp-f-cwd").value.trim();
  if (cwd && cwd !== ".") e.cwd = cwd;
  try {
    const env = JSON.parse(card.querySelector(".mcp-f-env").value || "{}");
    if (env && typeof env === "object" && !Array.isArray(env) && Object.keys(env).length) e.env = env;
  } catch {}
  return e;
}

function syncTopbarToggles() {
  const v = $("btn-voice"), s = $("btn-search");
  if (v) {
    v.classList.toggle("on", state.voiceOn);
    v.classList.toggle("off", !state.voiceOn);
    const use = v.querySelector("use");
    if (use) use.setAttribute("href", state.voiceOn ? "#i-vol" : "#i-vol-off");
    v.title = state.voiceOn ? "Stimme an (ausschalten)" : "Stimme aus (einschalten)";
  }
  if (s) {
    s.classList.toggle("on", state.searchOn);
    s.classList.toggle("off", !state.searchOn);
    s.title = state.searchOn ? "Websuche an (ausschalten)" : "Websuche aus (einschalten)";
  }
}

function applyWorkspaceLabel() {
  const ws = (state.cfg && state.cfg.files_workspace) || "";
  const kurz = ws ? ws.replace(/^~(?=\/|$)/, "…") : "data/notizen";
  const lb = $("notes-label-text");
  if (lb) lb.innerHTML = '<svg class="ic sm"><use href="#i-file"/></svg> ' + esc(kurz);
  const sb = $("sb-workspace");
  if (sb) sb.textContent = "Ablage: " + kurz;
  const fh = $("footer-hint");
  if (fh) fh.textContent = "Enter senden · Shift+Enter neue Zeile · 3-Punkt Schnellaktionen · Ctrl+` Terminal · Ablage: " + kurz;
}

const TTS_DEFAULT_VOICE = "de-DE-TanjaNeural";

function ttsRatePercent(value) {
  const match = String(value ?? "").match(/^\s*([+-]?\d+)\s*%?\s*$/);
  const percent = match ? parseInt(match[1], 10) : 0;
  return Math.max(-20, Math.min(60, Number.isFinite(percent) ? percent : 0));
}

function ttsRateText(percent) {
  return (percent >= 0 ? "+" : "") + percent + "%";
}

function ttsChooseVoice(value) {
  const sel = $("set-voice");
  if (!sel) return TTS_DEFAULT_VOICE;
  const wanted = String(value || "").trim();
  const exists = wanted &&
    Array.from(sel.options).some(option => option.value === wanted);
  sel.value = exists ? wanted : TTS_DEFAULT_VOICE;
  return sel.value || TTS_DEFAULT_VOICE;
}

async function ttsPreview() {
  const btn = $("tts-preview"), status = $("tts-preview-status");
  const player = $("tts-preview-player");
  if (!btn) return;
  const voice = ttsChooseVoice($("set-voice") && $("set-voice").value);
  const rate = ttsRatePercent($("set-rate") && $("set-rate").value);
  btn.disabled = true;
  if (status) status.textContent = "Kostenlose Stimme wird erzeugt …";
  try {
    const data = await api("/api/tts", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        text: "Hallo! Ich bin deine kostenlose deutsche Stimme. Wie gefällt dir das?",
        voice,
        rate: ttsRateText(rate),
      }),
    });
    if (!data || !data.audio) {
      if (status) status.textContent = "Keine Audioantwort – bitte Internetverbindung prüfen.";
      return;
    }
    if (!player || $("settings-modal").classList.contains("hidden")) return;
    stopAudio();
    player.innerHTML = '<div class="bft"></div>';
    playAudio(player, data.audio);
    if (status) status.textContent = data.engine === "espeak"
      ? "Offline-Ersatzstimme (espeak-ng) – edge-tts war nicht erreichbar."
      : "Kostenlose edge-Stimme bereit – " + (data.voice || voice) + ".";
  } catch (error) {
    if (status) status.textContent = "Fehler: " + error.message;
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Einstellungen: Kategorien & Suche ---------- */
let settingsActivePane = "pane-allgemein";

function settingsRowText(row) {
  const values = [...row.querySelectorAll("input, textarea, select")]
    .map(el => el.value || "").join(" ");
  return (row.textContent + " " + values).toLowerCase();
}

function settingsResetFilter() {
  document.querySelectorAll("#settings-modal .set-row, #settings-modal .set-group")
    .forEach(el => { el.hidden = false; });
  const empty = $("set-empty");
  if (empty) empty.hidden = true;
}

function settingsShowPane(paneId, { persist = true, clearSearch = true } = {}) {
  const panes = [...document.querySelectorAll("#settings-modal .set-pane")];
  if (!panes.length) return;
  const target = panes.find(p => p.dataset.pane === paneId) || panes[0];
  settingsResetFilter();
  panes.forEach(p => { p.hidden = p !== target; });
  document.querySelectorAll("#set-nav .set-nav-item").forEach(btn => {
    const active = btn.dataset.pane === target.dataset.pane;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const modal = $("settings-modal");
  if (modal) modal.classList.remove("searching");
  if (clearSearch) {
    const input = $("set-search");
    if (input) input.value = "";
  }
  $("set-pane-title").textContent = target.dataset.title || "";
  $("set-pane-sub").textContent = target.dataset.sub || "";
  settingsActivePane = target.dataset.pane;
  if (persist) {
    try { localStorage.setItem(SETTINGS_PANE_KEY, settingsActivePane); } catch {}
  }
  const sc = $("set-scroll");
  if (sc) sc.scrollTop = 0;
}

function settingsApplySearch(raw) {
  const query = String(raw || "").trim();
  const q = query.toLowerCase();
  if (!q) {
    settingsShowPane(settingsActivePane, { persist: false });
    return;
  }
  settingsResetFilter();
  $("settings-modal").classList.add("searching");
  let hits = 0;
  document.querySelectorAll("#settings-modal .set-pane").forEach(pane => {
    const paneMatch = (pane.dataset.title || "").toLowerCase().includes(q);
    let paneHits = 0;
    pane.querySelectorAll(".set-group").forEach(group => {
      const title = (group.querySelector(".set-group-head")?.textContent || "").toLowerCase();
      const titleMatch = title.includes(q);
      let groupHits = 0;
      group.querySelectorAll(".set-row").forEach(row => {
        const hit = paneMatch || titleMatch || settingsRowText(row).includes(q);
        row.hidden = !hit;
        if (hit) groupHits++;
      });
      group.hidden = groupHits === 0;
      paneHits += groupHits;
    });
    pane.hidden = paneHits === 0;
    hits += paneHits;
  });
  document.querySelectorAll("#set-nav .set-nav-item").forEach(btn => {
    btn.classList.remove("active");
    btn.removeAttribute("aria-current");
  });
  $("set-pane-title").textContent = "Suche";
  $("set-pane-sub").textContent = hits
    ? `${hits} Treffer für „${query}“`
    : `Keine Treffer für „${query}“`;
  const empty = $("set-empty");
  if (empty) empty.hidden = hits > 0;
  const sc = $("set-scroll");
  if (sc) sc.scrollTop = 0;
}

function openSettings() {
  if (typeof wakeMenuOpen === "function") wakeMenuOpen(false);
  closeMemberArea();
  const c = state.cfg || {};
  $("set-voice-on").checked = !!c.voice_enabled;
  ttsChooseVoice(c.tts_voice);
  const rate = ttsRatePercent(c.tts_rate);
  $("set-rate").value = rate; $("rate-out").textContent = ttsRateText(rate);
  $("set-persona").value = c.persona || "";
  $("set-model-name").value = c.model_name || "";
  $("set-ctx-msg").value = c.ctx_messages || 10;
  $("set-max-tokens").value = c.max_tokens || 1024;
  $("set-temperature").value = (c.temperature ?? 0.7);
  $("set-top-k").value = c.top_k || 64;
  $("set-top-p").value = (c.top_p ?? 0.95);
  $("set-repeat").value = (c.repeat_penalty ?? 1.1);
  $("set-text-model").checked = c.use_text_model !== false;
  $("set-no-think").checked = c.disable_thinking !== false;
  $("set-search-on").checked = !!c.search_default;
  $("set-results").value = c.search_results || 5;
  $("set-files-ws").value = c.files_workspace || "";
  $("set-terminal-on").checked = c.terminal_enabled !== false;
  $("set-terminal-cwd").value = c.terminal_cwd || "";
  $("set-port-ai").value = c.ai_port || 8080;
  $("set-port-text").value = c.text_port || 8081;
  $("set-port-web").value = c.web_port || 8090;
  $("set-ctx-ai").value = c.ctx || 4096;
  $("set-ctx-text").value = c.text_ctx || 8192;
  $("set-soul").value = c.soul_file || "";
  $("set-agents").value = c.agents_file || "";
  renderMcpEditor(c.mcp_servers || []);
  mcuRefreshSupport();
  mcuListDevices();
  const mcuLang = $("set-mcu-lang");
  if (mcuLang) mcuLang.value = mcu.lang;
  const mcuAuto = $("set-mcu-autosend");
  if (mcuAuto) mcuAuto.checked = mcu.autoSend;
  const camIv = $("set-cam-interval");
  if (camIv) camIv.value = String(livecam.interval);
  const camAuto = $("set-cam-auto-default");
  if (camAuto) camAuto.checked = livecam.autoDefault;
  liveSyncSettings();
  liveRender();
  $("settings-modal").classList.remove("hidden");
  let pane = settingsActivePane;
  try { pane = localStorage.getItem(SETTINGS_PANE_KEY) || pane; } catch {}
  settingsShowPane(pane, { persist: false });
  renderMcp();
  t4fOpen();
}

async function saveSettings() {
  const rate = ttsRatePercent($("set-rate").value);
  const num = (id, fb) => { const v = parseFloat($(id).value); return isNaN(v) ? fb : v; };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const cfg = {
    ...t4fSaveFields(),
    voice_enabled: $("set-voice-on").checked,
    tts_voice: ttsChooseVoice($("set-voice").value),
    tts_rate: ttsRateText(rate),
    persona: $("set-persona").value,
    model_name: $("set-model-name").value.trim() || (state.cfg && state.cfg.model_name) || "Modell",
    ctx_messages: clamp(Math.round(num("set-ctx-msg", 10)), 1, 50),
    max_tokens: clamp(Math.round(num("set-max-tokens", 1024)), 64, 4096),
    temperature: clamp(num("set-temperature", 0.7), 0, 2),
    top_k: clamp(Math.round(num("set-top-k", 64)), 1, 128),
    top_p: clamp(num("set-top-p", 0.95), 0.05, 1),
    repeat_penalty: clamp(num("set-repeat", 1.1), 1, 2),
    use_text_model: $("set-text-model").checked,
    disable_thinking: $("set-no-think").checked,
    search_default: $("set-search-on").checked,
    search_results: clamp(Math.round(num("set-results", 5)), 1, 10),
    files_workspace: $("set-files-ws").value.trim(),
    terminal_enabled: $("set-terminal-on").checked,
    terminal_cwd: $("set-terminal-cwd").value.trim(),
    ai_port: clamp(Math.round(num("set-port-ai", 8080)), 1024, 65535),
    text_port: clamp(Math.round(num("set-port-text", 8081)), 1024, 65535),
    web_port: clamp(Math.round(num("set-port-web", 8090)), 1024, 65535),
    ctx: clamp(Math.round(num("set-ctx-ai", 4096)), 512, 32768),
    text_ctx: clamp(Math.round(num("set-ctx-text", 8192)), 512, 32768),
    soul_file: $("set-soul").value.trim(),
    agents_file: $("set-agents").value.trim(),
    cam_auto_interval: clamp(Math.round(num("set-cam-interval", 60)), 10, 300),
    cam_auto_default: $("set-cam-auto-default").checked,
    live_camera: $("set-live-camera").checked,
    live_autostart: $("set-live-autostart").checked,
    live_bargein: $("set-live-bargein").checked,
    live_short: $("set-live-short").checked,
    live_captions: $("set-live-captions").checked,
    live_pause_ms: Number($("set-live-pause").value) || 1100,
    live_voice: $("set-live-voice").value || "",
  };
  const oldTerm = {
    enabled: !state.cfg || state.cfg.terminal_enabled !== false,
    cwd: (state.cfg && state.cfg.terminal_cwd) || "",
  };
  try {
    const d = await api("/api/config", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(cfg) });
    state.cfg = d.config;
    state.voiceOn = !!d.config.voice_enabled;
    state.searchOn = !!d.config.search_default;
    if (Number.isFinite(Number(d.config.cam_auto_interval))) {
      livecam.interval = Math.max(10, Math.min(300, Math.round(Number(d.config.cam_auto_interval))));
    }
    if (typeof d.config.cam_auto_default === "boolean") livecam.autoDefault = d.config.cam_auto_default;
    lcSavePrefs();
    liveApplyConfig(d.config);
    lcRender();
    syncTopbarToggles();
    applyWorkspaceLabel();
    closeSettings();
    // Terminal-Konfiguration geändert? Shell mit neuem Startordner neu starten.
    const newTerm = {
      enabled: d.config.terminal_enabled !== false,
      cwd: d.config.terminal_cwd || "",
    };
    if (!newTerm.enabled && term.ws) {
      try { term.ws.close(); } catch {}
      term.ws = null;
      termWrite("\r\n\x1b[33mTerminal ist in den Einstellungen deaktiviert.\x1b[0m\r\n");
    } else if (term.open && (oldTerm.enabled !== newTerm.enabled || oldTerm.cwd !== newTerm.cwd)) {
      termReconnect();
    }
  } catch (e) { alert("Speichern fehlgeschlagen:\n" + e.message); }
}

/* ============================== Terminal (xterm.js + PTY) ============================== */
function termWrite(text) {
  if (term.inst) term.inst.write(text);
}

function termSetConnected(ok) {
  const tab = document.querySelector(".term-tab");
  if (!tab) return;
  const dot = tab.querySelector(".term-dot");
  if (dot) dot.classList.toggle("off", !ok);
  tab.classList.toggle("offline", !ok);
}

function termUrl() {
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  return proto + location.host + "/ws/terminal";
}

function termSend(data) {
  const ws = term.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(new TextEncoder().encode(data)); } catch {}
}

function termSendResize() {
  const ws = term.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN || !term.inst) return;
  try {
    ws.send(JSON.stringify({ t: "r", c: term.inst.cols, r: term.inst.rows }));
  } catch {}
}

function termFit() {
  const pane = $("terminal-pane");
  if (!pane || pane.classList.contains("collapsed")) return;
  if (!term.fit || !term.inst) return;
  try { term.fit.fit(); } catch {}
  termSendResize();
}

function initTerminal() {
  if (term.inst) return true;
  const host = $("terminal");
  if (!host) return false;
  if (typeof window.Terminal !== "function") {
    host.innerHTML = '<div class="term-fallback">xterm.js wurde nicht geladen.<br>' +
      'Bitte <code>web/vendor/xterm.js</code> prüfen und die Seite neu laden.</div>';
    return false;
  }
  try {
    term.inst = new window.Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5000,
      allowTransparency: true,
      theme: {
        background: "#07090d",
        foreground: "#e6edf7",
        cursor: "#22d3ee",
        cursorAccent: "#07090d",
        selectionBackground: "rgba(139,92,246,.35)",
        black: "#1b2230", red: "#fb7185", green: "#34d399", yellow: "#fbbf24",
        blue: "#60a5fa", magenta: "#c084fc", cyan: "#22d3ee", white: "#e6edf7",
        brightBlack: "#5c657a", brightRed: "#fda4af", brightGreen: "#6ee7b7",
        brightYellow: "#fcd34d", brightBlue: "#93c5fd", brightMagenta: "#d8b4fe",
        brightCyan: "#67e8f9", brightWhite: "#ffffff",
      },
    });
    if (window.FitAddon && window.FitAddon.FitAddon) {
      term.fit = new window.FitAddon.FitAddon();
      term.inst.loadAddon(term.fit);
    }
    term.inst.open(host);
    term.inst.onData(d => termSend(d));
    term.inst.onResize(() => termSendResize());
    // Ctrl+Shift+C kopiert die Auswahl wie in VS Code.
    term.inst.attachCustomKeyEventHandler(e => {
      if (e.type === "keydown" && e.ctrlKey && e.shiftKey &&
          e.code === "KeyC" && term.inst.hasSelection()) {
        navigator.clipboard.writeText(term.inst.getSelection()).catch(() => {});
        return false;
      }
      return true;
    });
    term.started = true;
    return true;
  } catch (e) {
    host.innerHTML = '<div class="term-fallback">Terminal konnte nicht gestartet werden: ' +
      esc(e.message) + "</div>";
    return false;
  }
}

function termConnect() {
  if (!initTerminal()) return;
  if (term.ws && (term.ws.readyState === WebSocket.OPEN ||
                  term.ws.readyState === WebSocket.CONNECTING)) return;
  termSetConnected(false);
  let ws;
  try { ws = new WebSocket(termUrl()); }
  catch (e) {
    termWrite("\r\n\x1b[31mVerbindung nicht möglich: " + e.message + "\x1b[0m\r\n");
    return;
  }
  ws.binaryType = "arraybuffer";
  term.ws = ws;
  ws.onopen = () => {
    term.lastError = "";
    termSetConnected(true);
    termSendResize();
    term.inst.focus();
  };
  ws.onmessage = ev => {
    if (!term.inst) return;
    if (typeof ev.data === "string") term.inst.write(ev.data);
    else term.inst.write(new Uint8Array(ev.data));
  };
  ws.onerror = () => {
    term.lastError = "WebSocket-Fehler";
    termSetConnected(false);
  };
  ws.onclose = ev => {
    termSetConnected(false);
    if (term.ws === ws) term.ws = null;
    const hint = term.lastError || (ev.reason ? ev.reason : "");
    termWrite("\r\n\x1b[33m[Terminal getrennt" + (hint ? ": " + hint : "") +
              " — ↻ startet die Shell neu]\x1b[0m\r\n");
  };
}

function termReconnect() {
  if (term.ws) {
    try { term.ws.onclose = null; term.ws.close(); } catch {}
    term.ws = null;
  }
  if (term.inst) { term.inst.reset(); term.inst.clear(); }
  if (state.cfg && state.cfg.terminal_enabled === false) {
    termWrite("\r\n\x1b[33mTerminal ist in den Einstellungen deaktiviert.\x1b[0m\r\n");
    return;
  }
  termConnect();
}

function termClear() {
  if (!term.inst) return;
  term.inst.clear();
  term.inst.focus();
}

function setTerminalOpen(open) {
  const pane = $("terminal-pane");
  if (!pane) return;
  term.open = !!open;
  pane.classList.toggle("collapsed", !open);
  pane.setAttribute("aria-hidden", open ? "false" : "true");
  $("btn-terminal").classList.toggle("on", !!open);
  $("btn-term-status").classList.toggle("on", !!open);
  if (!open) return;
  if (!initTerminal()) return;
  if (state.cfg && state.cfg.terminal_enabled === false) {
    termWrite("\r\n\x1b[33mTerminal ist in den Einstellungen deaktiviert.\x1b[0m\r\n");
  } else if (!term.ws) {
    termConnect();
  }
  const fit = () => { termFit(); if (term.inst) term.inst.focus(); };
  requestAnimationFrame(fit);
  setTimeout(fit, 320);          // nach der Höhen-Animation exakt einpassen
}

function termToggleMax() {
  const pane = $("terminal-pane"), main = $("main");
  if (!pane || !main) return;
  if (!term.open) setTerminalOpen(true);
  term.maxed = !term.maxed;
  pane.classList.toggle("max", term.maxed);
  main.classList.toggle("term-max", term.maxed);
  $("btn-term-max").classList.toggle("on", term.maxed);
  const fit = () => { termFit(); if (term.inst) term.inst.focus(); };
  requestAnimationFrame(fit);
  setTimeout(fit, 320);
}

function wireTerminalResize() {
  const handle = $("terminal-resize"), pane = $("terminal-pane");
  if (!handle || !pane) return;
  let dragging = false, startY = 0, startH = 0;
  handle.addEventListener("pointerdown", e => {
    if (term.maxed) return;
    dragging = true;
    startY = e.clientY;
    startH = pane.getBoundingClientRect().height;
    pane.classList.add("resizing");
    try { handle.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  handle.addEventListener("pointermove", e => {
    if (!dragging) return;
    const maxH = Math.max(180, window.innerHeight * 0.82);
    const h = Math.max(120, Math.min(maxH, startH - (e.clientY - startY)));
    pane.style.height = h + "px";
    termFit();
  });
  const end = e => {
    if (!dragging) return;
    dragging = false;
    pane.classList.remove("resizing");
    try { handle.releasePointerCapture(e.pointerId); } catch {}
    termFit();
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("dblclick", () => {
    pane.style.height = "";
    termFit();
  });
}

function wireTerminal() {
  $("btn-terminal").onclick = () => setTerminalOpen(!term.open);
  $("btn-term-status").onclick = () => setTerminalOpen(!term.open);
  $("btn-term-close").onclick = () => setTerminalOpen(false);
  $("btn-term-clear").onclick = termClear;
  $("btn-term-restart").onclick = termReconnect;
  $("btn-term-max").onclick = termToggleMax;
  wireTerminalResize();
  window.addEventListener("resize", () => { if (term.open) termFit(); });
  window.addEventListener("beforeunload", () => {
    try { if (term.ws) term.ws.close(); } catch {}
  });
}

/* ============================== Sidebar & Modal ============================== */
function isMobile() { return window.matchMedia("(max-width: 980px)").matches; }

function toggleSidebar() {
  if (isMobile()) {
    $("sidebar").classList.toggle("open");
    return;
  }
  $("app").classList.toggle("sidebar-collapsed");
  setTimeout(() => { if (term.open) termFit(); }, 340);
}

function closeMobileSidebar() {
  if (isMobile()) $("sidebar").classList.remove("open");
}

/* ============================== Members-Menü ============================== */
function setMemberMenu(open) {
  const menu = $("member-menu"), trigger = $("member-trigger");
  if (!menu || !trigger) return;
  menu.hidden = !open;
  trigger.setAttribute("aria-expanded", open ? "true" : "false");
}

function toggleMemberMenu() {
  const menu = $("member-menu");
  if (!menu) return;
  if (menu.hidden) {
    setQuickMenu(false);
    if (typeof wakeMenuOpen === "function") wakeMenuOpen(false);
  }
  setMemberMenu(menu.hidden);
  if (!menu.hidden) {
    const first = menu.querySelector(".mm-item, .mm-app-settings");
    if (first) setTimeout(() => first.focus(), 30);
  }
}

/* ============================== Schnellaktionen · 3-Punkt ============================== */
function setQuickMenu(open) {
  const menu = $("quick-menu"), trigger = $("quick-trigger");
  if (!menu || !trigger) return;
  if (open && typeof cmdPanelClose === "function") cmdPanelClose();
  menu.hidden = !open;
  trigger.setAttribute("aria-expanded", open ? "true" : "false");
}

function toggleQuickMenu() {
  const menu = $("quick-menu");
  if (!menu) return;
  if (menu.hidden) {
    setMemberMenu(false);
    if (typeof wakeMenuOpen === "function") wakeMenuOpen(false);
  }
  setQuickMenu(menu.hidden);
  if (!menu.hidden) {
    const first = menu.querySelector(".quick-item");
    if (first) setTimeout(() => first.focus(), 20);
  }
}

/* ============================== Mitgliederbereich (lokal) ============================== */
let toastTimer = null;
function showToast(message) {
  const el = $("toast");
  if (!el) return;
  el.textContent = String(message || "");
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

function closeMemberArea() {
  const el = $("member-area");
  if (!el) return;
  el.classList.add("hidden");
  el.setAttribute("aria-hidden", "true");
}

function memberGallerySources() {
  const out = [];
  document.querySelectorAll("#messages img.thumb").forEach((img, i) => {
    if (img.src) out.push({ src: img.src, label: "Chat-Bild " + (i + 1) });
  });
  const isImage = /\.(png|jpe?g|webp|gif|bmp)$/i;
  (state.notes || []).forEach(n => {
    if (!isImage.test(n.name || "")) return;
    out.push({
      src: "/api/notes/raw?name=" + encodeURIComponent(n.name),
      label: n.name,
    });
  });
  return out;
}

function renderMemberOverview() {
  const sessions = (state.sessions || []).length;
  const notes = (state.notes || []).length;
  const images = memberGallerySources().length;
  if ($("ma-stat-sessions")) $("ma-stat-sessions").textContent = sessions;
  if ($("ma-stat-notes")) $("ma-stat-notes").textContent = notes;
  if ($("ma-stat-images")) $("ma-stat-images").textContent = images;

  const notices = [];
  const ai = ($("ai-status-txt") || {}).textContent;
  if (ai && ai.trim()) {
    notices.push({
      ok: $("ai-status") && $("ai-status").classList.contains("ok"),
      title: ai.trim(),
      sub: "Lokales Modell · Status aus der Statusleiste",
    });
  }
  const t4f = ($("t4f-status") || {}).textContent;
  if (t4f && t4f.trim()) {
    notices.push({
      ok: $("t4f-status") && $("t4f-status").classList.contains("ok"),
      title: "TTSForFree: " + t4f.replace(/\s+/g, " ").trim().slice(0, 150),
      sub: "Cloud-Stimme · der API-Key bleibt auf dem Server",
    });
  }
  const mcu = ($("mcu-support") || {}).textContent;
  if (mcu && mcu.trim()) {
    notices.push({
      ok: $("mcu-support") && $("mcu-support").classList.contains("ok"),
      title: "MCU: " + mcu.replace(/\s+/g, " ").trim().slice(0, 150),
      sub: "Browser-Spracheingabe · Standard-Mikrofon",
    });
  }
  const ws = ($("sb-workspace") || {}).textContent;
  if (ws && ws.trim()) {
    notices.push({ ok: true, title: ws.trim(), sub: "Lokale Ablage · keine externe Navigation" });
  }

  const box = $("ma-notice-list");
  if (!box) return;
  if (!notices.length) {
    box.innerHTML = '<div class="ma-notice"><span class="dot ok"></span><div><b>Nacke*Dei ist bereit.</b><small>Keine externen Benachrichtigungen.</small></div></div>';
    return;
  }
  box.innerHTML = notices.map(n =>
    '<div class="ma-notice"><span class="dot ' + (n.ok ? "ok" : "loading") + '"></span><div><b>' +
    esc(n.title) + '</b><small>' + esc(n.sub) + "</small></div></div>"
  ).join("");
}

function renderMemberGallery() {
  const grid = $("ma-gallery-grid");
  if (!grid) return;
  const items = memberGallerySources();
  if (!items.length) {
    grid.innerHTML = '<div class="ma-empty">Noch keine Bilder.<br>Hänge im Chat ein Bild an oder lege eine Bilddatei in der Ablage ab.</div>';
    return;
  }
  grid.innerHTML = "";
  items.slice(0, 60).forEach(item => {
    const fig = document.createElement("figure");
    fig.className = "ma-shot";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.title = item.label;
    const img = document.createElement("img");
    img.src = item.src;
    img.alt = item.label;
    img.loading = "lazy";
    btn.appendChild(img);
    btn.onclick = () => window.open(item.src, "_blank");
    const cap = document.createElement("figcaption");
    cap.textContent = item.label;
    fig.append(btn, cap);
    grid.appendChild(fig);
  });
}

function renderMemberNotes() {
  const box = $("ma-notes-list");
  if (!box) return;
  if (!(state.notes || []).length) {
    box.innerHTML = '<div class="ma-empty">Noch keine Notizen.<br>Nacke*Dei kann Dateien über [[SCHREIBE]] in der Ablage anlegen.</div>';
    return;
  }
  box.innerHTML = "";
  state.notes.forEach(n => {
    const row = document.createElement("div");
    row.className = "ma-row";
    row.innerHTML = '<svg class="ic sm"><use href="#i-file"/></svg><div class="ma-row-body"><b></b><small></small></div><button class="ma-row-act" type="button">Öffnen</button>';
    row.querySelector("b").textContent = n.name;
    row.querySelector("small").textContent = n.bytes + " Bytes · " + n.mtime;
    const open = () => window.open("/api/notes/download?name=" + encodeURIComponent(n.name), "_blank");
    row.querySelector("button").onclick = open;
    row.onclick = e => { if (!e.target.closest("button")) open(); };
    box.appendChild(row);
  });
}

function renderMemberSessions() {
  const box = $("ma-sessions-list");
  if (!box) return;
  if (!(state.sessions || []).length) {
    box.innerHTML = '<div class="ma-empty">Noch keine Unterhaltungen.</div>';
    return;
  }
  box.innerHTML = "";
  state.sessions.forEach(s => {
    const row = document.createElement("div");
    row.className = "ma-row";
    row.innerHTML = '<svg class="ic sm"><use href="#i-chat"/></svg><div class="ma-row-body"><b></b><small></small></div><button class="ma-row-act" type="button">Öffnen</button>';
    row.querySelector("b").textContent = s.title || "(ohne Titel)";
    row.querySelector("small").textContent = (s.count || 0) + " Nachrichten" + (s.updated ? " · " + s.updated : "");
    const open = () => {
      closeMemberArea();
      loadSession(s.id).catch(e => showToast("Laden fehlgeschlagen: " + e.message));
    };
    row.querySelector("button").onclick = open;
    row.onclick = e => { if (!e.target.closest("button")) open(); };
    box.appendChild(row);
  });
}

function setMemberAreaTab(tab) {
  const names = ["overview", "gallery", "notes", "sessions", "settings"];
  if (!names.includes(tab)) tab = "overview";
  document.querySelectorAll("#member-area .ma-tab").forEach(b => {
    const on = b.dataset.maTab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.querySelectorAll("#member-area .ma-panel").forEach(p => {
    p.hidden = p.dataset.maPanel !== tab;
  });
  if (tab === "gallery") renderMemberGallery();
  if (tab === "notes") renderMemberNotes();
  if (tab === "sessions") renderMemberSessions();
  if (tab === "overview") renderMemberOverview();
}

async function openMemberArea(tab = "overview", focusId = "") {
  const el = $("member-area");
  if (!el) return;
  setMemberMenu(false);
  setQuickMenu(false);
  el.classList.remove("hidden");
  el.setAttribute("aria-hidden", "false");
  await Promise.allSettled([loadNotes(), loadSessions()]);
  setMemberAreaTab(tab);
  if (focusId) {
    setTimeout(() => {
      const target = $(focusId);
      if (!target) return;
      target.scrollIntoView({ block: "center", behavior: "smooth" });
      target.classList.add("flash");
      setTimeout(() => target.classList.remove("flash"), 1600);
    }, 80);
  } else {
    setTimeout(() => {
      const active = el.querySelector(".ma-tab.active");
      if (active) active.focus();
    }, 30);
  }
}

function memberAction(action) {
  switch (action) {
    case "gallery": openMemberArea("gallery"); break;
    case "notes": openMemberArea("notes"); break;
    case "sessions": openMemberArea("sessions"); break;
    case "settings": openSettings(); break;
    case "subscriptions": openSettingsAt("sec-ttsforfree"); break;
    case "notifications": openMemberArea("overview", "ma-notifications"); break;
    case "profile":
    case "account": openMemberArea("overview", "ma-profile"); break;
    case "rewards":
    case "activity": openMemberArea("overview", "ma-stats"); break;
    case "public": openMemberArea("overview", "ma-share"); break;
    case "logout": localLogout(); break;
  }
}

function localLogout() {
  if (!confirm("Lokale Sitzung abmelden?\n\nDie Unterhaltung bleibt gespeichert. Die Ansicht wird zurückgesetzt.")) return;
  stopChatTtsPollers();
  stopAudio();
  state.sid = null;
  state.title = "Neue Unterhaltung";
  $("messages").innerHTML = "";
  $("top-title").textContent = "Neue Unterhaltung";
  closeMemberArea();
  closeSettings();
  loadSessions();
  showToast("Lokal abgemeldet · neue Unterhaltung");
}

function openSettingsAt(sectionId) {
  closeMemberArea();
  openSettings();
  if (!sectionId) return;
  const target = $(sectionId);
  if (!target) return;
  const pane = target.closest(".set-pane");
  if (pane) settingsShowPane(pane.dataset.pane);
  setTimeout(() => {
    target.scrollIntoView({ block: "start", behavior: "smooth" });
    target.classList.add("flash");
    setTimeout(() => target.classList.remove("flash"), 1700);
  }, 180);
}

function closeSettings() {
  if (mcu.test) mcuStop({ manual: false });
  $("settings-modal").classList.add("hidden");
  t4fClose();
  // Eine gerade laufende lokale Stimm-Vorschau gehört zum Dialog.
  if (audioState.wrap === $("tts-preview-player")) stopAudio();
}

/* ============================== Status ============================== */
let statusTimer = null;
function startHealth() {
  clearInterval(statusTimer);
  const tick = async () => {
    try {
      const h = await api("/api/health");
      const dot = $("ai-status"), txt = $("ai-status-txt");
      if (h.online && h.ready) { dot.className = "dot ok"; txt.textContent = h.model + " bereit"; }
      else if (h.online) { dot.className = "dot loading"; txt.textContent = "Modell wird geladen … (kann dauern)"; }
      else { dot.className = "dot off"; txt.textContent = "KI offline · bitte start.sh ausführen"; }
    } catch { $("ai-status").className = "dot off"; $("ai-status-txt").textContent = "Server offline"; }
  };
  tick(); statusTimer = setInterval(tick, 3000);
}

/* ============================== Init ============================== */
function wire() {
  const msgBox = $("messages");
  msgBox.addEventListener("click", e => {
    const btn = e.target.closest(".msg-menu-btn");
    if (!btn) return;
    const wrap = btn.closest(".msg");
    if (!wrap) return;
    e.preventDefault();
    e.stopPropagation();
    openMsgMenu(wrap, btn);
  });
  msgBox.addEventListener("keydown", e => {
    const btn = e.target.closest(".msg-menu-btn");
    if (!btn) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openMsgMenu(btn.closest(".msg"), btn);
    }
  });
  msgBox.addEventListener("scroll", () => {
    if (msgMenuEl && !msgMenuEl.hidden) closeMsgMenu(false);
  }, { passive: true });
  window.addEventListener("resize", () => {
    if (msgMenuEl && !msgMenuEl.hidden) closeMsgMenu(false);
  });
  document.addEventListener("click", e => {
    if (msgMenuEl && !msgMenuEl.hidden &&
        !e.target.closest("#msg-menu") && !e.target.closest(".msg-menu-btn")) {
      closeMsgMenu(false);
    }
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && msgMenuEl && !msgMenuEl.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeMsgMenu(true);
    }
  }, true);
  $("btn-send").onclick = () => send();
  $("btn-stop").onclick = () => { stopAudio(); state.ctrl?.abort(); };
  $("btn-attach").onclick = () => $("file-input").click();
  $("file-input").onchange = e => { readImages(e.target.files); e.target.value = ""; };
  $("btn-new").onclick = newSession;
  $("btn-refresh-notes").onclick = loadNotes;
  $("btn-settings").onclick = openSettings;
  $("settings-x").onclick = closeSettings;
  $("set-cancel").onclick = closeSettings;
  $("settings-modal").addEventListener("click", e => {
    if (e.target === $("settings-modal")) closeSettings();
  });
  $("set-save").onclick = saveSettings;
  $("set-search").oninput = () => settingsApplySearch($("set-search").value);
  $("set-search").addEventListener("keydown", e => {
    if (e.key === "Escape" && e.target.value) {
      e.preventDefault();
      e.stopPropagation();
      e.target.value = "";
      settingsApplySearch("");
    }
  });
  document.querySelectorAll("#set-nav .set-nav-item").forEach(btn => {
    btn.onclick = () => settingsShowPane(btn.dataset.pane);
  });
  $("mcp-save").onclick = saveMcp;
  $("mcp-add").onclick = addMcpCard;
  $("set-rate").oninput = () => {
    const v = ttsRatePercent($("set-rate").value);
    $("rate-out").textContent = ttsRateText(v);
  };
  $("tts-preview").onclick = ttsPreview;

  /* MCU · Mikrofon */
  $("btn-mcu").onclick = () => {
    if (mcu.active || mcu.starting) mcuStop({ manual: true });
    else mcuStart();
  };
  $("mcu-stop").onclick = () => {
    if (wake.phase === "dictating") wakeStopDictation("manual");
    else mcuStop({ manual: true });
  };
  $("mcu-dismiss").onclick = () => mcuHidePanel();
  $("mcu-permission").onclick = async () => {
    const ok = await mcuRequestPermission();
    if (ok && wake.enabled && wake.phase === "error" && !mcu.active) wakeRestartStream();
  };
  $("mcu-refresh-devices").onclick = () => mcuListDevices();
  $("mcu-test").onclick = () => {
    if (mcu.active || mcu.starting) mcuStop({ manual: true });
    mcuStart({ test: true });
  };
  $("mcu-test-stop").onclick = () => mcuStop({ manual: true });
  $("set-mcu-lang").onchange = () => {
    mcu.lang = $("set-mcu-lang").value || "de-DE";
    mcuSavePrefs();
    mcuSetSettingsStatus("", "MCU-Sprache: " + mcu.lang);
    if (wake.enabled && (wake.phase === "listening" || wake.phase === "arming")) wakeRestartStream();
  };
  $("set-mcu-autosend").onchange = () => {
    mcu.autoSend = $("set-mcu-autosend").checked;
    mcuSavePrefs();
  };
  $("set-mcu-device").onchange = () => {
    mcu.deviceId = $("set-mcu-device").value || "";
    mcuSavePrefs();
    mcuListDevices();
    if (mcu.active || mcu.starting) {
      mcuSetSettingsStatus("", "Mikrofon gewechselt – gilt beim nächsten MCU-Start.");
    }
    if (wake.enabled) wakeRestartStream();
  };
  $("set-wake-enabled").onchange = () => wakeSetEnabled($("set-wake-enabled").checked);
  $("btn-wake").onclick = () => {
    if (wake.phase === "dictating") { wakeStopDictation("manual"); return; }
    if (wake.enabled && (wake.phase === "error" || wake.phase === "paused")) {
      if (wake.phase === "paused" && (mcu.active || mcu.starting)) {
        showToast("MCU ist aktiv – der Sprachbefehl bleibt pausiert.");
        return;
      }
      wakeSetEnabled(true);
      return;
    }
    wakeSetEnabled(!wake.enabled);
  };

  /* Live-Kamera · Iriun */
  $("btn-cam").onclick = () => lcShow($("livecam").hidden);
  $("lc-close").onclick = () => lcShow(false);
  $("lc-toggle").onclick = lcToggle;
  $("lc-start").onclick = () => lcStart();
  $("lc-iriun").onclick = lcStartIriun;
  $("lc-snap").onclick = lcSnapAttach;
  $("lc-analyze").onclick = lcAnalyze;
  $("lc-auto").onclick = () => lcSetAuto(!livecam.auto);
  $("lc-device").onchange = () => {
    livecam.deviceId = $("lc-device").value || "";
    lcSavePrefs();
    if (livecam.running) { lcStop({ silent: true }); lcStart(livecam.deviceId); }
  };
  $("set-cam-device").onchange = () => {
    livecam.deviceId = $("set-cam-device").value || "";
    lcSavePrefs();
    if (livecam.running) { lcStop({ silent: true }); lcStart(livecam.deviceId); }
  };
  $("set-cam-interval").onchange = () => {
    const v = parseInt($("set-cam-interval").value, 10) || 60;
    livecam.interval = Math.max(10, Math.min(300, v));
    lcSavePrefs();
    if (livecam.auto) { lcSetAuto(false); lcSetAuto(true); }
    else lcRender();
  };
  $("set-cam-auto-default").onchange = () => {
    livecam.autoDefault = $("set-cam-auto-default").checked;
    lcSavePrefs();
    lcRender();
  };
  $("cam-open").onclick = () => { closeSettings(); lcShow(true); };
  $("cam-start-iriun").onclick = lcStartIriun;
  $("cam-stop-iriun").onclick = lcStopIriun;
  $("cam-refresh").onclick = async () => {
    await lcListDevices();
    await lcRefreshStatus();
    showToast("Kamera-Status aktualisiert");
  };

  /* LIVE-Gespräch · hören · sehen · sprechen */
  $("btn-live").onclick = () => {
    if (!live.on) liveSetEnabled(true);
    else liveSetMinimized(!live.minimized);
  };
  $("live-stop").onclick = e => { e.stopPropagation(); liveSetEnabled(false); };
  $("live-panel").onclick = () => liveSetMinimized(false);
  $("live-open").onclick = () => { closeSettings(); liveSetEnabled(true); };
  $("live-close").onclick = () => liveSetEnabled(false);
  $("lv-end").onclick = () => liveSetEnabled(false);
  $("lv-min").onclick = () => liveSetMinimized(true);
  $("lv-mute").onclick = () => liveSetMuted(!live.muted);
  $("lv-cam-btn").onclick = () => liveToggleCamera();
  $("lv-cc").onclick = () => liveToggleCaptions();
  $("lv-orb-hit").onclick = () => liveOrbTap();
  $("lv-voice").onchange = () => liveSetVoice($("lv-voice").value);
  $("set-live-camera").onchange = () => {
    live.imageOn = $("set-live-camera").checked;
    liveSavePrefs();
    if (live.imageOn && live.on) liveEnsureCamera();
    liveRender();
  };
  $("set-live-autostart").onchange = () => {
    live.autoStart = $("set-live-autostart").checked;
    liveSavePrefs();
  };
  $("set-live-bargein").onchange = () => {
    live.bargeIn = $("set-live-bargein").checked;
    liveSavePrefs();
    liveRender();
  };
  $("set-live-captions").onchange = () => {
    live.captions = $("set-live-captions").checked;
    liveSavePrefs();
    liveRender();
  };
  $("set-live-pause").onchange = () => {
    live.pauseMs = Number($("set-live-pause").value) || 1100;
    liveSavePrefs();
  };

  /* Members-Menü · alles bleibt lokal */
  $("member-bell").onclick = () => {
    setMemberMenu(false);
    openMemberArea("overview", "ma-notifications");
  };
  $("member-trigger").onclick = e => {
    e.stopPropagation();
    toggleMemberMenu();
  };
  $("member-app-settings").onclick = () => {
    setMemberMenu(false);
    openSettings();
  };
  $("member-menu").addEventListener("click", e => {
    const item = e.target.closest("[data-mm]");
    if (!item) return;
    setMemberMenu(false);
    memberAction(item.dataset.mm);
  });

  /* Mitgliederbereich */
  $("member-area-x").onclick = closeMemberArea;
  $("member-area").addEventListener("click", e => {
    if (e.target === $("member-area")) closeMemberArea();
  });
  document.querySelectorAll("#member-area .ma-tab").forEach(b => {
    b.onclick = () => setMemberAreaTab(b.dataset.maTab);
  });
  document.querySelectorAll("#ma-settings [data-sec]").forEach(b => {
    b.onclick = () => openSettingsAt(b.dataset.sec);
  });
  $("ma-export").onclick = () => {
    if (state.sid) window.open("/api/session/download?id=" + encodeURIComponent(state.sid));
    else showToast("Noch keine Unterhaltung zum Exportieren.");
  };
  $("ma-open-gallery").onclick = () => setMemberAreaTab("gallery");
  $("ma-open-notes").onclick = () => setMemberAreaTab("notes");
  $("ma-open-settings").onclick = () => { closeMemberArea(); openSettings(); };
  $("ma-gallery-refresh").onclick = async () => {
    await Promise.allSettled([loadNotes()]);
    renderMemberGallery();
  };
  $("ma-notes-refresh").onclick = async () => {
    await loadNotes();
    renderMemberNotes();
  };
  $("ma-sessions-refresh").onclick = async () => {
    await loadSessions();
    renderMemberSessions();
  };

  /* Agenten */
  $("btn-agent-new").onclick = () => openAgentModal();
  $("agent-x").onclick = closeAgentModal;
  $("agent-cancel").onclick = closeAgentModal;
  $("agent-save").onclick = saveAgent;
  $("agent-mcp-all").onclick = () => {
    document.querySelectorAll("#agent-mcp-list input[type=checkbox]").forEach(input => {
      if (!input.disabled) input.checked = true;
    });
  };
  $("agent-mcp-none").onclick = () => {
    document.querySelectorAll("#agent-mcp-list input[type=checkbox]").forEach(input => {
      if (!input.disabled) input.checked = false;
    });
  };
  $("agent-modal").addEventListener("click", e => {
    if (e.target === $("agent-modal")) closeAgentModal();
  });
  $("top-agent").onclick = () => setActiveAgent(null);

  /* Seitenleisten-Navigation (wie Einstellungen gegliedert) */
  const navActions = {
    settings: () => openSettings(),
    terminal: () => setTerminalOpen(true),
    member: () => openMemberArea("overview"),
    live: () => liveSetEnabled(true),
  };
  document.querySelectorAll("#sidebar [data-nav]").forEach(btn => {
    btn.onclick = () => {
      closeMobileSidebar();
      const action = navActions[btn.dataset.nav];
      if (action) action();
    };
  });

  /* Schnellaktionen · 3-Punkt-Drop-up */
  $("quick-trigger").onclick = e => {
    e.stopPropagation();
    toggleQuickMenu();
  };
  $("quick-menu").addEventListener("click", e => {
    const item = e.target.closest(".quick-item");
    if (!item) return;
    if (item.id === "quick-commands") {
      e.stopPropagation();
      setQuickMenu(false);
      cmdPanelOpen($("quick-trigger"));
      return;
    }
    setQuickMenu(false);
    $("input").value = item.dataset.q || "";
    $("input").focus();
    if (state.imgs.length) send();
  });
  $("quick-menu").addEventListener("keydown", e => {
    const items = [...$("quick-menu").querySelectorAll(".quick-item")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault(); items[(i + 1 + items.length) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault(); items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault(); items[items.length - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault(); setQuickMenu(false); $("quick-trigger").focus();
    }
  });

  /* Wake-Wort-Auswahl · Vorgaben, aktuelles Wort und Custom */
  $("wake-word-trigger").onclick = e => {
    e.stopPropagation();
    wakeMenuToggle();
  };
  $("wake-word-options").addEventListener("click", e => {
    const item = e.target.closest("[data-wake-word]");
    if (!item) return;
    wakeApplyWord(item.dataset.wakeWord);
    wakeMenuOpen(false);
    $("wake-word-trigger").focus();
  });
  $("wake-custom-open").onclick = () => wakeCustomShow(true);
  $("wake-custom-cancel").onclick = () => {
    wakeCustomShow(false);
    $("wake-custom-open").focus();
  };
  $("wake-custom-form").addEventListener("submit", e => {
    e.preventDefault();
    const input = $("wake-custom-input");
    const raw = input ? input.value : "";
    const W = window.WakeWord;
    const clean = W && typeof W.sanitize === "function" ? W.sanitize(raw) : raw.trim();
    const hint = $("wake-custom-hint");
    if (!clean || !/[\p{L}\p{N}]/u.test(clean)) {
      if (hint) {
        hint.textContent = "Bitte einen hörbaren Befehl mit Buchstaben eingeben.";
        hint.classList.add("err");
      }
      if (input) input.focus();
      return;
    }
    wakeApplyWord(clean);
    wakeMenuOpen(false);
    $("wake-word-trigger").focus();
  });
  $("wake-word-menu").addEventListener("keydown", e => {
    if (e.target.closest("#wake-custom-form")) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...$("wake-word-menu").querySelectorAll(".wake-menu-item")];
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    const next = e.key === "ArrowDown"
      ? (i + 1) % items.length
      : (i <= 0 ? items.length - 1 : i - 1);
    items[next].focus();
  });
  document.addEventListener("click", e => {
    const menu = $("wake-word-menu");
    if (!menu || menu.hidden) return;
    if (e.target.closest(".wake-select-wrap")) return;
    wakeMenuOpen(false);
  });
  $("member-menu").addEventListener("keydown", e => {
    const items = [...$("member-menu").querySelectorAll(".mm-item, .mm-app-settings")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault(); items[(i + 1 + items.length) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault(); items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault(); items[items.length - 1]?.focus();
    }
  });
  document.addEventListener("click", e => {
    if (!e.target.closest("#member-bar")) setMemberMenu(false);
    if (!e.target.closest("#quick-menu") && !e.target.closest("#quick-trigger")) setQuickMenu(false);
  });

  $("btn-voice").onclick = async () => {
    state.voiceOn = !state.voiceOn;
    if (!state.voiceOn) stopAudio();   // 🔊 aus = laufende Wiedergabe sofort stoppen
    syncTopbarToggles();
    await api("/api/config", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ voice_enabled: state.voiceOn }) });
  };
  $("btn-search").onclick = async () => {
    state.searchOn = !state.searchOn;
    syncTopbarToggles();
    await api("/api/config", { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ search_default: state.searchOn }) });
  };
  $("btn-export").onclick = () => { if (state.sid) window.open("/api/session/download?id=" + encodeURIComponent(state.sid)); };

  $("btn-stop-all").onclick = () => {
    if (!confirm("KI-Modell und Chat-Server beenden? (Zum Wiederstart: start.sh)")) return;
    fetch("/shutdown", { method: "POST" }).finally(() => {
      document.body.innerHTML = '<p style="text-align:center;margin-top:20vh">Gestoppt. Du kannst dieses Fenster schließen.</p>';
    });
  };
  $("btn-menu").onclick = toggleSidebar;
  $("btn-collapse").onclick = toggleSidebar;
  wireTerminal();
  wireTtsForFree();

  $("btn-commands").onclick = e => {
    e.stopPropagation();
    cmdPanelToggle($("btn-commands"));
  };
  $("cmd-panel-x").onclick = () => cmdPanelClose();
  $("cmd-action").onchange = cmdActionText;
  $("cmd-form").addEventListener("submit", e => {
    e.preventDefault();
    const phrase = $("cmd-phrase").value;
    const action = $("cmd-action").value;
    const text = $("cmd-text").value;
    if (!cmdAdd(phrase, action, text)) {
      $("cmd-phrase").focus();
      return;
    }
    $("cmd-phrase").value = "";
    $("cmd-text").value = "";
    $("cmd-phrase").focus();
  });
  $("cmd-list").addEventListener("click", e => {
    const btn = e.target.closest("[data-cmd-id]");
    if (!btn) return;
    cmdRemove(btn.dataset.cmdId);
  });
  document.addEventListener("click", e => {
    const panel = $("cmd-panel");
    if (!panel || panel.hidden) return;
    if (e.target.closest("#cmd-panel, #btn-commands, #quick-commands")) return;
    cmdPanelClose();
  });
  window.addEventListener("resize", () => {
    const panel = $("cmd-panel");
    if (!panel || panel.hidden) return;
    cmdPanelPlace(cmdAnchor || $("quick-trigger"));
  });
  window.addEventListener("resize", () => {
    const input = $("input");
    if (input) input.placeholder = inputPlaceholder(activeAgent());
  });

  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      const panel = $("cmd-panel");
      if (panel && !panel.hidden) {
        cmdPanelClose();
        ($("quick-trigger") || $("btn-commands"))?.focus();
        return;
      }
      const wakeMenu = $("wake-word-menu");
      if (wakeMenu && !wakeMenu.hidden) {
        const form = $("wake-custom-form");
        if (form && !form.hidden) {
          wakeCustomShow(false);
          $("wake-custom-open").focus();
        } else {
          wakeMenuOpen(false);
          $("wake-word-trigger").focus();
        }
        return;
      }
      const quick = $("quick-menu");
      if (quick && !quick.hidden) {
        setQuickMenu(false);
        $("quick-trigger").focus();
        return;
      }
      const menu = $("member-menu");
      if (menu && !menu.hidden) {
        setMemberMenu(false);
        $("member-trigger").focus();
        return;
      }
      if (!$("agent-modal").classList.contains("hidden")) { closeAgentModal(); return; }
      if (!$("member-area").classList.contains("hidden")) { closeMemberArea(); return; }
      if (!$("settings-modal").classList.contains("hidden")) { closeSettings(); return; }
      if (live.on) { liveSetEnabled(false); return; }
      if ($("livecam") && !$("livecam").hidden) { lcShow(false); return; }
      if (wake.phase === "dictating") { wakeStopDictation("manual"); return; }
      if (wake.enabled && (wake.phase === "listening" || wake.phase === "arming")) {
        wakeSetEnabled(false);
        return;
      }
      if (mcu.active || mcu.starting) { mcuStop({ manual: true }); return; }
      closeMobileSidebar();
      return;
    }
    if (e.ctrlKey && !e.altKey && !e.shiftKey &&
        (e.code === "Backquote" || e.key === "`")) {
      e.preventDefault();
      setTerminalOpen(!term.open);
    }
  });

  // Mobile: Klick außerhalb der ausgeklappten Seitenleiste schließt sie.
  document.addEventListener("click", e => {
    if (!isMobile()) return;
    const sb = $("sidebar");
    if (!sb.classList.contains("open")) return;
    if (sb.contains(e.target) || e.target.closest("#btn-menu")) return;
    sb.classList.remove("open");
  });

  const ta = $("input");
  ta.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
  ta.addEventListener("dragover", e => e.preventDefault());
  ta.addEventListener("drop", e => { e.preventDefault(); if (e.dataTransfer.files.length) readImages(e.dataTransfer.files); });
  ta.addEventListener("input", () => {
    if (mcu.active && !mcu.writing) {
      mcu.baseText = ta.value;
      mcu.finalText = "";
      mcu.interim = "";
    }
    ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 140) + "px";
  });
  ta.addEventListener("paste", e => {
    for (const it of e.clipboardData.items)
      if (it.type.startsWith("image/")) { readImages([it.getAsFile()]); break; }
  });

}

async function init() {
  wire();
  mcuInit();
  liveLoadPrefs();
  liveRender();
  wakeInit();
  lcInit();
  const s = await api("/api/state");
  state.cfg = s.config;
  state.voiceOn = !!s.config.voice_enabled;
  state.searchOn = !!s.config.search_default;
  initSidebarCats();
  lcApplyConfig(s.config);
  liveApplyConfig(s.config);
  syncTopbarToggles();
  applyWorkspaceLabel();
  let savedAgent = null;
  try { savedAgent = localStorage.getItem(AGENT_ACTIVE_KEY); } catch {}
  const last = s.config.last_session;
  let restoredSession = false;
  if (last && (s.sessions || []).some(x => x.id === last)) {
    try { await loadSession(last); restoredSession = true; } catch {}
  }
  if (!restoredSession && savedAgent && agentById(savedAgent)) {
    setActiveAgent(savedAgent, { silent: true, sync: false });
  }
  renderAgents();
  updateAgentUI();
  if (!state.sessions.length) await loadSessions();
  loadSessions(); loadNotes();
  t4fResumePending();
  startHealth();
  if (live.autoStart) {
    setTimeout(() => {
      if (live.autoStart && !live.on && !mcu.active && !mcu.starting) liveSetEnabled(true);
    }, 2400);
  }
  window.addEventListener("pagehide", () => {
    stopChatTtsPollers();
    liveSetEnabled(false, { silent: true, noWake: true });
    wakeShutdown();
    mcuStop({ manual: false, noWake: true });
    lcStop({ silent: true });
    lcStopAuto();
    if (livecam.pollTimer) clearInterval(livecam.pollTimer);
    livecam.pollTimer = null;
  });
}
init().catch(e => alert("Startfehler: " + e.message));

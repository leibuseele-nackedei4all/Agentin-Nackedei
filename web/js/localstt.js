/* Lokale Spracherkennung im Browser
 *
 * Nimmt den Ton eines vorhandenen Mikrofon-Streams (getUserMedia, inkl.
 * ausgewähltem Bluetooth-Headset) per Web Audio auf, wandelt ihn in
 * 16-kHz-PCM, schneidet per VAD Sprachsegmente heraus und schickt diese an
 * /api/stt (faster-whisper auf dem lokalen Server). Kein Web-Speech-Dienst,
 * kein Cloud-STT, kein Konflikt mit einem zweiten Mikrofonzugriff.
 *
 * Die Rec-Klasse verhält sich wie SpeechRecognition (onstart/onresult/
 * onerror/onend), liefert aber nur finale Ergebnisse (kein interim).
 * DOM-freie Teile (Resampler, Segmenter, base64, makeResultEvent) sind auch
 * in Node testbar (tests/localstt.test.mjs).
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.LocalSTT = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TARGET_RATE = 16000;

  /* ------------------------------ Resampling (Float32 -> Int16, 16 kHz) */
  function Resampler(inRate, outRate) {
    this.inRate = Math.max(1, Number(inRate) || 48000);
    this.outRate = Math.max(1, Number(outRate) || TARGET_RATE);
    this.ratio = this.inRate / this.outRate;
    this._carry = new Float32Array(0);
    this._pos = 0;
  }

  Resampler.prototype.process = function (input) {
    if (!input || !input.length) return new Int16Array(0);
    const carry = this._carry;
    const buf = new Float32Array(carry.length + input.length);
    buf.set(carry, 0);
    buf.set(input, carry.length);
    const out = [];
    let p = this._pos;
    const last = buf.length - 1;
    while (p < last) {
      const i0 = Math.floor(p);
      const frac = p - i0;
      const a = buf[i0];
      const b = buf[Math.min(i0 + 1, last)];
      const v = a + (b - a) * frac;
      const clamped = v < -1 ? -1 : v > 1 ? 1 : v;
      out.push(Math.round(clamped * 32767));
      p += this.ratio;
    }
    const start = Math.floor(p);
    if (start >= buf.length) {
      this._carry = new Float32Array(0);
      this._pos = 0;
    } else {
      this._carry = buf.slice(start);
      this._pos = p - start;
    }
    return Int16Array.from(out);
  };

  /* ------------------------------ VAD-Segmentierung
   * Erkennt Sprachblöcke über einen RMS-Gate mit langsam adaptierendem
   * Rauschpegel. Vorlauf (Pre-Roll) verhindert abgeschnittene Wortanfänge,
   * 600 ms Stille beenden ein Segment, max. 7 s pro Anfrage. */
  function Segmenter(opts) {
    opts = opts || {};
    this.sampleRate = opts.sampleRate || TARGET_RATE;
    this.frameMs = opts.frameMs || 20;
    this.frameLen = Math.max(1, Math.round(this.sampleRate * this.frameMs / 1000));
    this.startFrames = Math.max(1, Math.round((opts.startMs == null ? 40 : opts.startMs) / this.frameMs));
    this.silenceFrames = Math.max(1, Math.round((opts.silenceMs == null ? 600 : opts.silenceMs) / this.frameMs));
    this.preRollFrames = Math.max(0, Math.round((opts.preRollMs == null ? 300 : opts.preRollMs) / this.frameMs));
    this.tailFrames = Math.max(1, Math.round((opts.tailMs == null ? 150 : opts.tailMs) / this.frameMs));
    this.minSpeechMs = opts.minSpeechMs == null ? 100 : opts.minSpeechMs;
    this.maxSpeechMs = opts.maxSpeechMs == null ? 7000 : opts.maxSpeechMs;
    this.threshold = opts.threshold == null ? 0.012 : opts.threshold;
    this.onSegment = opts.onSegment || null;
    this.onSpeechStart = opts.onSpeechStart || null;
    this.onSpeechEnd = opts.onSpeechEnd || null;
    this.noise = 0.004;
    this._frameBuf = new Int16Array(this.frameLen);
    this._fill = 0;
    this.reset();
  }

  Segmenter.prototype.reset = function () {
    this._recent = [];
    this._loudFrames = 0;
    this._inSpeech = false;
    this._speechFrames = [];
    this._speechCount = 0;
    this._silenceCount = 0;
    this._fill = 0;
  };

  Segmenter.prototype.gate = function () {
    return Math.max(this.threshold, Math.min(0.07, this.noise * 2.2 + 0.005));
  };

  Segmenter.prototype._rms = function (frame) {
    let sum = 0;
    const n = frame.length;
    for (let i = 0; i < n; i++) {
      const v = frame[i] / 32768;
      sum += v * v;
    }
    return Math.sqrt(sum / n);
  };

  Segmenter.prototype.push = function (samples) {
    if (!samples || !samples.length) return;
    let offset = 0;
    while (offset < samples.length) {
      const need = this.frameLen - this._fill;
      const take = Math.min(need, samples.length - offset);
      this._frameBuf.set(samples.subarray(offset, offset + take), this._fill);
      this._fill += take;
      offset += take;
      if (this._fill === this.frameLen) {
        const frame = this._frameBuf;
        this._frameBuf = new Int16Array(this.frameLen);
        this._fill = 0;
        this._processFrame(frame);
      }
    }
  };

  Segmenter.prototype._processFrame = function (frame) {
    const rms = this._rms(frame);
    const gate = this.gate();
    if (!this._inSpeech) {
      this._recent.push(frame);
      const maxRecent = this.preRollFrames + this.startFrames + 1;
      if (this._recent.length > maxRecent) this._recent.shift();
      if (rms >= gate) {
        this._loudFrames++;
        if (this._loudFrames >= this.startFrames) {
          this._inSpeech = true;
          this._speechFrames = this._recent.slice();
          this._speechCount = this._loudFrames;
          this._silenceCount = 0;
          this._recent = [];
          if (this.onSpeechStart) {
            try { this.onSpeechStart(); } catch (_) {}
          }
        }
      } else {
        this._loudFrames = 0;
        // Nur wirklich leise Frames senken/aktualisieren den Rauschpegel.
        this.noise = Math.max(0.001, Math.min(0.05,
          this.noise * 0.98 + rms * 0.02));
      }
      return;
    }
    this._speechFrames.push(frame);
    if (rms >= gate) {
      this._silenceCount = 0;
      this._speechCount++;
    } else {
      this._silenceCount++;
    }
    const totalMs = this._speechFrames.length * this.frameMs;
    if (this._silenceCount >= this.silenceFrames) {
      this._finalize(false);
      return;
    }
    if (totalMs >= this.maxSpeechMs) {
      this._finalize(true);
    }
  };

  Segmenter.prototype._concat = function (frames) {
    let len = 0;
    for (let i = 0; i < frames.length; i++) len += frames[i].length;
    const out = new Int16Array(len);
    let off = 0;
    for (let i = 0; i < frames.length; i++) {
      out.set(frames[i], off);
      off += frames[i].length;
    }
    return out;
  };

  Segmenter.prototype._finalize = function (cutNow) {
    const frames = this._speechFrames;
    const speechMs = this._speechCount * this.frameMs;
    let keep = frames.length;
    if (!cutNow && this._silenceCount > this.tailFrames) {
      keep = Math.max(0, frames.length - (this._silenceCount - this.tailFrames));
    }
    const kept = frames.slice(0, keep);
    const pcm = kept.length ? this._concat(kept) : new Int16Array(0);
    const enough = cutNow
      ? speechMs >= 40
      : speechMs >= this.minSpeechMs;
    this._inSpeech = false;
    this._silenceCount = 0;
    this._speechCount = 0;
    this._speechFrames = [];
    this._loudFrames = 0;
    if (cutNow) {
      // Bei sehr langem Dauerreden die letzten 300 ms als Vorlauf behalten,
      // damit das nächste Segment nicht mitten im Wort beginnt.
      const tail = frames.slice(Math.max(0, frames.length - this.preRollFrames));
      this._recent = tail;
    } else {
      this._recent = [];
    }
    if (speechMs > 0 && this.onSpeechEnd) {
      try { this.onSpeechEnd(); } catch (_) {}
    }
    if (enough && pcm.length && this.onSegment) {
      try {
        this.onSegment(pcm, {
          durationMs: Math.round(pcm.length * 1000 / this.sampleRate),
          speechMs,
        });
      } catch (_) {}
    }
  };

  /* Sanftes Beenden (Stopp-Taste): aktuelles Segment sofort auswerten. */
  Segmenter.prototype.flush = function () {
    if (!this._inSpeech) return false;
    const frames = this._speechFrames;
    let keep = frames.length;
    if (this._silenceCount > this.tailFrames) {
      keep = Math.max(0, frames.length - (this._silenceCount - this.tailFrames));
    }
    const kept = frames.slice(0, keep);
    const pcm = kept.length ? this._concat(kept) : new Int16Array(0);
    const speechMs = this._speechCount * this.frameMs;
    this._inSpeech = false;
    this._silenceCount = 0;
    this._speechCount = 0;
    this._speechFrames = [];
    this._loudFrames = 0;
    this._recent = [];
    if (speechMs > 0 && this.onSpeechEnd) {
      try { this.onSpeechEnd(); } catch (_) {}
    }
    if (pcm.length && speechMs >= 40 && this.onSegment) {
      try {
        this.onSegment(pcm, {
          durationMs: Math.round(pcm.length * 1000 / this.sampleRate),
          speechMs,
        });
      } catch (_) {}
    }
    return true;
  };

  /* ------------------------------ Hilfsfunktionen */
  function base64FromInt16(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
      return Buffer.from(bytes).toString("base64");
    }
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function makeResultEvent(text) {
    const alt = [{ transcript: String(text || "") }];
    alt.isFinal = true;
    alt.length = 1;
    const results = [alt];
    results.length = 1;
    return { resultIndex: 0, results: results };
  }

  /* ------------------------------ Lokaler Erkenner (SpeechRecognition-API) */
  function Rec(opts) {
    opts = opts || {};
    this.isLocal = true;
    this.stream = opts.stream || null;
    this.lang = opts.lang || "de-DE";
    this.model = opts.model || "";
    this.hotwords = opts.hotwords || "";
    this.mode = opts.mode || "dictate";
    this.endpoint = opts.endpoint || "/api/stt";
    this.fetchFn = opts.fetch || (typeof fetch === "function"
      ? (...args) => fetch(...args) : null);
    this.onstart = null;
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    this.onspeechstart = null;
    this.onspeechend = null;
    this._ctx = null;
    this._src = null;
    this._proc = null;
    this._gain = null;
    this._resampler = null;
    this._segmenter = null;
    this._pending = [];
    this._inflight = false;
    this._ctrl = null;
    this._active = false;
    this._stopping = false;
    this._aborted = false;
    this._ended = false;
    this._checkTimer = null;
    this._onVis = null;
  }

  Rec.prototype.start = function () {
    if (this._active || this._ended) return;
    this._aborted = false;
    this._ended = false;
    const AC = (typeof window !== "undefined")
      ? (window.AudioContext || window.webkitAudioContext) : null;
    if (!AC) { this._emitError("NotSupportedError"); return; }
    let stream = this.stream;
    if (!stream) { this._emitError("audio-capture"); return; }
    try {
      const ctx = new AC();
      this._ctx = ctx;
      if (ctx.state === "suspended") {
        try {
          const p = ctx.resume();
          if (p && p.catch) p.catch(() => {});
        } catch (_) {}
      }
      const src = ctx.createMediaStreamSource(stream);
      const bufSize = ctx.sampleRate <= 24000 ? 2048 : 4096;
      const proc = ctx.createScriptProcessor
        ? ctx.createScriptProcessor(bufSize, 1, 1) : null;
      if (!proc) {
        this._disconnectAudio();
        this._emitError("NotSupportedError");
        return;
      }
      const gain = ctx.createGain();
      gain.gain.value = 0;
      this._src = src;
      this._proc = proc;
      this._gain = gain;
      this._resampler = new Resampler(ctx.sampleRate, TARGET_RATE);
      const rec = this;
      this._segmenter = new Segmenter({
        sampleRate: TARGET_RATE,
        onSegment: pcm => {
          if (rec._active || rec._stopping) rec._enqueue(pcm);
        },
        onSpeechStart: () => {
          if (rec._active && rec.onspeechstart) {
            try { rec.onspeechstart({}); } catch (_) {}
          }
        },
        onSpeechEnd: () => {
          if ((rec._active || rec._stopping) && rec.onspeechend) {
            try { rec.onspeechend({}); } catch (_) {}
          }
        },
      });
      proc.onaudioprocess = ev => {
        if (!rec._active) return;
        const input = ev.inputBuffer.getChannelData(0);
        const pcm = rec._resampler.process(input);
        if (pcm.length) rec._segmenter.push(pcm);
      };
      src.connect(proc);
      proc.connect(gain);
      gain.connect(ctx.destination);
      this._bindVisibility();
      this._active = true;
      // Wenn der AudioContext trotz Tippen nicht startet (z. B. iOS),
      // sichtbar melden statt still nichts zu tun.
      this._checkTimer = setTimeout(() => {
        if (!rec._active || rec._ended) return;
        if (rec._ctx && rec._ctx.state !== "running") {
          rec._emitError("audio-context");
        }
      }, 1000);
      if (this.onstart) {
        try { this.onstart({}); } catch (_) {}
      }
    } catch (e) {
      this._disconnectAudio();
      this._unbindVisibility();
      this._active = false;
      this._emitError((e && e.name) || "audio-capture", e && e.message);
    }
  };

  Rec.prototype.resume = function () {
    const ctx = this._ctx;
    if (ctx && ctx.state === "suspended") {
      try {
        const p = ctx.resume();
        if (p && p.catch) p.catch(() => {});
      } catch (_) {}
    }
  };

  Rec.prototype._bindVisibility = function () {
    if (typeof document === "undefined" || !document.addEventListener) return;
    if (this._onVis) return;
    this._onVis = () => {
      if (!document.hidden) this.resume();
    };
    document.addEventListener("visibilitychange", this._onVis);
  };

  Rec.prototype._unbindVisibility = function () {
    if (typeof document === "undefined" || !document.removeEventListener) return;
    if (!this._onVis) return;
    try { document.removeEventListener("visibilitychange", this._onVis); } catch (_) {}
    this._onVis = null;
  };

  Rec.prototype._disconnectAudio = function () {
    clearTimeout(this._checkTimer);
    this._checkTimer = null;
    const proc = this._proc, src = this._src, gain = this._gain, ctx = this._ctx;
    this._proc = this._src = this._gain = this._ctx = null;
    if (proc) {
      try { proc.onaudioprocess = null; } catch (_) {}
      try { proc.disconnect(); } catch (_) {}
    }
    if (src) { try { src.disconnect(); } catch (_) {} }
    if (gain) { try { gain.disconnect(); } catch (_) {} }
    if (ctx) {
      try {
        const p = ctx.close();
        if (p && p.catch) p.catch(() => {});
      } catch (_) {}
    }
  };

  Rec.prototype._emitError = function (code, message) {
    if (this._aborted) return;
    if (this.onerror) {
      try { this.onerror({ error: code || "audio-capture", message: message || "" }); } catch (_) {}
    }
  };

  Rec.prototype._enqueue = function (pcm) {
    if (!pcm || !pcm.length || this._aborted) return;
    if (this._pending.length >= 4) this._pending.shift();
    this._pending.push(pcm);
    this._pump();
  };

  Rec.prototype._pump = function () {
    if (this._aborted || this._inflight) return;
    if (!this._pending.length) {
      if (this._stopping) this._finish();
      return;
    }
    const rec = this;
    const pcm = this._pending.shift();
    const body = JSON.stringify({
      pcm: base64FromInt16(pcm), lang: this.lang, model: this.model,
      hotwords: this.hotwords, mode: this.mode,
    });
    if (!this.fetchFn) {
      this._emitError("local-stt");
      this._pending = [];
      if (this._stopping) this._finish();
      return;
    }
    const ctrl = (typeof AbortController === "function") ? new AbortController() : null;
    this._ctrl = ctrl;
    this._inflight = true;
    Promise.resolve()
      .then(() => rec.fetchFn(rec.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body,
        signal: ctrl ? ctrl.signal : undefined,
      }))
      .then(res => {
        if (!res || !res.ok) {
          const status = (res && res.status) || 0;
          const err = new Error("HTTP " + status);
          err.sttCode = status >= 500 ? "local-stt" : "network";
          throw err;
        }
        return res.json();
      })
      .then(data => {
        if (rec._aborted) return;
        const text = String((data && data.text) || "").replace(/\s+/g, " ").trim();
        if (text && rec.onresult) {
          try { rec.onresult(makeResultEvent(text)); } catch (_) {}
        }
      })
      .catch(err => {
        if (rec._aborted) return;
        if (err && err.name === "AbortError") return;
        rec._emitError((err && err.sttCode) || "network", err && err.message);
      })
      .then(() => {
        rec._inflight = false;
        rec._ctrl = null;
        if (rec._aborted) return;
        if (rec._pending.length) rec._pump();
        else if (rec._stopping) rec._finish();
      });
  };

  Rec.prototype.stop = function () {
    if (this._ended) return;
    if (!this._active) {
      if (!this._inflight && !this._pending.length) this._finish();
      else this._stopping = true;
      return;
    }
    this._stopping = true;
    try { if (this._segmenter) this._segmenter.flush(); } catch (_) {}
    this._active = false;
    this._disconnectAudio();
    if (!this._inflight && !this._pending.length) this._finish();
    else if (!this._inflight) this._pump();
  };

  Rec.prototype._finish = function () {
    if (this._ended) return;
    this._ended = true;
    this._stopping = false;
    this._active = false;
    this._disconnectAudio();
    this._unbindVisibility();
    if (this.onend) {
      try { this.onend({}); } catch (_) {}
    }
  };

  Rec.prototype.abort = function () {
    if (this._ended && !this._active && !this._inflight) return;
    this._aborted = true;
    this._active = false;
    this._stopping = false;
    this._ended = true;
    this._pending = [];
    const ctrl = this._ctrl;
    this._ctrl = null;
    if (ctrl) { try { ctrl.abort(); } catch (_) {} }
    if (this._segmenter) {
      try { this._segmenter.reset(); } catch (_) {}
    }
    this._inflight = false;
    this._disconnectAudio();
    this._unbindVisibility();
  };

  return {
    TARGET_RATE,
    Resampler,
    Segmenter,
    Rec,
    base64FromInt16,
    makeResultEvent,
  };
});

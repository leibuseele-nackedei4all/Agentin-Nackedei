/* TTSForFree · reusable browser logic (no DOM dependencies) */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.TTSForFree = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_INTERVAL_MS = 5000;
  const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
  const MAX_BACKOFF_MS = 30000;
  const PENDING_KEY = "luna.t4f.pending.v1";

  function nowMs() { return Date.now(); }

  function abortError() {
    const error = new Error("aborted");
    error.name = "AbortError";
    return error;
  }

  function defaultSleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(abortError()); return; }
      let timer = null;
      const onAbort = () => {
        if (timer !== null) clearTimeout(timer);
        reject(abortError());
      };
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, Math.max(0, Number(ms) || 0));
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function parseRetryAfter(value) {
    if (value === null || value === undefined || value === "") return null;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return Math.max(0, numeric);
    const date = Date.parse(String(value));
    if (Number.isFinite(date)) {
      return Math.max(0, (date - Date.now()) / 1000);
    }
    return null;
  }

  function createClientRequestId() {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
    } catch (_) { /* fall through */ }
    return "t4f-" + Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 12);
  }

  function memoryStorage() {
    const map = new Map();
    return {
      getItem(key) { return map.has(key) ? map.get(key) : null; },
      setItem(key, value) { map.set(key, String(value)); },
      removeItem(key) { map.delete(key); },
    };
  }

  function defaultStorage() {
    try {
      if (typeof localStorage !== "undefined") {
        const probe = "__luna_storage_probe__";
        localStorage.setItem(probe, "1");
        localStorage.removeItem(probe);
        return localStorage;
      }
    } catch (_) { /* private mode / disabled */ }
    return memoryStorage();
  }

  class ApiError extends Error {
    constructor(message, info) {
      super(message || "TTSForFree-Anfrage fehlgeschlagen.");
      this.name = "ApiError";
      info = info || {};
      this.status = Number(info.status) || 0;
      this.code = info.code || "";
      this.retryAfter = info.retryAfter === null || info.retryAfter === undefined
        ? null : Number(info.retryAfter);
      this.ambiguous = !!info.ambiguous;
      this.body = info.body || null;
    }
  }

  class Api {
    constructor(options) {
      options = options || {};
      this.base = options.base || "/api/ttsforfree";
      this.fetchImpl = options.fetchImpl ||
        (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
      if (!this.fetchImpl) throw new Error("fetch ist nicht verfügbar");
    }

    async _request(path, options) {
      options = options || {};
      const headers = Object.assign({ "Accept": "application/json" }, options.headers || {});
      const init = {
        method: options.method || "GET",
        headers,
        signal: options.signal,
      };
      if (options.body !== undefined) {
        init.body = typeof options.body === "string"
          ? options.body : JSON.stringify(options.body);
        headers["Content-Type"] = "application/json";
      }
      const response = await this.fetchImpl(this.base + path, init);
      const text = await response.text();
      let payload = null;
      if (text) {
        try { payload = JSON.parse(text); }
        catch (_) { payload = { error: text.slice(0, 500) }; }
      }
      const headerRetry = response.headers && typeof response.headers.get === "function"
        ? response.headers.get("Retry-After") : null;
      if (!response.ok || (payload && payload.ok === false)) {
        const message = (payload && (payload.error || payload.message)) ||
          ("HTTP " + response.status);
        throw new ApiError(message, {
          status: response.status,
          code: payload && payload.code,
          retryAfter: payload && payload.retry_after !== undefined
            ? payload.retry_after : parseRetryAfter(headerRetry),
          ambiguous: !!(payload && payload.ambiguous),
          body: payload,
        });
      }
      return payload || {};
    }

    config(options) { return this._request("/config", options); }
    languages(options) { return this._request("/languages", options); }
    maxLength(options) { return this._request("/max-length", options); }

    voices(language, type, options) {
      const lang = encodeURIComponent(language || "");
      const kind = encodeURIComponent(type || "singlevoice");
      return this._request("/voices?lang=" + lang + "&type=" + kind, options);
    }

    favorites(options) { return this._request("/favorites", options); }
    customVoices(options) { return this._request("/custom-voices", options); }

    voiceDetail(voice, options) {
      return this._request("/voice-detail?voiceName=" + encodeURIComponent(voice), options);
    }

    recommend(language, save, options) {
      return this._request("/recommend", Object.assign({
        method: "POST",
        body: { language, save: save !== false },
      }, options || {}));
    }

    createJob(input, options) {
      input = input || {};
      return this._request("/jobs", Object.assign({
        method: "POST",
        body: {
          text: input.text,
          voice: input.voice,
          pitch: input.pitch === undefined ? null : input.pitch,
          client_request_id: input.clientRequestId,
        },
      }, options || {}));
    }

    jobStatus(jobId, options) {
      return this._request("/jobs/" + encodeURIComponent(jobId), options || {});
    }

    forget(requestId, options) {
      return this._request("/jobs/forget", Object.assign({
        method: "POST",
        body: { client_request_id: requestId },
      }, options || {}));
    }

    history(params, options) {
      params = params || {};
      const query = new URLSearchParams();
      if (params.jobType) query.set("jobType", params.jobType);
      if (params.page) query.set("page", String(params.page));
      if (params.pageSize) query.set("pageSize", String(params.pageSize));
      const suffix = query.toString() ? "?" + query.toString() : "";
      return this._request("/history" + suffix, options || {});
    }
  }

  class PendingStore {
    constructor(options) {
      options = options || {};
      this.key = options.key || PENDING_KEY;
      this.storage = options.storage || defaultStorage();
    }

    get() {
      try {
        const raw = this.storage.getItem(this.key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch (_) {
        return null;
      }
    }

    set(value) {
      try {
        this.storage.setItem(this.key, JSON.stringify(value || {}));
      } catch (_) { /* storage full / disabled */ }
      return value;
    }

    update(patch) {
      const next = Object.assign({}, this.get() || {}, patch || {});
      this.set(next);
      return next;
    }

    clear() {
      try { this.storage.removeItem(this.key); } catch (_) {}
    }
  }

  class SubmitGuard {
    constructor(api) {
      this.api = api;
      this.inflight = new Map();
    }

    submit(input) {
      input = input || {};
      const id = input.clientRequestId;
      if (id && this.inflight.has(id)) return this.inflight.get(id);
      const promise = Promise.resolve().then(() => this.api.createJob(input));
      if (id) this.inflight.set(id, promise);
      if (id) {
        const cleanup = () => {
          if (this.inflight.get(id) === promise) this.inflight.delete(id);
        };
        promise.then(cleanup, cleanup);
      }
      return promise;
    }
  }

  class PollController {
    constructor(options) {
      options = options || {};
      this.api = options.api;
      this.jobId = options.jobId;
      this.intervalMs = Math.max(250, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
      this.timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
      this.sleep = options.sleep || defaultSleep;
      this.now = options.now || nowMs;
      this.rng = options.rng || Math.random;
      this.onUpdate = options.onUpdate || null;
      this.onSuccess = options.onSuccess || null;
      this.onError = options.onError || null;
      this.onStop = options.onStop || null;
      this._controller = null;
      this._running = false;
      this._promise = null;
      this._deadline = 0;
      this._errors = 0;
    }

    isRunning() { return this._running; }

    start() {
      if (this._running) return this._promise;
      this._controller = new AbortController();
      this._running = true;
      this._errors = 0;
      this._deadline = this.now() + this.timeoutMs;
      this._promise = this._loop();
      return this._promise;
    }

    stop() {
      this._running = false;
      if (this._controller) this._controller.abort();
    }

    _finish(kind, job, data, message, resumable) {
      if (!this._running && kind !== "success" && kind !== "error") return;
      this._running = false;
      if (kind === "success") {
        if (this.onSuccess) this.onSuccess(job, data);
      } else if (kind === "error" || kind === "timeout") {
        // A timeout is resumable: the paid job may still finish remotely.  The
        // caller gets the same callback so it can persist an error/paused state.
        if (this.onError) this.onError(message, job, !!resumable);
      }
      if (this.onStop) this.onStop(kind, job, message);
    }

    async _loop() {
      let delay = this.intervalMs;
      while (this._running && this._controller && !this._controller.signal.aborted) {
        if (this.now() >= this._deadline) {
          this._finish("timeout", null, null,
            "Zeitüberschreitung beim Warten auf TTSForFree. Der Auftrag läuft eventuell weiter.",
            true);
          return;
        }

        try {
          const data = await this.api.jobStatus(this.jobId, {
            signal: this._controller.signal,
          });
          const job = (data && data.job) || data || {};
          this._errors = 0;
          if (this.onUpdate) this.onUpdate(job, data);
          if (job.state === "success") {
            this._finish("success", job, data, "", false);
            return;
          }
          if (job.state === "error") {
            this._finish("error", job, data,
              job.message || "TTSForFree meldet einen Fehler.", false);
            return;
          }
          delay = this.intervalMs;
        } catch (error) {
          if (error && error.name === "AbortError") return;
          if (!this._running || (this._controller && this._controller.signal.aborted)) return;

          const status = Number(error && error.status);
          if (status >= 400 && status < 500 &&
              ![408, 425, 429].includes(status)) {
            this._finish("error", null, null,
              error.message || ("HTTP " + status), false);
            return;
          }

          this._errors += 1;
          let wait;
          if (error && Number(error.status) === 429) {
            const retry = error.retryAfter;
            wait = retry !== null && retry !== undefined && Number.isFinite(Number(retry))
              ? Math.max(1000, Math.min(MAX_BACKOFF_MS, Number(retry) * 1000))
              : Math.min(MAX_BACKOFF_MS, 1000 * Math.pow(2, this._errors - 1));
            if (this.onUpdate) {
              this.onUpdate({
                state: "waiting",
                status: "WAITING",
                message: "TTSForFree drosselt die Anfrage – warte kurz …",
                error: error.message,
              }, null);
            }
          } else {
            wait = Math.min(MAX_BACKOFF_MS,
              1000 * Math.pow(2, Math.min(5, this._errors - 1)));
            if (this.onUpdate) {
              this.onUpdate({
                state: "waiting",
                status: "WAITING",
                message: "Verbindung wird wiederhergestellt …",
                error: error.message,
              }, null);
            }
          }
          delay = wait;
        }

        delay += Math.floor(this.rng() * 400);
        const remaining = this._deadline - this.now();
        if (remaining <= 0) {
          this._finish("timeout", null, null,
            "Zeitüberschreitung beim Warten auf TTSForFree. Der Auftrag läuft eventuell weiter.",
            true);
          return;
        }
        try {
          await this.sleep(Math.min(delay, remaining),
            this._controller ? this._controller.signal : undefined);
        } catch (error) {
          if (error && error.name === "AbortError") return;
          throw error;
        }
      }
    }
  }

  function computeCredits(text, creditsPerCharacter) {
    const length = String(text || "").length;
    const rate = Number(creditsPerCharacter);
    if (!Number.isFinite(rate) || rate <= 0) return null;
    return length * rate;
  }

  return {
    Api,
    ApiError,
    PollController,
    SubmitGuard,
    PendingStore,
    createClientRequestId,
    parseRetryAfter,
    computeCredits,
    defaultStorage,
    memoryStorage,
    DEFAULT_INTERVAL_MS,
    DEFAULT_TIMEOUT_MS,
    PENDING_KEY,
  };
});

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const T4F = require("../web/js/ttsforfree.js");

function jobResponse(id, state, extra = {}) {
  return {
    job: {
      id,
      state,
      status: state === "success" ? "SUCCESS" : state === "error" ? "ERROR" : "PENDING",
      message: "",
      audio_url: state === "success" ? "https://cdn.example.test/" + id + ".mp3" : null,
      ...extra,
    },
  };
}

test("successful polling stops after the first terminal success", async () => {
  let calls = 0;
  let clock = 0;
  const updates = [];
  let success = null;
  const api = {
    jobStatus: async () => {
      calls += 1;
      return calls === 1 ? jobResponse(7, "pending") : jobResponse(7, "success");
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 7,
    intervalMs: 250,
    timeoutMs: 10000,
    now: () => clock,
    sleep: async ms => { clock += ms; },
    rng: () => 0,
    onUpdate: job => updates.push(job),
    onSuccess: job => { success = job; },
  });
  await poll.start();
  assert.equal(calls, 2);
  assert.equal(success.id, 7);
  assert.equal(success.audio_url, "https://cdn.example.test/7.mp3");
  assert.equal(updates.length, 2);
  assert.equal(poll.isRunning(), false);
});

test("polling never overlaps status requests", async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let clock = 0;
  const api = {
    jobStatus: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      calls += 1;
      return calls < 3 ? jobResponse(8, "pending") : jobResponse(8, "success");
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 8,
    intervalMs: 250,
    timeoutMs: 10000,
    now: () => clock,
    sleep: async ms => { clock += ms; },
    rng: () => 0,
  });
  await poll.start();
  assert.equal(calls, 3);
  assert.equal(maxActive, 1);
});

test("terminal API failure is reported and polling stops", async () => {
  let calls = 0;
  let error = null;
  let stopped = null;
  const api = {
    jobStatus: async () => {
      calls += 1;
      return jobResponse(9, "error", { message: "Stimme ungültig" });
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 9,
    intervalMs: 250,
    timeoutMs: 10000,
    now: () => 0,
    sleep: async () => {},
    onError: (message, job, resumable) => { error = { message, job, resumable }; },
    onStop: kind => { stopped = kind; },
  });
  await poll.start();
  assert.equal(calls, 1);
  assert.equal(error.message, "Stimme ungültig");
  assert.equal(error.resumable, false);
  assert.equal(error.job.state, "error");
  assert.equal(stopped, "error");
});

test("bounded polling timeout is resumable", async () => {
  let clock = 0;
  let error = null;
  let stopped = null;
  const api = { jobStatus: async () => jobResponse(10, "pending") };
  const poll = new T4F.PollController({
    api,
    jobId: 10,
    intervalMs: 250,
    timeoutMs: 1000,
    now: () => clock,
    sleep: async ms => { clock += ms; },
    rng: () => 0,
    onError: (message, job, resumable) => { error = { message, job, resumable }; },
    onStop: kind => { stopped = kind; },
  });
  await poll.start();
  assert.equal(stopped, "timeout");
  assert.equal(error.resumable, true);
  assert.match(error.message, /Zeitüberschreitung/);
});

test("cancellation aborts a pending sleep", async () => {
  let calls = 0;
  let firstHitResolve;
  const firstHit = new Promise(resolve => { firstHitResolve = resolve; });
  const api = {
    jobStatus: async () => {
      calls += 1;
      firstHitResolve();
      return jobResponse(11, "pending");
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 11,
    intervalMs: 250,
    timeoutMs: 10000,
    now: () => Date.now(),
  });
  const running = poll.start();
  await firstHit;
  poll.stop();
  await running;
  assert.equal(calls, 1);
  assert.equal(poll.isRunning(), false);
});

test("429 honours Retry-After before the next poll", async () => {
  let calls = 0;
  const sleeps = [];
  let waitingMessage = "";
  const api = {
    jobStatus: async () => {
      calls += 1;
      if (calls === 1) {
        throw new T4F.ApiError("rate limited", { status: 429, retryAfter: 2 });
      }
      return jobResponse(12, "success");
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 12,
    intervalMs: 250,
    timeoutMs: 10000,
    now: () => 0,
    rng: () => 0,
    sleep: async ms => { sleeps.push(ms); },
    onUpdate: job => { if (job && job.state === "waiting") waitingMessage = job.message; },
  });
  await poll.start();
  assert.equal(calls, 2);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 2000, "waited at least Retry-After seconds");
  assert.ok(sleeps[0] <= 2400, "jitter is capped");
  assert.match(waitingMessage, /drosselt/);
});

test("network failures back off exponentially with a cap", async () => {
  let clock = 0;
  const sleeps = [];
  let calls = 0;
  const api = {
    jobStatus: async () => {
      calls += 1;
      if (calls <= 3) throw new T4F.ApiError("offline", { status: 502 });
      return jobResponse(13, "success");
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 13,
    intervalMs: 250,
    timeoutMs: 100000,
    now: () => clock,
    rng: () => 0,
    sleep: async ms => { sleeps.push(ms); clock += ms; },
  });
  await poll.start();
  assert.equal(calls, 4);
  assert.deepEqual(sleeps.slice(0, 3), [1000, 2000, 4000]);
});

test("unexpected 4xx status is terminal, not retried until timeout", async () => {
  let calls = 0;
  let error = null;
  const api = {
    jobStatus: async () => {
      calls += 1;
      throw new T4F.ApiError("ungültige Anfrage", { status: 422 });
    },
  };
  const poll = new T4F.PollController({
    api,
    jobId: 14,
    intervalMs: 250,
    timeoutMs: 10000,
    now: () => 0,
    sleep: async () => {},
    onError: (message, job, resumable) => { error = { message, resumable }; },
  });
  await poll.start();
  assert.equal(calls, 1);
  assert.equal(error.resumable, false);
  assert.match(error.message, /ungültige Anfrage/);
});

test("SubmitGuard coalesces duplicate clicks into one paid create", async () => {
  let calls = 0;
  const api = {
    createJob: async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return { job: { id: 99 } };
    },
  };
  const guard = new T4F.SubmitGuard(api);
  const first = guard.submit({ text: "Hallo", voice: "v1:x", clientRequestId: "same" });
  const second = guard.submit({ text: "Hallo", voice: "v1:x", clientRequestId: "same" });
  assert.equal(first, second);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.job.id, 99);
  assert.equal(b.job.id, 99);
  await guard.submit({ text: "Hallo", voice: "v1:x", clientRequestId: "same" });
  assert.equal(calls, 2);
});

test("PendingStore resumes the same job after a reload", () => {
  const storage = T4F.memoryStorage();
  const before = new T4F.PendingStore({ storage });
  before.set({ jobId: "42", state: "pending", requestId: "req-42" });
  const after = new T4F.PendingStore({ storage });
  const pending = after.get();
  assert.equal(pending.jobId, "42");
  assert.equal(pending.requestId, "req-42");
  after.update({ state: "paused", message: "resume me" });
  assert.equal(before.get().message, "resume me");
  after.clear();
  assert.equal(before.get(), null);
});

test("API endpoints and bodies match the local proxy contract", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ ok: true }),
    };
  };
  const api = new T4F.Api({ fetchImpl });
  await api.voices("de-DE", "singlevoice");
  await api.createJob({
    text: "Hallo",
    voice: "v1:opaque",
    pitch: 5,
    clientRequestId: "req-1",
  });
  await api.jobStatus(42);
  await api.forget("req-1");
  assert.equal(calls[0].url,
    "/api/ttsforfree/voices?lang=de-DE&type=singlevoice");
  assert.equal(calls[1].url, "/api/ttsforfree/jobs");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    text: "Hallo",
    voice: "v1:opaque",
    pitch: 5,
    client_request_id: "req-1",
  });
  assert.equal(calls[2].url, "/api/ttsforfree/jobs/42");
  assert.equal(calls[3].url, "/api/ttsforfree/jobs/forget");
});

test("ApiError exposes Retry-After and ambiguous create state", async () => {
  const rateLimited = new T4F.Api({
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      headers: { get: name => name === "Retry-After" ? "3" : null },
      text: async () => JSON.stringify({ ok: false, error: "slow" }),
    }),
  });
  await assert.rejects(
    () => rateLimited.languages(),
    error => error.status === 429 && error.retryAfter === 3,
  );

  const ambiguous = new T4F.Api({
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        ok: false, error: "unknown", code: "upstream_error", ambiguous: true,
      }),
    }),
  });
  await assert.rejects(
    () => ambiguous.createJob({ text: "x", voice: "v1:x", clientRequestId: "r" }),
    error => error.ambiguous === true && error.code === "upstream_error",
  );
});

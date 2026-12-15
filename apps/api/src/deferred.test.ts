import { describe, expect, it } from "vitest";

import { createDeferredTracker } from "./deferred.js";

type Held = { promise: Promise<void>; release: () => void; fail: (error: Error) => void };

function held(): Held {
  let release: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

function logged() {
  const lines: Array<{ message: string; fields: Record<string, unknown> }> = [];
  return {
    lines,
    log: (message: string, fields: Record<string, unknown>) => {
      lines.push({ message, fields });
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("createDeferredTracker", () => {
  it("runs a job and is idle again once it settles", async () => {
    const tracker = createDeferredTracker();
    const job = held();
    tracker.run(() => job.promise);
    expect(tracker.size()).toEqual({ running: 1, waiting: 0 });
    job.release();
    await flush();
    expect(tracker.size()).toEqual({ running: 0, waiting: 0 });
  });

  it("pin 105: runs two at once, queues a hundred, drops the rest by class only", async () => {
    const out = logged();
    const tracker = createDeferredTracker({ log: out.log });
    const started: number[] = [];
    const jobs: Held[] = [];
    for (let i = 0; i < 103; i += 1) {
      const job = held();
      jobs.push(job);
      tracker.run(() => {
        started.push(i);
        return job.promise;
      });
    }
    // Two run, the next hundred wait, the 103rd is dropped.
    expect(started).toEqual([0, 1]);
    expect(tracker.size()).toEqual({ running: 2, waiting: 100 });
    expect(out.lines).toEqual([
      { message: "deferred_dropped", fields: { errorClass: "QueueFull" } },
    ]);

    jobs[0]?.release();
    await flush();
    expect(started).toEqual([0, 1, 2]);
    expect(tracker.size()).toEqual({ running: 2, waiting: 99 });
    // The dropped job never starts, however many finish.
    for (const job of jobs) {
      job.release();
    }
    for (let i = 0; i < 200 && tracker.size().running > 0; i += 1) {
      await flush();
    }
    expect(started).toHaveLength(102);
    expect(started).not.toContain(102);
    expect(tracker.size()).toEqual({ running: 0, waiting: 0 });
  });

  it("class-logs a rejected job, never the message, and keeps running the others", async () => {
    const out = logged();
    const tracker = createDeferredTracker({ log: out.log });
    const bad = held();
    const good = held();
    tracker.run(() => bad.promise);
    tracker.run(() => good.promise);
    bad.fail(new TypeError("sentinel.one@example.org"));
    await flush();
    expect(out.lines).toEqual([
      { message: "deferred_failed", fields: { errorClass: "TypeError" } },
    ]);
    expect(JSON.stringify(out.lines)).not.toContain("sentinel");
    good.release();
    await flush();
    expect(tracker.size()).toEqual({ running: 0, waiting: 0 });
  });

  it("class-logs a job that throws before it returns a promise", async () => {
    const out = logged();
    const tracker = createDeferredTracker({ log: out.log });
    tracker.run(() => {
      throw new RangeError("sentinel");
    });
    await flush();
    expect(out.lines).toEqual([
      { message: "deferred_failed", fields: { errorClass: "RangeError" } },
    ]);
    expect(tracker.size()).toEqual({ running: 0, waiting: 0 });
  });

  it("drain resolves at once when idle, without asking for the wait", async () => {
    const tracker = createDeferredTracker();
    let asked = false;
    await tracker.drain(28_000, () => {
      asked = true;
      return new Promise<void>(() => undefined);
    });
    expect(asked).toBe(false);
  });

  it("pin 94: drain waits for running and queued work, then resolves", async () => {
    const tracker = createDeferredTracker();
    const jobs = [held(), held(), held()];
    for (const job of jobs) {
      tracker.run(() => job.promise);
    }
    let drained = false;
    const draining = tracker
      .drain(28_000, () => new Promise<void>(() => undefined))
      .then(() => {
        drained = true;
      });
    await flush();
    expect(drained).toBe(false);
    jobs[0]?.release();
    jobs[1]?.release();
    await flush();
    expect(drained).toBe(false);
    jobs[2]?.release();
    await draining;
    expect(drained).toBe(true);
  });

  it("pin 94: drain resolves when the injected wait does, though the work never settles", async () => {
    const tracker = createDeferredTracker();
    tracker.run(() => new Promise<void>(() => undefined));
    const limit = held();
    let limitAskedFor: number | undefined;
    const draining = tracker.drain(28_000, (ms) => {
      limitAskedFor = ms;
      return limit.promise;
    });
    expect(limitAskedFor).toBe(28_000);
    limit.release();
    await draining;
    expect(tracker.size().running).toBe(1);
  });

  it("a rejected job does not stop the drain", async () => {
    const tracker = createDeferredTracker({ log: () => undefined });
    const bad = held();
    tracker.run(() => bad.promise);
    const draining = tracker.drain(28_000, () => new Promise<void>(() => undefined));
    bad.fail(new Error("x"));
    await draining;
  });
});

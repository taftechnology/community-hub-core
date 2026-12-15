import { describe, expect, it } from "vitest";

import { createDeferredTracker } from "./deferred.js";
import { createFormsMail, COMMUNITY_NAME_FALLBACK, type FormsMailDeps } from "./forms-mail.js";
import type { FormMailJob } from "./forms-public-routes.js";
import { limiterHash } from "./public-submit-kit.js";

const SCOPE = {
  orgId: "11111111-1111-4111-8111-111111111111",
  communityId: "22222222-2222-4222-8222-222222222222",
};
const KEY = new Uint8Array(32).fill(7);
const NEVER = new Promise<void>(() => undefined);

const job = (over: Partial<FormMailJob> = {}): FormMailJob => ({
  scope: SCOPE,
  submissionId: "33333333-3333-4333-8333-333333333333",
  formId: "44444444-4444-4444-8444-444444444444",
  formTitle: "Contact Us",
  isChild: false,
  confirmationTo: "sentinel.one@example.org",
  ...over,
});

function setup(over: Partial<FormsMailDeps> = {}) {
  const sent = {
    notices: [] as { to: string; formTitle: string; communityId: string }[],
    confirmations: [] as { to: string; communityName: string; communityId: string }[],
  };
  const logs: { message: string; fields: { errorClass: string } }[] = [];
  const hits: Uint8Array[] = [];
  let open = 0;
  let openWhileSending = 0;
  const counted = async <T>(fn: () => Promise<T>): Promise<T> => {
    open += 1;
    try {
      return await fn();
    } finally {
      open -= 1;
    }
  };
  const deps: FormsMailDeps = {
    enabled: () => true,
    recipients: {
      eligibleRecipients: (_scope, ids) =>
        counted(async () => ids.map((id) => `${id}@example.org`)),
    },
    readRecipientIds: () => counted(async () => ["staff.a", "staff.b"]),
    notice: {
      sendNotice: async (input) => {
        openWhileSending += open;
        sent.notices.push({ ...input });
      },
    },
    confirmation: {
      sendConfirmation: async (input) => {
        openWhileSending += open;
        sent.confirmations.push({ ...input });
      },
    },
    confirmWithin: (_scope, keyHash) =>
      counted(async () => {
        hits.push(keyHash);
        return true;
      }),
    limiterKey: () => KEY,
    communityName: () => counted(async () => "St Test"),
    log: (message, fields) => logs.push({ message, fields }),
    ...over,
  };
  return { deps, sent, logs, hits, openWhileSending: () => openWhileSending };
}

describe("form mail after a submission", () => {
  it("sends the staff notice to each eligible recipient and the confirmation to the chosen address only", async () => {
    const { deps, sent } = setup();
    await createFormsMail(deps)(job());
    expect(sent.notices.map((n) => n.to)).toEqual(["staff.a@example.org", "staff.b@example.org"]);
    expect(sent.notices[0]).toEqual({
      to: "staff.a@example.org",
      formTitle: "Contact Us",
      communityId: SCOPE.communityId,
    });
    expect(sent.confirmations).toEqual([
      { to: "sentinel.one@example.org", communityName: "St Test", communityId: SCOPE.communityId },
    ]);
  });

  it("sends no confirmation for a child's submission and the same notice as for an adult (pin 61)", async () => {
    const adult = setup();
    await createFormsMail(adult.deps)(job());
    const child = setup();
    await createFormsMail(child.deps)(job({ isChild: true, confirmationTo: null }));
    expect(child.sent.confirmations).toEqual([]);
    expect(child.hits).toEqual([]);
    expect(child.sent.notices).toEqual(adult.sent.notices);
    // Even if a typed address were handed over, a child never gets one.
    const leaked = setup();
    await createFormsMail(leaked.deps)(job({ isChild: true }));
    expect(leaked.sent.confirmations).toEqual([]);
  });

  it("sends nothing and reads nothing when the switch is off (pin 71)", async () => {
    let reads = 0;
    const { deps, sent, hits } = setup({
      enabled: () => false,
      readRecipientIds: () => {
        reads += 1;
        return Promise.resolve([]);
      },
    });
    await createFormsMail(deps)(job());
    expect(sent.notices).toEqual([]);
    expect(sent.confirmations).toEqual([]);
    expect(hits).toEqual([]);
    expect(reads).toBe(0);
  });

  it("never fails: an adapter error is logged by class and the other mail still goes (pin 71)", async () => {
    class MailDown extends Error {}
    const { deps, sent, logs } = setup({
      notice: {
        sendNotice: () => Promise.reject(new MailDown("to sentinel.one@example.org failed")),
      },
    });
    await expect(createFormsMail(deps)(job())).resolves.toBeUndefined();
    expect(sent.confirmations).toHaveLength(1);
    expect(logs).toEqual([
      { message: "forms_mail_failed", fields: { errorClass: "MailDown" } },
      { message: "forms_mail_failed", fields: { errorClass: "MailDown" } },
    ]);
    expect(JSON.stringify(logs)).not.toContain("example.org");
  });

  it("never fails when the recipient lookup or the community name breaks (pin 71)", async () => {
    const { deps, sent, logs } = setup({
      readRecipientIds: () => Promise.reject(new TypeError("boom")),
      communityName: () => Promise.reject(new RangeError("boom")),
    });
    await expect(createFormsMail(deps)(job())).resolves.toBeUndefined();
    expect(sent.notices).toEqual([]);
    expect(sent.confirmations).toEqual([]);
    expect(logs.map((l) => l.fields.errorClass)).toEqual(["TypeError", "RangeError"]);
  });

  it("sends to the form's chosen address, counted 3 an hour per address under a key of that address (pin 72)", async () => {
    const { deps, sent, hits } = setup();
    await createFormsMail(deps)(job({ confirmationTo: "Sentinel.One@Example.org" }));
    expect(sent.confirmations.map((c) => c.to)).toEqual(["Sentinel.One@Example.org"]);
    expect(hits).toEqual([limiterHash(KEY, SCOPE.communityId, "sentinel.one@example.org")]);
    // Another address, or the same address in another community, is another key.
    const other = setup();
    await createFormsMail(other.deps)(job({ confirmationTo: "sentinel.two@example.org" }));
    await createFormsMail(other.deps)(
      job({ scope: { ...SCOPE, communityId: "55555555-5555-4555-8555-555555555555" } }),
    );
    expect(new Set(other.hits.map((h) => Buffer.from(h).toString("hex"))).size).toBe(2);
    expect(Buffer.from(other.hits[0] ?? []).equals(Buffer.from(hits[0] ?? []))).toBe(false);
  });

  it("sends no confirmation over the hourly limit, with no form field chosen, or without a key (pin 72)", async () => {
    const over = setup({ confirmWithin: () => Promise.resolve(false) });
    await createFormsMail(over.deps)(job());
    expect(over.sent.confirmations).toEqual([]);
    expect(over.sent.notices).toHaveLength(2);
    const none = setup();
    await createFormsMail(none.deps)(job({ confirmationTo: null }));
    expect(none.sent.confirmations).toEqual([]);
    expect(none.hits).toEqual([]);
    const keyless = setup({ limiterKey: () => undefined });
    await createFormsMail(keyless.deps)(job());
    expect(keyless.sent.confirmations).toEqual([]);
  });

  it("names a fallback when a community has no name", async () => {
    const { deps, sent } = setup({ communityName: () => Promise.resolve(null) });
    await createFormsMail(deps)(job());
    expect(sent.confirmations[0]?.communityName).toBe(COMMUNITY_NAME_FALLBACK);
  });

  it("carries only the title, an id and an address into the ports: no answer, name or token (pin 49)", async () => {
    const { deps, sent } = setup();
    await createFormsMail(deps)(job());
    const seen = JSON.stringify(sent);
    for (const sentinel of ["Sentinel Alpha", "570 101", "token", "reference", "submissionId"]) {
      expect(seen).not.toContain(sentinel);
    }
    expect(Object.keys(sent.notices[0] ?? {}).sort()).toEqual(["communityId", "formTitle", "to"]);
    expect(Object.keys(sent.confirmations[0] ?? {}).sort()).toEqual([
      "communityId",
      "communityName",
      "to",
    ]);
  });

  it("holds no database work open while a message is sent (pin 105)", async () => {
    const { deps, sent, openWhileSending } = setup();
    await createFormsMail(deps)(job());
    expect(sent.notices).toHaveLength(2);
    expect(openWhileSending()).toBe(0);
  });

  it("stays pending while the mail port is held and settles when it is released, so the tracker holds it and nothing else does (pin 94)", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, sent } = setup({
      notice: {
        sendNotice: async () => {
          await held;
        },
      },
    });
    const mail = createFormsMail(deps);
    const tracker = createDeferredTracker();
    tracker.run(() => mail(job()));
    expect(tracker.size()).toEqual({ running: 1, waiting: 0 });
    let drained = false;
    const draining = tracker
      .drain(1_000, () => NEVER)
      .then(() => {
        drained = true;
      });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(sent.confirmations).toEqual([]);
    release();
    await draining;
    expect(drained).toBe(true);
    expect(sent.confirmations).toHaveLength(1);
  });

  it("runs at most two jobs at once and drops past the queue, class-logged (pin 105)", async () => {
    const dropped: string[] = [];
    const tracker = createDeferredTracker({
      log: (message, fields) => dropped.push(`${message}:${fields.errorClass}`),
      maxRunning: 2,
      maxWaiting: 1,
    });
    const releases: (() => void)[] = [];
    const hold = () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    const { deps } = setup({ notice: { sendNotice: hold } });
    const mail = createFormsMail(deps);
    tracker.run(() => mail(job()));
    tracker.run(() => mail(job()));
    tracker.run(() => mail(job()));
    tracker.run(() => mail(job()));
    expect(tracker.size()).toEqual({ running: 2, waiting: 1 });
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatch(/^deferred_dropped:/);
    for (let i = 0; i < 20 && tracker.size().running > 0; i += 1) {
      releases.splice(0).forEach((release) => release());
      await Promise.resolve();
      await Promise.resolve();
    }
  });
});

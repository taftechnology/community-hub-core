import { CheckoutRefusal, CHECKOUT_REFUSALS } from "@community-hub/giving";
import { PaymentError, type CheckoutInput } from "@community-hub/payments";
import { findCommunityOrganisationId, findGivingAccountByCommunity } from "@community-hub/tenancy";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { checkEntitlement } from "./entitlement-guard.js";
import {
  startGivingCheckout,
  type StartGivingCheckoutDeps,
  type StartGivingCheckoutInput,
} from "./giving-checkout.js";

vi.mock("@community-hub/tenancy", () => ({
  findCommunityOrganisationId: vi.fn(),
  findGivingAccountByCommunity: vi.fn(),
}));
vi.mock("./entitlement-guard.js", () => ({ checkEntitlement: vi.fn() }));

const COMMUNITY = "22222222-2222-4222-8222-222222222222";
const ORG = "11111111-1111-4111-8111-111111111111";
const SUCCESS = "https://api.example.test/done?session_id={CHECKOUT_SESSION_ID}";
const CANCEL = "https://api.example.test/cancelled";

/** A fake of every port, and the order they are called in. */
function world() {
  const calls: string[] = [];
  const sent: { account: string; input: CheckoutInput }[] = [];
  const step = <T>(name: string, value: T) =>
    vi.fn<(...args: unknown[]) => Promise<T>>(() => {
      calls.push(name);
      return Promise.resolve(value);
    });
  const fakes = {
    verify: step("turnstile", "passed"),
    key: step("key", new Uint8Array(32).fill(7)),
    hit: step("limit", true),
    open: step("open", {
      paymentId: "payment-1",
      reference: "reference-1",
      campaignTitle: "Synthetic appeal",
      providerAccountId: "acct_test_synthetic",
    }),
    create: vi.fn((account: string, input: CheckoutInput) => {
      calls.push("provider");
      sent.push({ account, input });
      return Promise.resolve({
        providerRef: "cs_test_synthetic",
        url: "https://checkout.example.test/pay",
      });
    }),
    attach: step("attach", undefined),
    failed: step("markFailed", undefined),
    returnUrls: step("returnUrls", { successUrl: SUCCESS, cancelUrl: CANCEL }),
  };
  const deps = {
    checkout: (_role: string, run: (sql: never) => Promise<unknown>) => run({} as never),
    now: () => new Date("2026-12-14T02:00:00Z"),
    guardLog: () => {},
    verifyTurnstile: fakes.verify,
    rateLimitKey: fakes.key,
    provider: { createCheckout: fakes.create },
    ports: () => ({
      limiter: { hit: fakes.hit },
      payments: {
        openCheckout: fakes.open,
        attachSession: fakes.attach,
        markFailed: fakes.failed,
      },
    }),
  } as unknown as StartGivingCheckoutDeps;
  return { calls, sent, fakes, deps };
}

const INPUT = {
  turnstileToken: "synthetic-token",
  communityId: COMMUNITY,
  campaign: "synthetic-appeal",
  amountCents: 2500,
  frequency: "once",
  splits: undefined,
  anonymous: false,
  address: "203.0.113." + "9",
} as const;

function start(w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) {
  const input = { ...INPUT, returnUrls: w.fakes.returnUrls, ...extra } as StartGivingCheckoutInput;
  return startGivingCheckout(w.deps, input);
}

beforeEach(() => {
  vi.mocked(findCommunityOrganisationId).mockReset().mockResolvedValue(ORG);
  vi.mocked(findGivingAccountByCommunity)
    .mockReset()
    .mockResolvedValue({ stripeEmailsOffConfirmedAt: new Date(0) } as never);
  vi.mocked(checkEntitlement).mockReset().mockResolvedValue(true);
});

describe("startGivingCheckout", () => {
  it("starts a checkout in order and returns the provider's url", async () => {
    const w = world();

    expect(await start(w)).toEqual({ kind: "started", url: "https://checkout.example.test/pay" });
    expect(w.calls).toEqual([
      "turnstile",
      "key",
      "limit",
      "returnUrls",
      "open",
      "provider",
      "attach",
    ]);
    expect(w.fakes.attach).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      "payment-1",
      "cs_test_synthetic",
    );
  });

  it("counts one address once, whatever the letter case of the community id", async () => {
    const w = world();
    const id = "abcdefab-cdef-4abc-8def-abcdefabcdef";

    await start(w, { communityId: id });
    await start(w, { communityId: id.toUpperCase() });

    const [lower, upper] = w.fakes.hit.mock.calls.map((call) => call[1]);
    expect(upper).toEqual(lower);
  });

  it("sends the provider no donor field, whatever the input carries", async () => {
    const w = world();

    await start(w, {
      donorName: "Sentinel Donor",
      donorEmail: "sentinel@example.test",
      phone: "sentinel-phone",
    });

    expect(w.sent).toEqual([
      {
        account: "acct_test_synthetic",
        input: {
          reference: "reference-1",
          amountMinor: 2500,
          frequency: "once",
          description: "Synthetic appeal",
          successUrl: SUCCESS,
          cancelUrl: CANCEL,
          collectBillingAddress: false,
        },
      },
    ]);
  });

  it.each([
    ["failed", "turnstile_failed"],
    ["unavailable", "turnstile_unavailable"],
  ])("stops at Turnstile when it is %s", async (verdict, kind) => {
    const w = world();
    w.fakes.verify.mockResolvedValue(verdict);

    expect(await start(w)).toEqual({ kind });
    expect(findCommunityOrganisationId).not.toHaveBeenCalled();
    expect(w.fakes.hit).not.toHaveBeenCalled();
    expect(w.fakes.open).not.toHaveBeenCalled();
  });

  it.each(["unknown", "not entitled"])("finds no community when it is %s", async (why) => {
    const w = world();
    if (why === "unknown") {
      vi.mocked(findCommunityOrganisationId).mockResolvedValue(null);
    } else {
      vi.mocked(checkEntitlement).mockResolvedValue(false);
    }

    expect(await start(w)).toEqual({ kind: "community_not_found" });
    expect(w.fakes.hit).not.toHaveBeenCalled();
    expect(w.fakes.open).not.toHaveBeenCalled();
  });

  it("stops over the limit, before the return addresses or any row", async () => {
    const w = world();
    w.fakes.hit.mockResolvedValue(false);

    expect(await start(w)).toEqual({ kind: "rate_limited" });
    expect(w.fakes.returnUrls).not.toHaveBeenCalled();
    expect(w.fakes.open).not.toHaveBeenCalled();
  });

  it.each(CHECKOUT_REFUSALS)("answers the refusal %s", async (code) => {
    const w = world();
    w.fakes.open.mockRejectedValue(new CheckoutRefusal(code));

    expect(await start(w)).toEqual({ kind: "refused", code });
    expect(w.fakes.create).not.toHaveBeenCalled();
    expect(w.fakes.failed).not.toHaveBeenCalled();
  });

  it.each([
    ["fee_not_supported", "recurring_not_available"],
    ["account_not_ready", "payments_not_ready"],
    ["provider_unavailable", "provider_unavailable"],
    ["already_refunded", "provider_unavailable"],
  ] as const)("fails the pending payment when the provider says %s", async (code, kind) => {
    const w = world();
    w.fakes.create.mockRejectedValue(new PaymentError(code));

    expect(await start(w)).toEqual({ kind });
    expect(w.fakes.failed).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      "payment-1",
    );
    expect(w.fakes.attach).not.toHaveBeenCalled();
  });

  it("fails the pending payment when the session cannot be attached", async () => {
    const w = world();
    w.fakes.attach.mockRejectedValue(new Error("synthetic"));

    expect(await start(w)).toEqual({ kind: "unexpected" });
    expect(w.fakes.failed).toHaveBeenCalledTimes(1);
  });

  it("writes no row when the return addresses cannot be built", async () => {
    const w = world();
    w.fakes.returnUrls.mockRejectedValue(new Error("synthetic"));

    expect(await start(w)).toEqual({ kind: "unexpected" });
    expect(w.fakes.open).not.toHaveBeenCalled();
  });
});

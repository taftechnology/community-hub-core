// A harness for the ops billing integration tests that need a passkey operator, a fake Stripe that
// keeps subscriptions, schedules and coupons in memory, and a fake billing notice service. It never
// touches the network. Used by the special pricing and price move tests.
import {
  createHash,
  generateKeyPairSync,
  sign as signDer,
  verify,
  type KeyObject,
} from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendPlanPrice,
  BillingNoticeError,
  BillingUnavailable,
  recordProduct,
  setMode,
  type BillingNoticeErrorCode,
  type BillingNotices,
  type CheckoutSessionState,
  type CreateCheckoutSessionInput,
  type CreateCouponInput,
  type CreateCustomPriceInput,
  type CreatePortalSessionInput,
  type CreateScheduleInput,
  type MarkScheduleInput,
  type CreateSetupFeePriceInput,
  type SchedulePhase,
  type SetSubscriptionDiscountInput,
  type StripeBilling,
  type StripePrice,
  type StripeSchedule,
  type StripeSubscription,
  type StripeWebhookEvent,
  type UpdateQuantityInput,
  type UpdateSchedulePhasesInput,
} from "@community-hub/billing";
import { bootstrapOwner, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { opsPasskeyAuthenticateOptionsResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";
import { findOrCreateUserByEmail, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import type { GateRoute } from "./gate.js";
import { opsRoutes, type OpsDeps } from "./ops-routes.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

export const OPS_HOSTNAME = "ops.au.example.test";
export const OPS_ORIGIN = `https://${OPS_HOSTNAME}`;
const ADMIN_ORIGIN = "https://admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888866";
const COOKIE = "__Host-ops_at";
export const TICKET = "SUP-9201";
export const BILLING = "/v1/ops/billing";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = (data: Uint8Array): Uint8Array =>
  new Uint8Array(createHash("sha256").update(data).digest());

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

type Signer = { cose: Uint8Array; sign: (data: Uint8Array) => Uint8Array };

function newSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  return {
    cose,
    sign: (data) =>
      new Uint8Array(signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" })),
  };
}

export type AssertionBody = {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};

type Credential = { id: Uint8Array; signer: Signer };
export type Operator = { userId: string; token: string; credential: Credential };
export type Answer = { status: number; text: string; json: () => unknown };

function assertionFor(credential: Credential, challenge: string): AssertionBody {
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin: OPS_ORIGIN }),
  );
  const authData = concat([
    sha256(new TextEncoder().encode(OPS_HOSTNAME)),
    Uint8Array.of(0x05),
    new Uint8Array(4),
  ]);
  const signature = credential.signer.sign(concat([authData, sha256(clientData)]));
  return {
    credentialId: b64(credential.id),
    clientDataJSON: b64(clientData),
    authenticatorData: b64(authData),
    signature: b64(signature),
  };
}

class MemoryOtpMail implements OtpMail {
  send(): Promise<void> {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------------------------
// A Stripe that keeps its objects in memory.

export type FakeSubscription = {
  id: string;
  customerId: string;
  status: string;
  quantity: number;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  billingCycleAnchor: Date;
  trialEnd: Date | null;
  priceId: string;
  taxRateId: string | null;
  couponId: string | null;
  couponManaged: boolean;
  scheduleId: string | null;
  organisationId: string | null;
};

export type FakeSchedule = {
  id: string;
  subscriptionId: string;
  chManaged: boolean;
  // Stripe's status; absent is `active`.
  status?: string;
  phases: SchedulePhase[];
};

export class FakeStripe {
  readonly subscriptions = new Map<string, FakeSubscription>();
  readonly schedules = new Map<string, FakeSchedule>();
  readonly coupons = new Map<string, CreateCouponInput & { id: string }>();
  readonly customPrices = new Map<string, CreateCustomPriceInput & { id: string }>();
  // Every Stripe write, in order, as `method` or `method:detail`.
  calls: string[] = [];
  // The plan Prices by lookup key, and each Price's lookup key and `ch_plan_key` tag (for the tenant
  // routes and the webhook, which read a subscription's plan from them).
  readonly lookups = new Map<string, StripePrice>();
  readonly priceTags = new Map<string, { lookupKey: string | null; planKeyTag: string | null }>();
  readonly checkoutSessions: (CreateCheckoutSessionInput & { id: string })[] = [];
  readonly portalSessions: CreatePortalSessionInput[] = [];
  readonly setupFeePrices = new Map<string, CreateSetupFeePriceInput & { id: string }>();
  // The event `verifyEvent` answers with.
  nextEvent: StripeWebhookEvent | null = null;
  // The next call to one of these methods throws.
  failNext = new Map<string, BillingUnavailable>();
  // The next schedule update is refused as if the phase had already begun.
  refuseNextScheduleUpdate = false;
  // Every schedule phase write that was sent, failed ones included: its key and the counts it
  // carried. As Stripe does, a key sent again with other counts is refused.
  readonly scheduleWrites: { key: string; quantities: number[] }[] = [];
  // Runs just before the named method does its work (for races: something else happens first).
  readonly before = new Map<string, () => Promise<void>>();
  now = (): Date => new Date();
  private counter = 0;
  private readonly byKey = new Map<string, unknown>();

  private id(prefix: string): string {
    this.counter += 1;
    return `${prefix}_t${this.counter}_${newId().replaceAll("-", "").slice(-8)}`;
  }

  private maybeFail(method: string): void {
    const failure = this.failNext.get(method);
    if (failure !== undefined) {
      this.failNext.delete(method);
      throw failure;
    }
  }

  private once<T>(key: string, make: () => T): T {
    if (this.byKey.has(key)) {
      return this.byKey.get(key) as T;
    }
    const value = make();
    this.byKey.set(key, value);
    return value;
  }

  addSubscription(
    input: Partial<FakeSubscription> & { id: string; priceId: string },
  ): FakeSubscription {
    const start = input.currentPeriodStart ?? new Date("2026-12-15T03:00:00Z");
    const sub: FakeSubscription = {
      customerId: this.id("cus"),
      status: "active",
      quantity: 1,
      currentPeriodStart: start,
      currentPeriodEnd: new Date("2027-01-15T03:00:00Z"),
      billingCycleAnchor: start,
      trialEnd: null,
      taxRateId: null,
      couponId: null,
      couponManaged: true,
      scheduleId: null,
      organisationId: null,
      ...input,
    };
    this.subscriptions.set(sub.id, sub);
    return sub;
  }

  private scheduleOf(id: string): FakeSchedule {
    const schedule = this.schedules.get(id);
    if (schedule === undefined) {
      throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
    }
    return schedule;
  }

  private ours(schedule: FakeSchedule, recorded: string | null | undefined): boolean {
    return schedule.chManaged || recorded === schedule.id;
  }

  private toSchedule(schedule: FakeSchedule): StripeSchedule {
    return {
      id: schedule.id,
      chManaged: schedule.chManaged,
      status: schedule.status ?? "active",
      phases: schedule.phases.map((phase) => ({
        startDate: phase.startDate,
        endDate: phase.endDate,
        priceId: phase.priceId,
        couponId: phase.couponId ?? null,
      })),
    };
  }

  // What Stripe does when a customer pays a Checkout session: it makes the subscription the session
  // describes, with the session's coupon and trial.
  completeCheckout(
    sessionId: string,
    start: Date,
  ): { subscription: FakeSubscription; session: CreateCheckoutSessionInput & { id: string } } {
    const session = this.checkoutSessions.find((item) => item.id === sessionId);
    if (session === undefined) {
      throw new Error(`no checkout session ${sessionId}`);
    }
    const trialEnd =
      session.trialDays === undefined
        ? null
        : new Date(start.getTime() + session.trialDays * 86_400_000);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const subscription = this.addSubscription({
      id: `sub_cs_${newId().replaceAll("-", "").slice(-12)}`,
      priceId: session.priceId,
      quantity: session.quantity,
      status: trialEnd === null ? "active" : "trialing",
      trialEnd,
      currentPeriodStart: start,
      currentPeriodEnd: trialEnd ?? end,
      billingCycleAnchor: trialEnd ?? start,
      taxRateId: session.taxRateId,
      couponId: session.discountCouponId ?? null,
      organisationId: session.organisationId,
    });
    return { subscription, session };
  }

  readonly port = {
    findPriceByLookupKey: async (key: string): Promise<StripePrice | null> =>
      this.lookups.get(key) ?? null,
    createCheckoutSession: async (input: CreateCheckoutSessionInput) => {
      this.maybeFail("createCheckoutSession");
      const id = `cs_h_${newId().replaceAll("-", "").slice(-10)}`;
      this.checkoutSessions.push({ ...input, id });
      return { id, url: `https://checkout.example.test/${id}` };
    },
    createPortalSession: async (input: CreatePortalSessionInput) => {
      this.maybeFail("createPortalSession");
      this.portalSessions.push(input);
      return { url: "https://portal.example.test/session" };
    },
    createSetupFeePrice: async (input: CreateSetupFeePriceInput): Promise<StripePrice> => {
      this.maybeFail("createSetupFeePrice");
      const price = this.once(input.idempotencyKey, () => {
        this.calls.push("createSetupFeePrice");
        const created = { ...input, id: this.id("price_fee") };
        this.setupFeePrices.set(created.id, created);
        this.priceTags.set(created.id, { lookupKey: null, planKeyTag: "setup_fee" });
        return created;
      });
      return {
        id: price.id,
        lookupKey: null,
        productId: input.productId,
        currency: "aud",
        planKeyTag: "setup_fee",
        unitAmount: input.amountMinor,
        recurring: false,
        interval: null,
        intervalCount: null,
        taxBehavior: "exclusive",
      };
    },
    checkoutSessionLineItems: async (sessionId: string) => {
      const session = this.checkoutSessions.find((item) => item.id === sessionId);
      const lines = [
        { priceId: session?.priceId ?? "", planKeyTag: null as string | null },
        ...(session?.extraLineItems ?? []).map((line) => ({
          priceId: line.priceId,
          planKeyTag: this.priceTags.get(line.priceId)?.planKeyTag ?? null,
        })),
      ];
      return lines;
    },
    expireCheckoutSession: async () => ({ expired: true }),
    checkoutSessionStatus: async (): Promise<CheckoutSessionState> => "expired",
    setPauseCollection: async () => undefined,
    updateQuantity: async (input: UpdateQuantityInput) => {
      this.maybeFail("updateQuantity");
      this.once(input.idempotencyKey, () => {
        const sub = this.subscriptions.get(input.subscriptionId);
        if (sub === undefined) {
          throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
        }
        this.calls.push(`updateQuantity:${input.quantity}`);
        sub.quantity = input.quantity;
        return null;
      });
    },
    verifyEvent: async (): Promise<StripeWebhookEvent> => {
      if (this.nextEvent === null) {
        throw new BillingUnavailable("STRIPE_API");
      }
      return this.nextEvent;
    },
    retrieveSubscription: async (id: string): Promise<StripeSubscription> => {
      this.maybeFail("retrieveSubscription");
      const sub = this.subscriptions.get(id);
      if (sub === undefined) {
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      return {
        id: sub.id,
        customerId: sub.customerId,
        status: sub.status,
        lookupKey: this.priceTags.get(sub.priceId)?.lookupKey ?? null,
        quantity: sub.quantity,
        currentPeriodEnd: sub.currentPeriodEnd,
        currentPeriodStart: sub.currentPeriodStart,
        billingCycleAnchor: sub.billingCycleAnchor,
        trialEnd: sub.trialEnd,
        taxRateId: sub.taxRateId,
        organisationIdMetadata: sub.organisationId,
        priceId: sub.priceId,
        planKeyTag:
          this.customPrices.get(sub.priceId)?.planKey ??
          this.priceTags.get(sub.priceId)?.planKeyTag ??
          null,
        discounts:
          sub.couponId === null ? [] : [{ couponId: sub.couponId, chManaged: sub.couponManaged }],
        scheduleId: sub.scheduleId,
      };
    },
    createCoupon: async (input: CreateCouponInput) => {
      this.maybeFail("createCoupon");
      return this.once(input.idempotencyKey, () => {
        this.calls.push("createCoupon");
        const coupon = { ...input, id: this.id("co") };
        this.coupons.set(coupon.id, coupon);
        return { id: coupon.id };
      });
    },
    createCustomPrice: async (input: CreateCustomPriceInput) => {
      this.maybeFail("createCustomPrice");
      return this.once(input.idempotencyKey, () => {
        this.calls.push("createCustomPrice");
        const price = { ...input, id: this.id("price_custom") };
        this.customPrices.set(price.id, price);
        return {
          id: price.id,
          productId: input.productId,
          currency: "aud",
          planKeyTag: input.planKey,
          unitAmount: input.amountMinor,
          recurring: true,
          interval: "month",
          intervalCount: 1,
          taxBehavior: "exclusive",
        };
      });
    },
    createScheduleFromSubscription: async (input: CreateScheduleInput): Promise<StripeSchedule> => {
      this.maybeFail("createScheduleFromSubscription");
      await this.before.get("createScheduleFromSubscription")?.();
      const sub = this.subscriptions.get(input.subscriptionId);
      if (sub === undefined) {
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      if (sub.scheduleId !== null) {
        const existing = this.scheduleOf(sub.scheduleId);
        if (!this.ours(existing, input.recordedScheduleId)) {
          throw new BillingUnavailable("STRIPE_SCHEDULE_FOREIGN");
        }
        return this.toSchedule(existing);
      }
      this.calls.push("createScheduleFromSubscription");
      const schedule: FakeSchedule = {
        id: this.id("sub_sched"),
        subscriptionId: sub.id,
        chManaged: false,
        phases: [
          {
            startDate: sub.currentPeriodStart,
            endDate: sub.currentPeriodEnd,
            priceId: sub.priceId,
            quantity: sub.quantity,
            taxRateId: sub.taxRateId,
            couponId: sub.couponId,
            prorationBehavior: "none",
          },
        ],
      };
      this.schedules.set(schedule.id, schedule);
      sub.scheduleId = schedule.id;
      return this.toSchedule(schedule);
    },
    markSchedule: async (input: MarkScheduleInput): Promise<StripeSchedule> => {
      this.maybeFail("markSchedule");
      const schedule = this.scheduleOf(input.scheduleId);
      if (!this.ours(schedule, input.recordedScheduleId)) {
        throw new BillingUnavailable("STRIPE_SCHEDULE_FOREIGN");
      }
      schedule.chManaged = true;
      return this.toSchedule(schedule);
    },
    updateSchedulePhases: async (input: UpdateSchedulePhasesInput): Promise<StripeSchedule> => {
      const quantities = input.phases.map((phase) => phase.quantity);
      const reused = this.scheduleWrites.find((write) => write.key === input.idempotencyKey);
      this.scheduleWrites.push({ key: input.idempotencyKey, quantities });
      if (reused !== undefined && reused.quantities.join() !== quantities.join()) {
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      this.maybeFail("updateSchedulePhases");
      await this.before.get("updateSchedulePhases")?.();
      const schedule = this.scheduleOf(input.scheduleId);
      if (!this.ours(schedule, input.recordedScheduleId)) {
        throw new BillingUnavailable("STRIPE_SCHEDULE_FOREIGN");
      }
      if (this.refuseNextScheduleUpdate) {
        this.refuseNextScheduleUpdate = false;
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      // Stripe refuses a phase that does not end after it starts.
      if (input.phases.some((phase) => phase.endDate.getTime() <= phase.startDate.getTime())) {
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      this.calls.push("updateSchedulePhases");
      schedule.phases = [...input.phases];
      schedule.chManaged = true;
      return this.toSchedule(schedule);
    },
    readSchedule: async (scheduleId: string): Promise<StripeSchedule> => {
      this.maybeFail("readSchedule");
      return this.toSchedule(this.scheduleOf(scheduleId));
    },
    releaseSchedule: async (
      scheduleId: string,
      _changeId: string,
      _key: string,
      recorded?: string | null,
    ): Promise<void> => {
      this.maybeFail("releaseSchedule");
      const schedule = this.scheduleOf(scheduleId);
      if (!this.ours(schedule, recorded)) {
        throw new BillingUnavailable("STRIPE_SCHEDULE_FOREIGN");
      }
      this.calls.push("releaseSchedule");
      this.schedules.delete(scheduleId);
      const sub = this.subscriptions.get(schedule.subscriptionId);
      if (sub !== undefined) {
        sub.scheduleId = null;
      }
    },
    setSubscriptionDiscount: async (input: SetSubscriptionDiscountInput): Promise<void> => {
      this.maybeFail("setSubscriptionDiscount");
      const sub = this.subscriptions.get(input.subscriptionId);
      if (sub === undefined) {
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      if (sub.couponId !== null && !sub.couponManaged) {
        throw new BillingUnavailable("STRIPE_DISCOUNT_FOREIGN");
      }
      this.calls.push(input.couponId === null ? "removeDiscount" : "setSubscriptionDiscount");
      sub.couponId = input.couponId;
      sub.couponManaged = true;
    },
  };

  get asStripe(): StripeBilling {
    return this.port as unknown as StripeBilling;
  }
}

// ---------------------------------------------------------------------------------------------
// Billing notices that record what they were asked to send.

export type NoticeCall = { kind: string; organisationId: string; notice: Record<string, unknown> };

export class FakeNotices implements BillingNotices {
  calls: NoticeCall[] = [];
  // When set, every send throws this, as the real service does.
  failure: BillingNoticeErrorCode | null = null;
  recipients = 2;
  // Runs inside each send, before it answers (for order checks).
  onSend: ((call: NoticeCall) => Promise<void>) | undefined;

  private async send(
    kind: string,
    organisationId: string,
    notice: object,
  ): Promise<{ recipients: number }> {
    const call = { kind, organisationId, notice: notice as Record<string, unknown> };
    this.calls.push(call);
    await this.onSend?.(call);
    if (this.failure !== null) {
      throw new BillingNoticeError(this.failure);
    }
    return { recipients: this.recipients };
  }

  specialPricingSet = (organisationId: string, notice: object) =>
    this.send("special_pricing_set", organisationId, notice);
  priceMoveNotice = (organisationId: string, notice: object) =>
    this.send("price_move_notice", organisationId, notice);
  priceMoveCancelled = (organisationId: string, notice: object) =>
    this.send("price_move_cancelled", organisationId, notice);
  specialPricingEnding = (organisationId: string, notice: object) =>
    this.send("special_pricing_ending", organisationId, notice);
}

// ---------------------------------------------------------------------------------------------

export type SeedSubscription = {
  // Defaults to growth.
  planKey?: "starter" | "growth";
  quantity?: number;
  trialEnd?: Date | null;
  priceId?: string;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  billingCycleAnchor?: Date;
};

export const PLAN_AMOUNTS = { starter: 20000, growth: 50000, setup_fee: 100000 } as const;

export type Harness = Awaited<ReturnType<typeof createOpsBillingHarness>>;

export async function createOpsBillingHarness() {
  const clock = { now: new Date("2026-12-20T12:00:00Z") };
  const stripe = new FakeStripe();
  stripe.now = () => clock.now;
  const notices = new FakeNotices();
  const logged: string[] = [];
  const userIds: string[] = [];
  const challengeIds: string[] = [];
  const orgIds: string[] = [];
  const communityIds: string[] = [];
  const tenantUserIds: string[] = [];
  const productIds: string[] = [];
  const priceIds: string[] = [];

  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
  const runtime = loadRuntime();
  const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  await identity`delete from identity.identity_keys`;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  // The plans, their products and their current list Prices.
  for (const [key, lookup] of [
    ["starter", "starter_monthly"],
    ["growth", "growth_monthly"],
  ] as const) {
    await upsertPlan(platform, { key, entitlements: [{ key: "members.view", limit: null }] });
    await setPlanBilling(platform, key, { stripeLookupKey: lookup, trialEligible: false });
  }
  const listPriceIds: Record<string, string> = {};
  const harnessUser = newId();
  for (const key of ["starter", "growth", "setup_fee"] as const) {
    const existing = await recordProduct(platform, key, `prod_h_${key}_${newId().slice(-8)}`);
    if (existing.stripeProductId.startsWith("prod_h_")) {
      productIds.push(existing.stripeProductId);
    }
    const priceId = `price_h_${key}_${newId().slice(-8)}`;
    listPriceIds[key] = priceId;
    priceIds.push(priceId);
    const lookupKey = key === "setup_fee" ? "setup_fee" : `${key}_monthly`;
    stripe.priceTags.set(priceId, {
      lookupKey,
      planKeyTag: key === "setup_fee" ? "setup_fee" : null,
    });
    stripe.lookups.set(lookupKey, {
      id: priceId,
      lookupKey,
      productId: existing.stripeProductId,
      currency: "aud",
      planKeyTag: key === "setup_fee" ? "setup_fee" : null,
      unitAmount: PLAN_AMOUNTS[key],
      recurring: key !== "setup_fee",
      interval: key === "setup_fee" ? null : "month",
      intervalCount: key === "setup_fee" ? null : 1,
      taxBehavior: "exclusive",
    });
    await appendPlanPrice(platform, {
      priceKey: key,
      amountMinor: PLAN_AMOUNTS[key],
      stripePriceId: priceId,
      previousStripePriceId: null,
      reason: "tagged",
      operatorUserId: harnessUser,
      createdAt: new Date("2026-12-01T00:00:00Z"),
    });
  }

  const deps: OpsDeps = {
    checkout,
    appCheckout: checkout,
    stripe: stripe.asStripe,
    kms,
    keyArn: KEY_ARN,
    mail: new MemoryOtpMail(),
    now: () => clock.now,
    opsHostname: OPS_HOSTNAME,
    log: (message: string) => {
      logged.push(message);
    },
    adminOrigin: ADMIN_ORIGIN,
    billingNotices: notices,
  };
  let routes: GateRoute[] = opsRoutes(deps);
  function rebuildRoutes(overrides: Partial<OpsDeps>): void {
    routes = opsRoutes({ ...deps, ...overrides });
  }

  function routeFor(pattern: string): GateRoute {
    const route = routes.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${pattern} is not registered`);
    }
    return route;
  }

  async function post(pattern: string, token: string, body: unknown): Promise<Answer> {
    const route = routeFor(pattern);
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        "x-community-hub-hostname": OPS_HOSTNAME,
        origin: OPS_ORIGIN,
        cookie: `${COOKIE}=${token}`,
      }),
      body: JSON.stringify(body),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    const text = await response.text();
    return {
      status: response.status,
      text,
      json: () => (text === "" ? null : JSON.parse(text)),
    };
  }

  async function newOperator(label: string, roleKey: string): Promise<Operator> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${new Date(clock.now.getTime() - 2 * hour)}, ${new Date(clock.now.getTime() - hour)},
        ${new Date(clock.now.getTime() - hour)}, ${null}
      )
    `;
    const credential: Credential = {
      id: new Uint8Array(Buffer.from(newId())),
      signer: newSigner(),
    };
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(credential.id)}, ${Buffer.from(credential.signer.cose)},
        0, ${OPS_HOSTNAME}, true, ${clock.now}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: clock.now,
      kind: "operator",
      absoluteExpiresAt: new Date(clock.now.getTime() + 8 * 3_600_000),
    });
    return { userId, token: session.accessToken, credential };
  }

  async function freshAssertion(operator: Operator): Promise<AssertionBody> {
    const answer = await post(`${BILLING}/options`, operator.token, {});
    if (answer.status !== 200) {
      throw new Error(`passkey options answered ${answer.status}`);
    }
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(answer.json());
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  async function write(
    operator: Operator,
    pattern: string,
    body: Record<string, unknown>,
    ticket: string = TICKET,
  ): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(pattern, operator.token, { ...body, ticketReference: ticket, assertion });
  }

  async function events(action: string, operatorUserId: string) {
    return direct<
      {
        target_organisation_id: string | null;
        ticket_reference: string | null;
        request_id: string | null;
      }[]
    >`
      select target_organisation_id::text as target_organisation_id, ticket_reference,
             request_id::text as request_id
      from identity.operator_events
      where action = ${action} and user_id = ${operatorUserId}
      order by occurred_at, id
    `;
  }

  /**
   * A self-serve organisation. With `subscription` it has a live subscription on a list Price (or
   * `priceId`), in the Stripe fake and in the account row. Without it, it is waiting for Checkout.
   */
  async function newOrganisation(
    label: string,
    options: {
      subscription?: SeedSubscription;
      mode?: "self_serve" | "invoiced";
      planKey?: "starter" | "growth";
    } = {},
  ): Promise<string> {
    const orgId = newId();
    orgIds.push(orgId);
    await platform`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}::uuid, ${`sp-${label}-${orgId.replaceAll("-", "").slice(-8)}`}, 'au', 'explicit')
    `;
    await setMode(platform, orgId, options.mode ?? "self_serve");
    const planKey = options.subscription?.planKey ?? options.planKey ?? "growth";
    await direct`
      update platform.billing_accounts
      set plan_lookup_key = ${`${planKey}_monthly`}
      where organisation_id = ${orgId}::uuid
    `;
    if (options.subscription !== undefined) {
      const s = options.subscription;
      const subId = `sub_h_${orgId.replaceAll("-", "").slice(-12)}`;
      const priceId = s.priceId ?? listPriceIds[planKey] ?? "";
      const sub = stripe.addSubscription({
        id: subId,
        priceId,
        quantity: s.quantity ?? 1,
        trialEnd: s.trialEnd ?? null,
        organisationId: orgId,
        ...(s.currentPeriodStart === undefined ? {} : { currentPeriodStart: s.currentPeriodStart }),
        ...(s.currentPeriodEnd === undefined ? {} : { currentPeriodEnd: s.currentPeriodEnd }),
        ...(s.billingCycleAnchor === undefined ? {} : { billingCycleAnchor: s.billingCycleAnchor }),
      });
      await direct`
        update platform.billing_accounts
        set stripe_customer_id = ${sub.customerId}, stripe_subscription_id = ${sub.id},
            stripe_status = ${s.trialEnd ? "trialing" : "active"}, quantity = ${sub.quantity},
            current_period_end = ${sub.currentPeriodEnd}, trial_end = ${sub.trialEnd},
            stripe_price_id = ${priceId}, synced_at = ${clock.now}
        where organisation_id = ${orgId}::uuid
      `;
      // Billed for several communities, so it has them. An organisation billed for one needs none
      // here: the count used for a schedule is never under one.
      for (let i = 0; sub.quantity > 1 && i < sub.quantity; i += 1) {
        await newCommunity(orgId);
      }
    }
    return orgId;
  }

  // A community for an organisation, so tenant routes can address it by slug.
  async function newCommunity(orgId: string): Promise<{ communityId: string; slug: string }> {
    const communityId = newId();
    const slug = `spc-${communityId.replaceAll("-", "").slice(-10)}`;
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
    `;
    communityIds.push(communityId);
    return { communityId, slug };
  }

  // A signed-in tenant user: the community's owner, or a plain member (no billing permission).
  async function newTenantUser(
    orgId: string,
    communityId: string,
    role: "owner" | "member",
    owner?: { userId: string },
  ): Promise<{ userId: string; accessToken: string }> {
    const session = await signInWithTotpInProcess(
      identity,
      kms,
      KEY_ARN,
      `tenant-${role}-${newId().slice(-8)}@example.com`,
      clock.now,
    );
    tenantUserIds.push(session.userId);
    userIds.push(session.userId);
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId, communityId }, async (tx) => {
        if (role === "owner") {
          await bootstrapOwner(tx, {
            now: clock.now,
            userId: session.userId,
            actorUserId: session.userId,
          });
          return;
        }
        await addMember(tx, session.userId);
        await grantRole(tx, {
          now: clock.now,
          userId: session.userId,
          roleKey: "member",
          customRoleId: null,
          actorUserId: owner?.userId ?? session.userId,
        });
      }),
    );
    return session;
  }

  async function specialPrices(orgId: string) {
    return direct<
      {
        id: string;
        state: string;
        kind: string;
        failure_code: string | null;
        ends_on: string | null;
        starts_on: string | null;
        set_notice_sent_at: Date | null;
        set_notice_recipients: number | null;
        end_notice_sent_at: Date | null;
        stripe_coupon_id: string | null;
        stripe_price_id: string | null;
        stripe_schedule_id: string | null;
        plan_key: string;
        duration: string;
      }[]
    >`
      select id, state, kind, failure_code, ends_on::text as ends_on, starts_on::text as starts_on,
             set_notice_sent_at, set_notice_recipients, end_notice_sent_at, stripe_coupon_id,
             stripe_price_id, stripe_schedule_id, plan_key, duration
      from platform.special_prices where organisation_id = ${orgId}::uuid
      order by created_at, id
    `;
  }

  // The plan's list Price goes up: a new Price is recorded as the current one. Subscriptions seeded
  // afterwards on `listPriceIds[planKey]` (the older Price) are out of date.
  async function raiseListPrice(
    planKey: "starter" | "growth",
    amountMinor: number,
    createdAt: Date = new Date("2026-12-10T00:00:00Z"),
  ): Promise<string> {
    const priceId = `price_h_${planKey}_new_${newId().slice(-8)}`;
    priceIds.push(priceId);
    stripe.priceTags.set(priceId, { lookupKey: null, planKeyTag: null });
    await appendPlanPrice(platform, {
      priceKey: planKey,
      amountMinor,
      stripePriceId: priceId,
      previousStripePriceId: listPriceIds[planKey] ?? null,
      reason: "changed",
      operatorUserId: harnessUser,
      createdAt,
    });
    return priceId;
  }

  async function priceMoves(orgId: string) {
    return direct<
      {
        id: string;
        run_id: string | null;
        state: string;
        failure_code: string | null;
        send_claimed_at: Date | null;
        notice_sent_at: Date | null;
        notice_recipients: number | null;
        starts_on: string | null;
        stripe_schedule_id: string | null;
        from_amount_minor: number;
        to_amount_minor: number;
        from_stripe_price_id: string;
        to_stripe_price_id: string;
        quantity: number;
      }[]
    >`
      select id, run_id, state, failure_code, send_claimed_at, notice_sent_at, notice_recipients,
             starts_on::text as starts_on, stripe_schedule_id, from_amount_minor, to_amount_minor,
             from_stripe_price_id, to_stripe_price_id, quantity
      from platform.price_moves where organisation_id = ${orgId}::uuid
      order by created_at, id
    `;
  }

  async function account(orgId: string) {
    const rows = await direct<
      {
        stripe_schedule_id: string | null;
        setup_fee_override_minor: number | null;
        setup_fee_override_reason: string | null;
        stripe_subscription_id: string | null;
        setup_fee_paid_at: Date | null;
      }[]
    >`
      select stripe_schedule_id, setup_fee_override_minor, setup_fee_override_reason,
             stripe_subscription_id, setup_fee_paid_at
      from platform.billing_accounts where organisation_id = ${orgId}::uuid
    `;
    return rows[0];
  }

  // The Stripe schedule attached to the organisation's subscription, if any.
  async function scheduleOf(orgId: string): Promise<FakeSchedule | undefined> {
    const row = await account(orgId);
    const sub =
      row?.stripe_subscription_id == null
        ? undefined
        : stripe.subscriptions.get(row.stripe_subscription_id);
    return sub?.scheduleId == null ? undefined : stripe.schedules.get(sub.scheduleId);
  }

  function subscriptionOf(subscriptionId: string | null | undefined): FakeSubscription | undefined {
    return subscriptionId == null ? undefined : stripe.subscriptions.get(subscriptionId);
  }

  async function stop(): Promise<void> {
    // plan_prices and stripe_products are append-only for the platform role; the migrator cleans up.
    await direct.unsafe(
      "delete from platform.plan_prices where stripe_price_id = any($1::text[]) or operator_user_id = any($2::uuid[])",
      [priceIds, [...userIds, harnessUser]],
    );
    if (productIds.length > 0) {
      await direct.unsafe(
        "delete from platform.stripe_products where stripe_product_id = any($1::text[])",
        [productIds],
      );
    }
    if (orgIds.length > 0) {
      await direct.unsafe(
        "delete from platform.price_moves where organisation_id = any($1::uuid[])",
        [orgIds],
      );
      await direct.unsafe(
        "delete from platform.price_move_runs where created_by = any($1::uuid[])",
        [userIds],
      );
      await direct.unsafe(
        "delete from platform.special_prices where organisation_id = any($1::uuid[])",
        [orgIds],
      );
    }
    if (communityIds.length > 0) {
      await direct.unsafe(
        "delete from platform.community_allocations where community_id = any($1::uuid[])",
        [communityIds],
      );
      await direct.unsafe("delete from platform.communities where id = any($1::uuid[])", [
        communityIds,
      ]);
    }
    if (userIds.length > 0) {
      await direct.unsafe("delete from identity.operator_events where user_id = any($1::uuid[])", [
        userIds,
      ]);
      for (const table of [
        "operator_grants",
        "passkey_credentials",
        "passkey_challenges",
        "sessions",
        "totp_credentials",
        "setup_codes",
        "backup_codes",
      ]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
          userIds,
        ]);
      }
    }
    if (tenantUserIds.length > 0) {
      await direct.unsafe("delete from identity.users where id = any($1::uuid[])", [tenantUserIds]);
    }
    if (challengeIds.length > 0) {
      await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
        challengeIds.filter((id) => id !== ""),
      ]);
    }
    if (orgIds.length > 0) {
      await direct.unsafe(
        "delete from platform.organisation_plans where organisation_id = any($1::uuid[])",
        [orgIds],
      );
    }
    for (const orgId of orgIds) {
      await direct`delete from platform.billing_accounts where organisation_id = ${orgId}::uuid`;
      await platform`delete from platform.organisations where id = ${orgId}::uuid`;
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }

  return {
    clock,
    stripe,
    notices,
    logged,
    listPriceIds,
    direct,
    platform,
    identity,
    app,
    kms,
    keyArn: KEY_ARN,
    adminOrigin: ADMIN_ORIGIN,
    checkout,
    post,
    write,
    events,
    newOperator,
    newOrganisation,
    newCommunity,
    newTenantUser,
    specialPrices,
    raiseListPrice,
    priceMoves,
    account,
    // A second connection as the migrator, for a test that holds a lock open.
    openDirect: () => createPlaintextDirectSql(runtime.productOnlyUrl),
    scheduleOf,
    subscriptionOf,
    freshAssertion,
    rebuildRoutes,
    routeCount: () => routes.length,
    stop,
  };
}

// ---- Push keys, for the push sender's tests ----

// Keys made for one test run, so that none is ever committed. For tests only.

const pem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();

export function testKeys(extra: Record<string, unknown> = {}) {
  const apple = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const value = {
    apple: { team_id: "SYNTHTEAM1", key_id: "SYNTHKEY01", private_key: pem(apple.privateKey) },
    google: {
      project_id: "synthetic-project",
      client_email: "push@synthetic-project.example.test",
      private_key: pem(google.privateKey),
      ...extra,
    },
  };
  return {
    value,
    json: JSON.stringify(value),
    applePublic: apple.publicKey,
    googlePublic: google.publicKey,
  };
}

export function readToken(token: string, key: KeyObject) {
  const [header, claims, signature] = token.split(".");
  const decode = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;
  return {
    header: decode(header!),
    claims: decode(claims!),
    verified: verify(
      "sha256",
      Buffer.from(`${header!}.${claims!}`),
      { key, ...(key.asymmetricKeyType === "ec" ? { dsaEncoding: "ieee-p1363" as const } : {}) },
      Buffer.from(signature!, "base64url"),
    ),
  };
}

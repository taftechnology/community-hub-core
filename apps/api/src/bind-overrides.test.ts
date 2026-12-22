import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FormMailPort } from "@community-hub/forms";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  secretsClient: vi.fn(),
  awsKms: vi.fn(),
  sesOtp: vi.fn(),
  sesNotice: vi.fn(),
  sesMemberAccount: vi.fn(),
  sesInvitation: vi.fn(),
  sesSupport: vi.fn(),
  sesBillingNotice: vi.fn(),
  sesGiving: vi.fn(),
  stripe: vi.fn(),
  s3Store: vi.fn(),
  cdn: vi.fn(),
  filesService: vi.fn(),
}));

vi.mock("@aws-sdk/client-secrets-manager", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-secrets-manager")>(
    "@aws-sdk/client-secrets-manager",
  );
  return {
    ...actual,
    SecretsManagerClient: class {
      constructor() {
        spies.secretsClient();
      }
    },
  };
});
vi.mock("./kms/aws-kms-adapter.js", () => ({ createAwsKmsPort: spies.awsKms }));
vi.mock("./mail/ses-otp-mail.js", () => ({ createSesOtpMail: spies.sesOtp }));
vi.mock("./mail/ses-second-factor-notice.js", () => ({
  createSesSecondFactorNotice: spies.sesNotice,
}));
vi.mock("./mail/ses-member-account-mail.js", () => ({
  createSesMemberAccountMail: spies.sesMemberAccount,
}));
vi.mock("./mail/ses-invitation-mail.js", () => ({ createSesInvitationMail: spies.sesInvitation }));
vi.mock("./mail/ses-support-receipt.js", () => ({ createSesSupportReceipt: spies.sesSupport }));
vi.mock("./mail/ses-billing-notice-mail.js", () => ({
  createSesBillingNoticeMail: spies.sesBillingNotice,
}));
vi.mock("./mail/ses-giving-receipt.js", () => ({ createSesGivingReceipt: spies.sesGiving }));
vi.mock("./billing/stripe-adapter.js", async () => {
  const actual = await vi.importActual<typeof import("./billing/stripe-adapter.js")>(
    "./billing/stripe-adapter.js",
  );
  return { ...actual, createStripeBilling: spies.stripe };
});
vi.mock("./files/s3-object-store.js", () => ({
  createS3Client: () => ({}),
  createS3ObjectStore: spies.s3Store,
}));
vi.mock("./files/cloudfront-cdn.js", () => ({
  createCloudFrontClient: () => ({}),
  createCloudFrontCdn: spies.cdn,
}));
vi.mock("@community-hub/files", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/files")>("@community-hub/files");
  return { ...actual, createFilesService: spies.filesService };
});

import type { InvitationMail } from "@community-hub/access";
import type { BillingNoticeMail, StripeBilling } from "@community-hub/billing";
import type { KmsPort } from "@community-hub/crypto";
import type { ObjectStore, PublicFileCdn } from "@community-hub/files";
import type {
  MemberAccountMail,
  OperatorEnrolmentMail,
  OtpMail,
  SecondFactorNotice,
} from "@community-hub/identity";
import type { PaymentProvider } from "@community-hub/payments";
import type { ReceiptMail } from "@community-hub/giving";
import type { SupportReceiptMail } from "@community-hub/support";
import { rejectingOtpMail } from "@community-hub/identity";
import { rejectingStripeBilling } from "./billing/stripe-adapter.js";
import type { SecretReader } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { eventsPublicRoutes } from "./events-public-routes.js";
import { PUBLIC_EVENT_RSVP } from "./gate.js";
import { bindServices, type ServiceOverrides } from "./index.js";
import { withRequest } from "@community-hub/kernel";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

function baseEnv(): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: "18455",
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME: "au.api.example.test",
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "db.internal",
      PGDATABASE: "communityhub",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("test env rejected");
  }
  return read.env;
}

// Mail, billing and files switched on, so every adapter the overrides replace is reachable.
function fullEnv(): ServiceEnv {
  return {
    ...baseEnv(),
    MAIL_FROM_ADDRESS: "noreply@example.test",
    SES_CONFIGURATION_SET: "config-set",
    ADMIN_ORIGIN: "https://admin.example.test",
    BILLING_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing-abc123",
    FILES: {
      bucket: "files-bucket",
      publicBucket: "public-bucket",
      publicBaseUrl: "https://files.example.test",
      distributionId: "EDIST",
    },
  };
}

const sentinel = (name: string) => ({ name }) as never;

describe("bindServices overrides", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spies.awsKms.mockReturnValue(sentinel("aws-kms"));
    spies.sesOtp.mockReturnValue(sentinel("ses-otp"));
    spies.sesNotice.mockReturnValue(sentinel("ses-notice"));
    spies.sesMemberAccount.mockReturnValue(sentinel("ses-member-account"));
    spies.sesInvitation.mockReturnValue(sentinel("ses-invitation"));
    spies.sesSupport.mockReturnValue(sentinel("ses-support"));
    spies.sesBillingNotice.mockReturnValue(sentinel("ses-billing-notice"));
    spies.sesGiving.mockReturnValue(sentinel("ses-giving"));
    spies.stripe.mockReturnValue(sentinel("aws-stripe"));
    spies.s3Store.mockReturnValue(sentinel("s3-store"));
    spies.cdn.mockReturnValue(sentinel("cloudfront-cdn"));
    spies.filesService.mockReturnValue(sentinel("files-service"));
  });

  it("builds every AWS adapter when no overrides are given", () => {
    const bound = bindServices(fullEnv(), pem);
    expect(bound.auth.kms).toBe(spies.awsKms.mock.results[0]?.value);
    expect(spies.awsKms).toHaveBeenCalledTimes(1);
    expect(bound.auth.mail).toBe(spies.sesOtp.mock.results[0]?.value);
    expect(bound.auth.notice).toBe(spies.sesNotice.mock.results[0]?.value);
    expect(bound.member.accountMail).toBe(spies.sesMemberAccount.mock.results[0]?.value);
    expect(bound.invitations.mail).toBe(spies.sesInvitation.mock.results[0]?.value);
    expect(bound.support.receiptMail).toBe(spies.sesSupport.mock.results[0]?.value);
    expect(spies.sesBillingNotice).toHaveBeenCalledTimes(1);
    expect(bound.billing.port).toBe(spies.stripe.mock.results[0]?.value);
    expect(spies.secretsClient).toHaveBeenCalledTimes(1);

    bound.files.files?.({} as never);
    expect(spies.s3Store).toHaveBeenCalledTimes(1);
    expect(spies.cdn).toHaveBeenCalledTimes(1);
    expect(spies.filesService).toHaveBeenCalledWith(
      expect.objectContaining({
        store: spies.s3Store.mock.results[0]?.value,
        cdn: spies.cdn.mock.results[0]?.value,
      }),
    );
  });

  it("keeps the rejecting ports when mail and billing are not configured", () => {
    const bound = bindServices(baseEnv(), pem);
    expect(bound.auth.mail).toBe(rejectingOtpMail);
    expect(bound.billing.port).toBe(rejectingStripeBilling);
    expect(bound.billing.adminOrigin).toBeUndefined();
    expect(bound.files.files).toBeUndefined();
    expect(spies.sesOtp).not.toHaveBeenCalled();
  });

  it("FU-72 the people and household binds hand one forms release to the contact sweep, and the forms binds the files service", () => {
    const bound = bindServices(fullEnv(), pem);
    expect(bound.people.releaseFiles).toBeTypeOf("function");
    expect(bound.households.releaseFiles).toBe(bound.people.releaseFiles);
    expect(bound.forms.files).toBeTypeOf("function");
    const release = bound.people.releaseFiles?.({} as never);
    expect(release).toEqual(expect.objectContaining({ releaseFiles: expect.any(Function) }));
  });

  it("FU-72 without a bucket the contact sweep gets no forms release and the forms binds no files service", () => {
    const bound = bindServices(baseEnv(), pem);
    expect(bound.people.releaseFiles).toBeUndefined();
    expect(bound.households.releaseFiles).toBeUndefined();
    expect(bound.forms.files).toBeUndefined();
  });

  it("uses each override instead of constructing the AWS adapter", () => {
    const overrides = {
      kms: sentinel("kms-override") as KmsPort,
      otpMail: sentinel("otp-override") as OtpMail,
      operatorEnrolmentMail: sentinel("enrolment-link-override") as OperatorEnrolmentMail,
      secondFactorNotice: sentinel("notice-override") as SecondFactorNotice,
      memberAccountMail: sentinel("member-account-override") as MemberAccountMail,
      invitationMail: sentinel("invitation-override") as InvitationMail,
      supportReceiptMail: sentinel("support-receipt-override") as SupportReceiptMail,
      billingNoticeMail: sentinel("billing-notice-override") as BillingNoticeMail,
      givingReceiptMail: sentinel("giving-receipt-override") as ReceiptMail,
      formNoticeMail: sentinel("form-notice-override") as Pick<FormMailPort, "sendNotice">,
      formConfirmationMail: sentinel("form-confirmation-override") as Pick<
        FormMailPort,
        "sendConfirmation"
      >,
      stripeBilling: sentinel("stripe-override") as StripeBilling,
      objectStore: sentinel("store-override") as ObjectStore,
      publicFileCdn: sentinel("cdn-override") as PublicFileCdn,
      readSecret: vi.fn() as unknown as SecretReader,
      givingProvider: sentinel("giving-override") as PaymentProvider,
      verifyTurnstile: vi.fn(() => Promise.resolve("passed" as const)),
      deferred: sentinel("deferred-override") as DeferredTracker,
    } satisfies Required<ServiceOverrides>;
    const bound = bindServices(fullEnv(), pem, undefined, overrides);

    expect(bound.auth.kms).toBe(overrides.kms);
    expect(bound.ops.kms).toBe(overrides.kms);
    expect(bound.auth.mail).toBe(overrides.otpMail);
    expect(bound.ops.mail).toBe(overrides.otpMail);
    expect(bound.ops.enrolmentLinkMail).toBe(overrides.operatorEnrolmentMail);
    expect(bound.auth.notice).toBe(overrides.secondFactorNotice);
    expect(bound.access.notice).toBe(overrides.secondFactorNotice);
    expect(bound.member.accountMail).toBe(overrides.memberAccountMail);
    expect(bound.invitations.mail).toBe(overrides.invitationMail);
    expect(bound.support.receiptMail).toBe(overrides.supportReceiptMail);
    expect(bound.givingWebhook.afterProcessed).toBeTypeOf("function");
    expect(bound.billing.port).toBe(overrides.stripeBilling);
    expect(bound.publicSubmit.verifyTurnstile).toBe(overrides.verifyTurnstile);
    expect(bound.givingCheckout.verifyTurnstile).toBe(overrides.verifyTurnstile);
    expect(bound.deferred).toBe(overrides.deferred);
    expect(bound.giving.ports(undefined as never).payments).toBe(overrides.givingProvider);

    bound.files.files?.({} as never);
    expect(spies.filesService).toHaveBeenCalledWith(
      expect.objectContaining({ store: overrides.objectStore, cdn: overrides.publicFileCdn }),
    );

    for (const spy of [
      spies.awsKms,
      spies.sesOtp,
      spies.sesNotice,
      spies.sesMemberAccount,
      spies.sesInvitation,
      spies.sesSupport,
      spies.sesBillingNotice,
      spies.sesGiving,
      spies.stripe,
      spies.s3Store,
      spies.cdn,
      spies.secretsClient,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("keeps the billing gate: an override does not enable billing without a secret ARN", () => {
    const env = { ...fullEnv() } as Partial<ServiceEnv> & ServiceEnv;
    delete env.BILLING_SECRET_ARN;
    const bound = bindServices(env, pem, undefined, {
      stripeBilling: sentinel("stripe-override") as StripeBilling,
    });
    expect(bound.billing.port).toBe(rejectingStripeBilling);
    expect(bound.billing.adminOrigin).toBeUndefined();
    expect(bound.invitations.adminOrigin).toBeUndefined();
  });

  it("hands the readSecret override to the billing secret", async () => {
    const readSecret = vi.fn(async () => "{}") as unknown as SecretReader;
    const bound = bindServices(fullEnv(), pem, undefined, { readSecret });
    expect(spies.secretsClient).not.toHaveBeenCalled();
    expect(bound.billing.adminOrigin).toBe("https://admin.example.test");
  });
});

describe("bindServices wires the RSVP route to the real verifier and the configured secrets", () => {
  const rsvpBody = {
    community: "11111111-1111-4111-8111-111111111111",
    event: "22222222-2222-4222-8222-222222222222",
    name: "Sentinel Alpha",
    email: "sentinel.alpha@example.org",
    status: "attending",
    under_18: false,
    turnstile_token: "synthetic-token",
  };

  async function send(env: ServiceEnv, verify: () => Promise<"passed" | "failed" | "unavailable">) {
    const bound = bindServices(env, pem, undefined, { verifyTurnstile: verify });
    const [route] = eventsPublicRoutes(bound.eventsPublic);
    const request = new Request("https://api.test/v1/public/events/rsvps", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
        "x-community-hub-client-ip": "203.0.113.77",
      },
      body: JSON.stringify(rsvpBody),
    });
    const handle = route?.handle;
    if (handle === undefined) {
      throw new Error("no route");
    }
    return withRequest({ requestId: "test-request" }, async () =>
      handle(request, { billing: "exempt", pattern: PUBLIC_EVENT_RSVP }),
    );
  }

  const configured = (): ServiceEnv => ({
    ...baseEnv(),
    TURNSTILE_SECRET: "synthetic-secret-value",
    PUBLIC_RATE_LIMIT_KEY: new Uint8Array(32).fill(9),
  });

  function without(key: "TURNSTILE_SECRET" | "PUBLIC_RATE_LIMIT_KEY"): ServiceEnv {
    const env = configured();
    delete env[key];
    return env;
  }

  it("pin 54: a refusing verifier gives 403 turnstile_failed, before any database step", async () => {
    const verify = vi.fn(() => Promise.resolve("failed" as const));
    const response = await send(configured(), verify);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "turnstile_failed" });
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("pin 54: unset secrets give 503 without calling the verifier", async () => {
    const verify = vi.fn(() => Promise.resolve("passed" as const));
    for (const env of [baseEnv(), without("TURNSTILE_SECRET"), without("PUBLIC_RATE_LIMIT_KEY")]) {
      const response = await send(env, verify);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "unavailable" });
    }
    expect(verify).not.toHaveBeenCalled();
  });
});

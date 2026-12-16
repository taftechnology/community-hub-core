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
import type { OperatorEnrolmentMail, OtpMail, SecondFactorNotice } from "@community-hub/identity";
import type { PaymentProvider } from "@community-hub/payments";
import type { ReceiptMail } from "@community-hub/giving";
import type { SupportReceiptMail } from "@community-hub/support";
import { rejectingOtpMail } from "@community-hub/identity";
import { rejectingStripeBilling } from "./billing/stripe-adapter.js";
import type { SecretReader } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { bindServices, type ServiceOverrides } from "./index.js";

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

  it("uses each override instead of constructing the AWS adapter", () => {
    const overrides = {
      kms: sentinel("kms-override") as KmsPort,
      otpMail: sentinel("otp-override") as OtpMail,
      operatorEnrolmentMail: sentinel("enrolment-link-override") as OperatorEnrolmentMail,
      secondFactorNotice: sentinel("notice-override") as SecondFactorNotice,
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

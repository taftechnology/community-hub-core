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
  sesMembership: vi.fn(),
  sesRecord: vi.fn(),
  sesVolunteer: vi.fn(),
  recordTimer: vi.fn<(options: unknown) => object>(),
  volunteerTimer: vi.fn<(options: unknown) => object>(),
  memberEmailTimer: vi.fn<(options: unknown) => object>(),
  paymentsTimer: vi.fn<(options: unknown) => object>(),
  shopTimer: vi.fn<(options: unknown) => object>(),
  statementTimer: vi.fn<(options: unknown) => object>(),
  stripe: vi.fn(),
  s3Store: vi.fn(),
  cdn: vi.fn(),
  filesService: vi.fn(),
  sesBulk: vi.fn(),
  sesNewsletter: vi.fn(),
  sesBrake: vi.fn(),
  sender: vi.fn<(options: unknown) => object>(),
  timer: vi.fn<(options: unknown) => object>(),
  ledger: vi.fn<(options: unknown) => object>(),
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
vi.mock("./mail/ses-membership.js", async () => ({
  ...(await vi.importActual<typeof import("./mail/ses-membership.js")>("./mail/ses-membership.js")),
  createSesMembershipMail: spies.sesMembership,
}));
vi.mock("./mail/ses-record-reminder.js", () => ({ createSesRecordReminder: spies.sesRecord }));
vi.mock("./mail/ses-volunteer-reminder.js", () => ({
  createSesVolunteerReminder: spies.sesVolunteer,
}));
vi.mock("./record-reminder-timer.js", () => ({ startRecordReminderTimer: spies.recordTimer }));
vi.mock("./volunteer-reminder-timer.js", () => ({
  startVolunteerReminderTimer: spies.volunteerTimer,
}));
vi.mock("./membership-email-timer.js", async () => ({
  ...(await vi.importActual<typeof import("./membership-email-timer.js")>(
    "./membership-email-timer.js",
  )),
  startMembershipEmailTimer: spies.memberEmailTimer,
}));
vi.mock("./statement-timer.js", () => ({ startStatementTimer: spies.statementTimer }));
vi.mock("./shop-timer.js", () => ({ startShopTimer: spies.shopTimer }));
vi.mock("./membership-payments-timer.js", () => ({
  startMembershipPaymentsTimer: spies.paymentsTimer,
}));
vi.mock("./mail/ses-bulk-mail.js", async () => ({
  ...(await vi.importActual<typeof import("./mail/ses-bulk-mail.js")>("./mail/ses-bulk-mail.js")),
  createSesBulkMail: spies.sesBulk,
}));
vi.mock("./mail/ses-newsletter-mail.js", () => ({
  createSesNewsletterMail: spies.sesNewsletter,
}));
vi.mock("./mail/ses-send-quota.js", () => ({ createSesSendBrake: spies.sesBrake }));
vi.mock("./broadcast-sender.js", async () => ({
  ...(await vi.importActual<typeof import("./broadcast-sender.js")>("./broadcast-sender.js")),
  createApiBroadcastSender: spies.sender,
  startBroadcastTimer: spies.timer,
}));
vi.mock("@community-hub/giving", async () => ({
  ...(await vi.importActual<typeof import("@community-hub/giving")>("@community-hub/giving")),
  createLedgerRepository: spies.ledger,
}));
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
import type { BulkMail, NewsletterMail, SendBrake } from "@community-hub/communications";
import type { KmsPort } from "@community-hub/crypto";
import type { ObjectStore, PublicFileCdn } from "@community-hub/files";
import type {
  MemberAccountMail,
  OperatorEnrolmentMail,
  OtpMail,
  SecondFactorNotice,
} from "@community-hub/identity";
import type { PaymentProvider } from "@community-hub/payments";
import type { ReceiptMail, StatementMail } from "@community-hub/giving";
import type { SupportReceiptMail } from "@community-hub/support";
import { rejectingOtpMail } from "@community-hub/identity";
import { rejectingStripeBilling } from "./billing/stripe-adapter.js";
import type { SecretReader } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { eventsPublicRoutes } from "./events-public-routes.js";
import { PUBLIC_EVENT_RSVP } from "./gate.js";
import { bindServices, productionRoutes, type ServiceOverrides } from "./index.js";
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

  it("the production entry builds its AWS adapters itself", () => {
    productionRoutes(fullEnv(), pem);
    // KMS and Stripe are built on first use, so the source pin below is what covers them.
    const adapters = {
      sesOtp: spies.sesOtp,
      sesNotice: spies.sesNotice,
      sesMemberAccount: spies.sesMemberAccount,
      sesInvitation: spies.sesInvitation,
      sesSupport: spies.sesSupport,
      sesBillingNotice: spies.sesBillingNotice,
      sesGiving: spies.sesGiving,
      secretsClient: spies.secretsClient,
    };
    const notBuilt = Object.entries(adapters)
      .filter(([, spy]) => spy.mock.calls.length === 0)
      .map(([name]) => name);
    expect(notBuilt).toEqual([]);
  });

  it("the production entry passes no override but the deferred tracker", () => {
    const source = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "index.ts"),
      "utf8",
    );
    const entry = /\nfunction productionService\([\s\S]*?\n}\n/.exec(source)?.[0] ?? "";
    expect(entry.replace(/\s+/g, " ")).toContain(
      "bindServices( env, pem, undefined, deferred === undefined ? undefined : { deferred }, );",
    );
    expect(entry.match(/bindServices\(/g)).toHaveLength(1);
  });

  it("keeps the rejecting ports when mail and billing are not configured", () => {
    const bound = bindServices(baseEnv(), pem);
    expect(bound.auth.mail).toBe(rejectingOtpMail);
    expect(bound.billing.port).toBe(rejectingStripeBilling);
    expect(bound.billing.adminOrigin).toBeUndefined();
    expect(bound.files.files).toBeUndefined();
    expect(spies.sesOtp).not.toHaveBeenCalled();
  });

  it("FU-72 the retention pass is bound to the files service and the forms release, and the forms binds the files service", () => {
    const bound = bindServices(fullEnv(), pem);
    expect(bound.retention.files).toBeTypeOf("function");
    expect(bound.forms.files).toBeTypeOf("function");
    const release = bound.retention.releaseFiles?.({} as never);
    expect(release).toEqual(expect.objectContaining({ releaseFiles: expect.any(Function) }));
  });

  it("FU-72 without a bucket the retention pass gets neither, and the forms binds no files service", () => {
    const bound = bindServices(baseEnv(), pem);
    expect(bound.retention.files).toBeUndefined();
    expect(bound.retention.releaseFiles).toBeUndefined();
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
      givingStatementMail: sentinel("giving-statement-override") as StatementMail,
      // Each has its own test below, with its switch on.
      recordReminderMail: sentinel("record-reminder-override"),
      volunteerReminderMail: sentinel("volunteer-reminder-override"),
      membershipMail: sentinel("membership-override"),
      bulkMail: sentinel("bulk-override") as BulkMail,
      newsletterMail: sentinel("newsletter-override") as NewsletterMail,
      sendBrake: sentinel("brake-override") as SendBrake,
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

describe("bindServices record reminders", () => {
  it("has a timer only with the switch on and mail configured", () => {
    const on = (env: ServiceEnv): ServiceEnv => ({ ...env, RECORD_REMINDERS_ENABLED: true });
    expect(bindServices(on(fullEnv()), pem).recordReminderTimer).toBeTypeOf("function");
    expect(bindServices(fullEnv(), pem).recordReminderTimer).toBeUndefined();
    expect(bindServices(on(baseEnv()), pem).recordReminderTimer).toBeUndefined();
  });

  it("with no override gives the timer the SES adapter", () => {
    vi.clearAllMocks();
    const ses = { send: vi.fn() };
    spies.sesRecord.mockReturnValue(ses);
    bindServices({ ...fullEnv(), RECORD_REMINDERS_ENABLED: true }, pem).recordReminderTimer?.();
    expect(spies.sesRecord).toHaveBeenCalledWith(
      expect.objectContaining({ from: "noreply@example.test", configurationSet: "config-set" }),
    );
    expect(spies.recordTimer).toHaveBeenCalledWith(expect.objectContaining({ mail: ses }));
  });

  it("sends through the override and not SES, with no SES settings, and keeps the switch", () => {
    vi.clearAllMocks();
    const recordReminderMail = { send: vi.fn() };
    const on = { ...baseEnv(), RECORD_REMINDERS_ENABLED: true };
    bindServices(on, pem, undefined, { recordReminderMail }).recordReminderTimer?.();
    expect(spies.recordTimer).toHaveBeenCalledWith(
      expect.objectContaining({ mail: recordReminderMail }),
    );
    expect(spies.sesRecord).not.toHaveBeenCalled();
    expect(
      bindServices(baseEnv(), pem, undefined, { recordReminderMail }).recordReminderTimer,
    ).toBeUndefined();
  });
});

describe("bindServices automatic deletion", () => {
  it("has a timer only with the switch on, with or without mail and files", () => {
    const on = (env: ServiceEnv): ServiceEnv => ({ ...env, RETENTION_JOB_ENABLED: true });
    expect(bindServices(on(fullEnv()), pem).retentionTimer).toBeTypeOf("function");
    expect(bindServices(on(baseEnv()), pem).retentionTimer).toBeTypeOf("function");
    // Off, there is nothing to start, so nothing is ever read.
    expect(bindServices(fullEnv(), pem).retentionTimer).toBeUndefined();
    expect(bindServices(baseEnv(), pem).retentionTimer).toBeUndefined();
  });
});

describe("bindServices volunteer reminders", () => {
  it("has a timer only with the switch on and mail configured", () => {
    const on = (env: ServiceEnv): ServiceEnv => ({ ...env, VOLUNTEER_REMINDERS_ENABLED: true });
    expect(bindServices(on(fullEnv()), pem).volunteerReminderTimer).toBeTypeOf("function");
    expect(bindServices(fullEnv(), pem).volunteerReminderTimer).toBeUndefined();
    expect(bindServices(on(baseEnv()), pem).volunteerReminderTimer).toBeUndefined();
  });

  it("with no override gives the timer the SES adapter", () => {
    vi.clearAllMocks();
    const ses = { send: vi.fn() };
    spies.sesVolunteer.mockReturnValue(ses);
    bindServices(
      { ...fullEnv(), VOLUNTEER_REMINDERS_ENABLED: true },
      pem,
    ).volunteerReminderTimer?.();
    expect(spies.sesVolunteer).toHaveBeenCalledWith(
      expect.objectContaining({ from: "noreply@example.test", configurationSet: "config-set" }),
    );
    expect(spies.volunteerTimer).toHaveBeenCalledWith(expect.objectContaining({ mail: ses }));
  });

  it("sends through the override and not SES, with no SES settings, and keeps the switch", () => {
    vi.clearAllMocks();
    const volunteerReminderMail = { send: vi.fn() };
    const on = { ...baseEnv(), VOLUNTEER_REMINDERS_ENABLED: true };
    bindServices(on, pem, undefined, { volunteerReminderMail }).volunteerReminderTimer?.();
    expect(spies.volunteerTimer).toHaveBeenCalledWith(
      expect.objectContaining({ mail: volunteerReminderMail }),
    );
    expect(spies.sesVolunteer).not.toHaveBeenCalled();
    expect(
      bindServices(baseEnv(), pem, undefined, { volunteerReminderMail }).volunteerReminderTimer,
    ).toBeUndefined();
  });
});

describe("bindServices membership emails", () => {
  const on = (env: ServiceEnv): ServiceEnv => ({ ...env, MEMBERSHIP_EMAILS_ENABLED: true });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const listEmail = () => ({ ...fullEnv(), BROADCAST_MAIL_ENABLED: true });

  /** The mail each of the three was given. */
  function mailsOf(env: ServiceEnv, overrides?: ServiceOverrides) {
    vi.clearAllMocks();
    const bound = bindServices(env, pem, undefined, overrides);
    bound.membershipEmailTimer?.();
    bound.membershipPaymentsTimer();
    const given = (spy: typeof spies.paymentsTimer) =>
      (spy.mock.calls[0]?.[0] as { mail?: { send(message: object): Promise<void> } } | undefined)
        ?.mail;
    return {
      timer: given(spies.memberEmailTimer),
      test: bound.memberships.testEmail.mail,
      receipt: given(spies.paymentsTimer),
    };
  }

  it("gives the member emails their mail only with the switch on, and receipts theirs without", () => {
    const mail = { send: vi.fn() };
    spies.sesMembership.mockReturnValue(mail);
    expect(mailsOf(listEmail())).toEqual({ timer: undefined, test: undefined, receipt: mail });
    expect(spies.memberEmailTimer).toHaveBeenCalledTimes(1);
    expect(mailsOf(on(listEmail()))).toEqual({ timer: mail, test: mail, receipt: mail });
    // Nothing to send through: nobody gets one, and the payments timer is built all the same.
    expect(mailsOf(on(baseEnv()))).toEqual({
      timer: undefined,
      test: undefined,
      receipt: undefined,
    });
    expect(spies.paymentsTimer).toHaveBeenCalledTimes(1);
  });

  it("sends receipts to a stand-in for gift receipts, and leaves the member emails off", async () => {
    const send = vi.fn(async () => undefined);
    const mails = mailsOf(listEmail(), { givingReceiptMail: { send } });
    expect([mails.timer, mails.test]).toEqual([undefined, undefined]);
    await mails.receipt!.send({
      to: "payer.synth@example.org",
      fromName: "Synthetic",
      replyTo: null,
      subject: "Receipt",
      text: "Text",
    });
    expect(send).toHaveBeenCalledWith({
      to: "payer.synth@example.org",
      subject: "Receipt",
      text: "Text",
    });
  });

  it("gives the member emails the override, not SES, and leaves receipts as they were", () => {
    const ses = { send: vi.fn() };
    spies.sesMembership.mockReturnValue(ses);
    const membershipMail = { send: vi.fn() };
    expect(mailsOf(listEmail(), { membershipMail })).toEqual({
      timer: undefined,
      test: undefined,
      receipt: ses,
    });
    const mails = mailsOf(on(listEmail()), { membershipMail });
    expect(mails.timer).toBe(membershipMail);
    expect(mails.test).toBe(membershipMail);
    expect(mails.receipt).toBe(ses);
    // With no SES settings the override still sends.
    expect(mailsOf(on(baseEnv()), { membershipMail }).test).toBe(membershipMail);
  });

  it("has a timer with the switch off only where another timer runs, to note expiries", () => {
    expect(bindServices(baseEnv(), pem).membershipEmailTimer).toBeUndefined();
    expect(bindServices(on(baseEnv()), pem).membershipEmailTimer).toBeUndefined();
    const listEmail = { ...fullEnv(), BROADCAST_MAIL_ENABLED: true };
    expect(bindServices(listEmail, pem).membershipEmailTimer).toBeTypeOf("function");
  });
});

describe("bindServices yearly statements", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("has a timer only where statement mail is configured", () => {
    expect(bindServices(baseEnv(), pem).statementTimer).toBeUndefined();
    bindServices(fullEnv(), pem).statementTimer?.();
    expect(spies.statementTimer).toHaveBeenCalledTimes(1);
    const override = { send: vi.fn() };
    const bound = bindServices(baseEnv(), pem, undefined, { givingStatementMail: override });
    expect(bound.statementTimer).toBeTypeOf("function");
  });
});

describe("bindServices joining online", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spies.ledger.mockReturnValue({});
  });

  it("offers payment only with the switch on", () => {
    expect(bindServices(fullEnv(), pem).membershipsPublic.paymentsEnabled).toBe(false);
    const on = { ...fullEnv(), MEMBERSHIP_PAYMENTS_ENABLED: true };
    expect(bindServices(on, pem).membershipsPublic.paymentsEnabled).toBe(true);
  });

  it("gives the webhook's ledger the membership module with the switch off too", () => {
    bindServices(fullEnv(), pem).givingWebhook.ledger({} as never);
    expect(spies.ledger).toHaveBeenCalledWith(
      expect.objectContaining({
        membership: expect.objectContaining({ findRepeat: expect.any(Function) }),
      }),
    );
  });
});

describe("bindServices buying from the parish shop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spies.ledger.mockReturnValue({});
  });

  it("takes orders only with the switch on", () => {
    expect(bindServices(fullEnv(), pem).shopPublic.paymentsEnabled).toBe(false);
    const on = { ...fullEnv(), SHOP_PAYMENTS_ENABLED: true };
    expect(bindServices(on, pem).shopPublic.paymentsEnabled).toBe(true);
  });

  it("gives the webhook's ledger the commerce module with the switch off too", () => {
    bindServices(fullEnv(), pem).givingWebhook.ledger({} as never);
    expect(spies.ledger).toHaveBeenCalledWith(
      expect.objectContaining({
        order: expect.objectContaining({ paid: expect.any(Function) }),
      }),
    );
  });
});

describe("bindServices the shop's emails", () => {
  const on = (env: ServiceEnv): ServiceEnv => ({ ...env, SHOP_EMAILS_ENABLED: true });

  /** The mail the shop's timer was built with. */
  function mailOf(env: ServiceEnv, overrides?: ServiceOverrides) {
    vi.clearAllMocks();
    bindServices(env, pem, undefined, overrides).shopTimer();
    expect(spies.shopTimer).toHaveBeenCalledTimes(1);
    return (
      spies.shopTimer.mock.calls[0]?.[0] as {
        mail?: {
          buyer: { send(message: object): Promise<void> };
          staff: { send(message: object): Promise<void> };
        };
      }
    ).mail;
  }

  it("has its mail only with the switch on, and cleans up either way", () => {
    expect(mailOf(fullEnv())).toBeUndefined();
    expect(mailOf(on(fullEnv()))).toBeDefined();
    expect(mailOf(on(baseEnv()))).toBeUndefined();
  });

  it("sends to a stand-in for gift receipts, with the switch on only", async () => {
    const send = vi.fn(async () => undefined);
    expect(mailOf(baseEnv(), { givingReceiptMail: { send } })).toBeUndefined();
    const mail = mailOf(on(baseEnv()), { givingReceiptMail: { send } })!;
    const message = { to: "buyer.synth@example.org", subject: "Order 1", text: "Text" };
    await mail.buyer.send({ ...message, fromName: "Synthetic", replyTo: null });
    await mail.staff.send(message);
    expect(send.mock.calls).toEqual([[message], [message]]);
  });
});

// The three list email ports. With none given, the service is built exactly as production builds it.
describe("bindServices list email", () => {
  const listEnv = (env: ServiceEnv): ServiceEnv => ({ ...env, BROADCAST_MAIL_ENABLED: true });
  const without = (key: "MAIL_FROM_ADDRESS" | "SES_CONFIGURATION_SET"): ServiceEnv => {
    const env = listEnv(fullEnv());
    delete env[key];
    return env;
  };
  const bulkMail = sentinel("bulk-override") as BulkMail;
  const newsletterMail = sentinel("newsletter-override") as NewsletterMail;
  const sendBrake = sentinel("brake-override") as SendBrake;

  // What the sender would be built with once the server listens.
  function started(bound: ReturnType<typeof bindServices>) {
    bound.broadcasts.startTimer?.();
    return spies.sender.mock.calls[0]?.[0] as { mail: unknown; brake: unknown } | undefined;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    spies.sesBulk.mockReturnValue(sentinel("ses-bulk"));
    spies.sesNewsletter.mockReturnValue(sentinel("ses-newsletter"));
    spies.sesBrake.mockReturnValue(sentinel("ses-brake"));
    spies.sender.mockReturnValue(sentinel("sender"));
    spies.timer.mockReturnValue(sentinel("timer"));
  });

  it("with no override builds the same SES adapters as before", () => {
    const bound = bindServices(listEnv(fullEnv()), pem);
    const configured = expect.objectContaining({
      from: "noreply@example.test",
      configurationSet: "config-set",
    });
    expect(spies.sesBrake).toHaveBeenCalledTimes(1);
    expect(bound.newsletter.enabled()).toBe(true);
    expect(spies.sesNewsletter).toHaveBeenCalledWith(configured);
    expect(bound.newsletter.mail).toBe(spies.sesNewsletter.mock.results[0]?.value);
    expect(bound.newsletter.brake).toBe(spies.sesBrake.mock.results[0]?.value);
    // Nothing is built for the sender until its timer starts.
    expect(spies.sesBulk).not.toHaveBeenCalled();
    const sender = started(bound);
    expect(spies.sesBulk).toHaveBeenCalledWith(configured);
    expect(sender?.mail).toBe(spies.sesBulk.mock.results[0]?.value);
    expect(sender?.brake).toBe(spies.sesBrake.mock.results[0]?.value);
  });

  it.each(["MAIL_FROM_ADDRESS", "SES_CONFIGURATION_SET"] as const)(
    "with no override and no %s leaves the sender off and newsletter sign-ups refused",
    (key) => {
      const bound = bindServices(without(key), pem);
      expect(bound.broadcasts.startTimer).toBeUndefined();
      expect(bound.newsletter.enabled()).toBe(false);
      expect(spies.sesBulk).not.toHaveBeenCalled();
      expect(spies.sesNewsletter).not.toHaveBeenCalled();
    },
  );

  it("sends a broadcast and a confirmation through the overrides, not SES, with no SES settings", () => {
    const bound = bindServices(listEnv(baseEnv()), pem, undefined, {
      bulkMail,
      newsletterMail,
      sendBrake,
    });
    const sender = started(bound);
    expect(sender?.mail).toBe(bulkMail);
    expect(sender?.brake).toBe(sendBrake);
    expect(bound.newsletter.enabled()).toBe(true);
    expect(bound.newsletter.mail).toBe(newsletterMail);
    expect(bound.newsletter.brake).toBe(sendBrake);
    expect(spies.sesBulk).not.toHaveBeenCalled();
    expect(spies.sesNewsletter).not.toHaveBeenCalled();
    expect(spies.sesBrake).not.toHaveBeenCalled();
  });

  it("lets each override replace only its own adapter", () => {
    const sender = bindServices(listEnv(baseEnv()), pem, undefined, { bulkMail });
    expect(sender.broadcasts.startTimer).toBeDefined();
    expect(sender.newsletter.enabled()).toBe(false);

    const newsletter = bindServices(listEnv(baseEnv()), pem, undefined, { newsletterMail });
    expect(newsletter.broadcasts.startTimer).toBeUndefined();
    expect(newsletter.newsletter.enabled()).toBe(true);

    const brake = bindServices(listEnv(baseEnv()), pem, undefined, { sendBrake });
    expect(brake.broadcasts.startTimer).toBeUndefined();
    expect(brake.newsletter.enabled()).toBe(false);
  });

  it("keeps the switch: overrides start nothing with BROADCAST_MAIL_ENABLED off", () => {
    const bound = bindServices(fullEnv(), pem, undefined, { bulkMail, newsletterMail, sendBrake });
    expect(bound.broadcasts.startTimer).toBeUndefined();
    expect(bound.newsletter.enabled()).toBe(false);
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

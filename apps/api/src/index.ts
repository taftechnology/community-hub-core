import { supportSessionPorts } from "./support-session-ports.js";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { KMSClient } from "@aws-sdk/client-kms";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import type { KmsPort } from "@community-hub/crypto";
import {
  createAppSql,
  createIdentitySql,
  createPlatformSql,
  type SqlTarget,
} from "@community-hub/db";
import {
  readUserEmails,
  rejectingOperatorEnrolmentMail,
  rejectingOtpMail,
  rejectingSecondFactorNotice,
  type OperatorEnrolmentMail,
  type OtpMail,
  type MemberAccountMail,
  rejectingMemberAccountMail,
  type SecondFactorNotice,
} from "@community-hub/identity";
import { healthRequest } from "@community-hub/kernel";
import {
  createBillingNotices,
  rejectingBillingNoticeMail,
  type BillingNoticeMail,
  type BillingNotices,
  type StripeBilling,
} from "@community-hub/billing";
import { billingContactsFromCheckout } from "./billing-contacts.js";
import { createSesBillingNoticeMail } from "./mail/ses-billing-notice-mail.js";
import { createLogger, type LogFields, type Logger } from "@community-hub/observability";

import { authRoutes, type AuthDeps } from "./auth-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { accessRoutes, type AccessDeps } from "./access-routes.js";
import { accountRoutes, type AccountDeps } from "./account-routes.js";
import { peopleRoutes, type PeopleDeps } from "./people-routes.js";
import { groupsRoutes, type GroupsDeps } from "./groups-routes.js";
import { householdRoutes, type HouseholdDeps } from "./household-routes.js";
import { lifeEventRoutes, type LifeEventDeps } from "./life-event-routes.js";
import { minorViewRoutes, type MinorViewDeps } from "./minor-view-routes.js";
import { engagementRoutes, type EngagementDeps } from "./engagement-routes.js";
import { bulletinRoutes, type BulletinRouteDeps } from "./bulletin-routes.js";
import { communityInfoRoutes, type CommunityInfoRouteDeps } from "./community-info-routes.js";
import { mobileHomeRoutes, type MobileHomeRouteDeps } from "./mobile-home-routes.js";
import { compatAuthRoutes } from "./compat/auth-routes.js";
import { compatFormRoutes } from "./compat/form-routes.js";
import {
  compatGivingHistoryRoutes,
  compatGivingRoutes,
  type AppGivingDeps,
} from "./compat/giving-routes.js";
import { compatGuestRsvpRoutes, type GuestRsvpDeps } from "./compat/guest-rsvp-routes.js";
import { compatContentRoutes } from "./compat/content-routes.js";
import { compatHomeRoutes } from "./compat/home-routes.js";
import { compatCertificateRoutes } from "./compat/certificate-routes.js";
import { compatFamilyRoutes } from "./compat/family-routes.js";
import { compatMyChildrenRoutes } from "./compat/my-children-routes.js";
import { compatNotificationRoutes } from "./compat/notification-routes.js";
import { compatSecondStepRoutes } from "./compat/second-step-routes.js";
import { compatRsvpRoutes } from "./compat/rsvp-routes.js";
import type { CompatDeps } from "./compat/router.js";
import {
  memberHandlers,
  memberPasskeyConfig,
  memberRoutes,
  type MemberRouteDeps,
} from "./member-routes.js";
import { mobileHomePublicRoutes, type MobileHomePublicDeps } from "./mobile-home-public-routes.js";
import { noticeRoutes, type NoticeRouteDeps } from "./notice-routes.js";
import { broadcastRoutes, type BroadcastRouteDeps } from "./broadcast-routes.js";
import { announcementRoutes, type AnnouncementRouteDeps } from "./announcement-routes.js";
import { unsubscribeRoutes, type UnsubscribeRouteDeps } from "./unsubscribe-routes.js";
import { newsletterRoutes, type NewsletterRouteDeps } from "./newsletter-routes.js";
import { createSesNewsletterMail } from "./mail/ses-newsletter-mail.js";
import { eventRoutes, type EventRouteDeps } from "./event-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { startBulletinTimer, type BulletinTimer } from "./bulletin-timer.js";
import { startRecordReminderTimer, type RecordReminderTimer } from "./record-reminder-timer.js";
import { createSesRecordReminder, type RecordReminderMail } from "./mail/ses-record-reminder.js";
import {
  startVolunteerReminderTimer,
  type VolunteerReminderTimer,
} from "./volunteer-reminder-timer.js";
import {
  createSesVolunteerReminder,
  type VolunteerReminderMail,
} from "./mail/ses-volunteer-reminder.js";
import { createAnnouncementItems, createItemAnnouncer, savedZoneIn } from "./item-announcer.js";
import { givingCampaignRoutes } from "./giving-campaign-routes.js";
import { givingDonationRoutes, type GivingDonationPorts } from "./giving-donation-routes.js";
import {
  createCampaignRepository,
  createDonationsRepository,
  createFinanceRepository,
  createGiftLinksRepository,
  createManualGiftsRepository,
  createStatementsRepository,
  type StatementMail,
  createLedgerRepository,
  createPaymentsRepository,
  createRateLimiter,
  createReceiptsRepository,
  createSettingsRepository,
  writeReceipt,
  type ReceiptMail,
  ReceiptMailUnavailable,
} from "@community-hub/giving";
import { getGivingReceiptDefault, readCommunityName } from "@community-hub/tenancy";
import type { PaymentProvider } from "@community-hub/payments";
import { readMailableAddress } from "@community-hub/people";
import type { BulkMail, NewsletterMail, SendBrake } from "@community-hub/communications";
import { givingSettingsRoutes, type GivingSettingsPorts } from "./giving-settings-routes.js";
import type { GivingRouteDeps } from "./giving-route-kit.js";
import { lazyGivingProvider, lazyGivingSecret } from "./giving-provider.js";
import { givingCheckoutRoutes, type GivingCheckoutDeps } from "./giving-checkout-routes.js";
import { givingReturnRoutes } from "./giving-return-routes.js";
import { createTurnstileVerifier, type TurnstileVerifier } from "./turnstile.js";
import { createDeferredTracker, type DeferredTracker } from "./deferred.js";
import type { PublicConfig } from "./public-submit-kit.js";
import { givingWebhookRoutes, type GivingWebhookDeps } from "./giving-webhook.js";
import { createDonorSealer } from "./giving-donor-sealer.js";
import { createGiftContacts } from "./giving-gift-contacts.js";
import { givingGiftRoutes, type GivingGiftPorts } from "./giving-gift-routes.js";
import {
  givingStatementRoutes,
  type GivingStatementPorts,
  type GivingStatementRouteDeps,
} from "./giving-statement-routes.js";
import { createFormSealer } from "./forms-sealer.js";
import { createRecordsSealer } from "./records-sealer.js";
import { createVolunteersSealer } from "./volunteers-sealer.js";
import {
  createPublicRsvpWriter,
  eventsPublicRoutes,
  type EventsPublicDeps,
} from "./events-public-routes.js";
import { createDirectoryReader } from "./app-directory.js";
import { appLinkRoutes, type AppLinkRouteDeps } from "./app-link-routes.js";
import { appDirectoryRoutes, type AppDirectoryRouteDeps } from "./app-directory-routes.js";
import { formsPublicRoutes, type FormsPublicDeps } from "./forms-public-routes.js";
import { formsUploadRoutes, type FormsUploadDeps } from "./forms-upload-routes.js";
import { formsRoutes, type FormsRouteDeps } from "./forms-routes.js";
import { createFormFilesFor } from "./forms-files-port.js";
import { enquiriesRoutes, type EnquiriesRouteDeps } from "./enquiries-routes.js";
import { certificationsRoutes, type CertificationsRouteDeps } from "./certifications-routes.js";
import { recordsRoutes, type RecordsRouteDeps } from "./records-routes.js";
import { pastoralNotesRoutes, type PastoralNotesRouteDeps } from "./pastoral-notes-routes.js";
import { volunteersRoutes, type VolunteersRouteDeps } from "./volunteers-routes.js";
import { storedZoneIn } from "./community-zone.js";
import { createMembershipPayments } from "@community-hub/membership";
import {
  startMembershipPaymentsTimer,
  type MembershipPaymentsTimer,
} from "./membership-payments-timer.js";
import { createSesShopAlert } from "./mail/ses-shop-alert.js";
import { startShopTimer, type ShopMail, type ShopTimer } from "./shop-timer.js";
import { membershipsRoutes, type MembershipsRouteDeps } from "./memberships-routes.js";
import { createMemberContactResolver } from "./membership-join.js";
import {
  membershipsPublicRoutes,
  type MembershipsPublicDeps,
} from "./memberships-public-routes.js";
import { createMembershipsSealer } from "./memberships-sealer.js";
import { shopRoutes, type ShopRouteDeps } from "./shop-routes.js";
import { createOrderPayments } from "@community-hub/commerce";
import { createBuyerContactResolver } from "./shop-checkout.js";
import { shopPublicRoutes, type ShopPublicDeps } from "./shop-public-routes.js";
import { startMembershipEmailTimer, type MembershipEmailTimer } from "./membership-email-timer.js";
import { startStatementTimer, type StatementTimer } from "./statement-timer.js";
import { createSesMembershipMail, type MembershipMail } from "./mail/ses-membership.js";
import {
  certificationsChildViewRoutes,
  type CertificationsChildViewRouteDeps,
} from "./certifications-child-view-routes.js";
import {
  enquiriesChildViewRoutes,
  type ChildViewRouteDeps,
} from "./enquiries-child-view-routes.js";
import {
  createEnquiriesRepository,
  createFormsRepository,
  createOriginsRepository,
  createRecipientsRepository,
  createFormsRateLimiter,
  createSubmissionsRepository,
  FORMS_LIMITS,
  readRecipientIdsIn,
  type FormMailPort,
} from "@community-hub/forms";
import { withAppTransaction } from "@community-hub/db";
import { createFormContactPort } from "./forms-contact-port.js";
import { createFormsMail } from "./forms-mail.js";
import {
  createApiBroadcastSender,
  startBroadcastTimer,
  type BroadcastTimer,
} from "./broadcast-sender.js";
import { createApiPushSender, startPushTimer } from "./push-sender.js";
import { createPushSettings, readPushKeys, type PushSettings } from "./push/push-settings.js";
import {
  runRetention,
  startRetentionTimer,
  type RetentionDeps,
  type RetentionTimer,
} from "./retention-timer.js";
import type { SenderTimer } from "./sender-timer.js";
import { createSesBulkMail, createSesStatementMail } from "./mail/ses-bulk-mail.js";
import { createSesSendBrake } from "./mail/ses-send-quota.js";
import { createFormRecipients } from "./forms-recipients.js";
import { createSesFormConfirmation } from "./mail/ses-form-confirmation.js";
import { createSesFormNotice, FormMailUnavailable } from "./mail/ses-form-notice.js";
import type { GivingCampaignPorts } from "./giving-campaign-routes.js";
import { supportRoutes, type SupportDeps } from "./support-routes.js";
import { filesRoutes, type FilesRouteDeps } from "./files-routes.js";
import { createCloudFrontCdn, createCloudFrontClient } from "./files/cloudfront-cdn.js";
import { createS3Client, createS3ObjectStore } from "./files/s3-object-store.js";
import {
  createBulletinsRepository,
  createEventsRepository,
  createNoticesRepository,
  eventExists,
  eventRsvpPersonIds,
} from "@community-hub/engagement";
import {
  createFilesService,
  type FilesLogEvent,
  type FilesService,
  type ObjectStore,
} from "@community-hub/files";
import type { PublicFileCdn } from "@community-hub/files";
import { entitlementRoutes, type EntitlementDeps } from "./entitlement-routes.js";
import { billingWebhookRoutes } from "./billing-webhook.js";
import { billingRoutes } from "./billing-routes.js";
import { billingSecret, type BillingSecret } from "./billing/secret.js";
import { createStripeBilling, rejectingStripeBilling } from "./billing/stripe-adapter.js";
import { createCheckout } from "./checkout.js";
import { readServiceEnv, IMAGE_CERT_PATH, type ServiceEnv } from "./env.js";
import { RoutesRejected, type GateRoute } from "./gate.js";
import { createAwsKmsPort } from "./kms/aws-kms-adapter.js";
import { createSesOperatorEnrolmentLink } from "./mail/ses-operator-enrolment-link.js";
import { createSesOtpMail } from "./mail/ses-otp-mail.js";
import { createSesMemberAccountMail } from "./mail/ses-member-account-mail.js";
import { createSesSecondFactorNotice } from "./mail/ses-second-factor-notice.js";
import { createSesInvitationMail } from "./mail/ses-invitation-mail.js";
import { createSesSupportReceipt } from "./mail/ses-support-receipt.js";
import { createSesGivingReceipt } from "./mail/ses-giving-receipt.js";
import { rejectingSupportReceiptMail, type SupportReceiptMail } from "@community-hub/support";
import { rejectingInvitationMail, type InvitationMail } from "@community-hub/access";
import { invitationRoutes, type InvitationRouteDeps } from "./invitation-routes.js";
import { loadOpsStatic, StaticRejected } from "./ops-static.js";
import { DEFAULT_OPS_PERMISSIONS, opsRoutes, type OpsDeps } from "./ops-routes.js";
import { secretsManagerReader } from "./secrets.js";
import type { SecretReader } from "./checkout.js";
import { startServer } from "./server.js";

let current: Server | undefined;

const bootLogger = createLogger();

export function listeningServer(): Server | undefined {
  return current;
}

export function boot(options: {
  readPem: () => string;
  source: NodeJS.ProcessEnv;
  routes: readonly GateRoute[];
  exit: (code: number) => void;
}): void {
  let pem: string;
  try {
    pem = options.readPem();
  } catch {
    process.stderr.write("env\n");
    options.exit(1);
    return;
  }
  const code = run(options.source, pem, options.routes);
  if (code !== 0) {
    options.exit(code);
  }
}

export function run(source: NodeJS.ProcessEnv, pem: string, routes: readonly GateRoute[]): number {
  const read = readServiceEnv(source, pem);
  if (!read.ok) {
    process.stderr.write("env\n");
    return 1;
  }
  try {
    // One tracker: the routes start work on it and the server waits for it at SIGTERM.
    const deferred = createDeferredTracker({
      log: (message, fields) => {
        bootLogger.info(message, fields);
      },
    });
    const service = productionService(read.env, pem, deferred);
    // Only here, in the web service: the one-off commands never start the sender.
    const background = backgroundOf(service.bound);
    current = startServer({
      env: read.env,
      routes: [...routes, ...service.routes],
      deferred,
      ...(background === undefined ? {} : { background }),
    });
  } catch (error) {
    if (error instanceof RoutesRejected) {
      process.stderr.write("routes\n");
      return 1;
    }
    if (error instanceof StaticRejected) {
      process.stderr.write("static\n");
      return 1;
    }
    throw error;
  }
  return 0;
}

/** The timers the server starts once it listens, and stops together. */
function backgroundOf(bound: BoundServices): (() => { stop(): Promise<void> }) | undefined {
  const starts = [
    bound.broadcasts.startTimer,
    bound.bulletinTimer,
    bound.pushTimer,
    bound.recordReminderTimer,
    bound.volunteerReminderTimer,
    bound.membershipEmailTimer,
    bound.membershipPaymentsTimer,
    bound.statementTimer,
    bound.shopTimer,
    bound.retentionTimer,
  ].filter((start): start is () => BroadcastTimer => start !== undefined);
  if (starts.length === 0) {
    return undefined;
  }
  return () => {
    const timers = starts.map((start) => start());
    return {
      stop: async () => {
        await Promise.all(timers.map((timer) => timer.stop()));
      },
    };
  };
}

const healthRoute: GateRoute = {
  method: "GET",
  pattern: "/health",
  surface: "all",
  billing: "exempt",
  handle: healthRequest,
};

function target(env: ServiceEnv, pem: string, user: string, password: string): SqlTarget {
  return {
    host: env.PGHOST,
    port: env.PGPORT,
    database: env.PGDATABASE,
    user,
    password,
    ca: pem,
  };
}

export type BillingLogFields = Pick<
  LogFields,
  | "operation"
  | "outcome"
  | "organisationId"
  | "stripeEventId"
  | "stripeEventType"
  | "errorCode"
  | "errorClass"
  | "status"
  | "duration"
  | "requestId"
  | "gatewayRequestId"
  | "hostname"
  | "reason"
  | "path"
>;

export type BillingDeps = {
  readonly checkout: ReturnType<typeof createCheckout>;
  readonly kms: KmsPort;
  readonly keyArn: string;
  readonly port: StripeBilling;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly webhooksHostname: string;
  readonly adminOrigin?: string | undefined;
  readonly log: (message: string, fields?: BillingLogFields) => void;
  readonly guardLog: (message: string, fields: BillingLogFields) => void;
};

/**
 * Ports a different composition root may supply instead of the AWS adapters. A port that is not
 * given is built exactly as it is in production. The production entry point passes none.
 */
export type ServiceOverrides = {
  readonly kms?: KmsPort;
  readonly otpMail?: OtpMail;
  readonly operatorEnrolmentMail?: OperatorEnrolmentMail;
  readonly secondFactorNotice?: SecondFactorNotice;
  readonly memberAccountMail?: MemberAccountMail;
  readonly invitationMail?: InvitationMail;
  readonly supportReceiptMail?: SupportReceiptMail;
  readonly billingNoticeMail?: BillingNoticeMail;
  readonly givingReceiptMail?: ReceiptMail;
  readonly givingStatementMail?: StatementMail;
  /** The staff emails about records and volunteer checks. Their switches still apply. */
  readonly recordReminderMail?: RecordReminderMail;
  readonly volunteerReminderMail?: VolunteerReminderMail;
  /** The welcome, renewal and expired emails, and "Send me a test". Not the receipts. */
  readonly membershipMail?: MembershipMail;
  /** Broadcasts and announcements. Given, the sender needs no SES address or configuration set. */
  readonly bulkMail?: BulkMail;
  /** The newsletter's confirmation. Given, sign-ups need no SES address or configuration set. */
  readonly newsletterMail?: NewsletterMail;
  /** The daily limit on list email (ADR 0047). */
  readonly sendBrake?: SendBrake;
  /** The staff notice for a new enquiry. A rehearsal passes one that keeps it in memory. */
  readonly formNoticeMail?: Pick<FormMailPort, "sendNotice">;
  /** The confirmation to a submitter. */
  readonly formConfirmationMail?: Pick<FormMailPort, "sendConfirmation">;
  readonly stripeBilling?: StripeBilling;
  readonly givingProvider?: PaymentProvider;
  readonly objectStore?: ObjectStore;
  readonly publicFileCdn?: PublicFileCdn;
  readonly readSecret?: SecretReader;
  /** Cloudflare's check for the public routes. A rehearsal passes one that needs no network. */
  readonly verifyTurnstile?: TurnstileVerifier;
  /** The one tracker for work after an answer. `run` makes it and hands the same one to the server. */
  readonly deferred?: DeferredTracker;
};

export type BroadcastService = {
  /** `BROADCAST_MAIL_ENABLED`. The create route answers 503 when it is off. */
  readonly enabled: () => boolean;
  /** Starts the sender's timer. Absent with the switch off: then nothing is built or claimed. */
  readonly startTimer: (() => BroadcastTimer) | undefined;
};

export type BoundServices = {
  broadcasts: BroadcastService;
  /** Publishes scheduled bulletins on time. Absent where no bucket is set up. */
  bulletinTimer: (() => BulletinTimer) | undefined;
  /** The push sender's timer. */
  pushTimer: (() => SenderTimer) | undefined;
  /** Emails staff before a record is due. Absent with its switch off or without mail. */
  recordReminderTimer: (() => RecordReminderTimer) | undefined;
  volunteerReminderTimer: (() => VolunteerReminderTimer) | undefined;
  /** The emails to members, and the note of each expiry, which goes with them or without. */
  membershipEmailTimer: (() => MembershipEmailTimer) | undefined;
  statementTimer: (() => StatementTimer) | undefined;
  membershipPaymentsTimer: () => MembershipPaymentsTimer;
  /** The parish shop's emails and cleaning up. */
  shopTimer: () => ShopTimer;
  /** What a retention pass works with. */
  retention: RetentionDeps;
  /** Automatic deletion (ADR 0054). Absent with its switch off. */
  retentionTimer: (() => RetentionTimer) | undefined;
  auth: AuthDeps;
  access: AccessDeps;
  account: AccountDeps;
  people: PeopleDeps;
  groups: GroupsDeps;
  households: HouseholdDeps;
  lifeEvents: LifeEventDeps;
  minorView: MinorViewDeps;
  engagement: EngagementDeps;
  files: FilesRouteDeps;
  bulletins: BulletinRouteDeps;
  communityInfo: CommunityInfoRouteDeps;
  mobileHome: MobileHomeRouteDeps;
  notices: NoticeRouteDeps;
  staffBroadcasts: BroadcastRouteDeps;
  announcements: AnnouncementRouteDeps;
  unsubscribe: UnsubscribeRouteDeps;
  newsletter: NewsletterRouteDeps;
  events: EventRouteDeps;
  giving: GivingRouteDeps<GivingPorts> &
    Pick<GivingStatementRouteDeps, "statementMail" | "sendHeld"> & {
      adminOrigin: string | undefined;
    };
  givingCheckout: GivingCheckoutDeps;
  givingWebhook: GivingWebhookDeps;
  support: SupportDeps;
  entitlements: EntitlementDeps;
  billing: BillingDeps;
  ops: OpsDeps;
  invitations: InvitationRouteDeps;
  /** Work that runs after an answer; the server drains it at shutdown. */
  deferred: DeferredTracker;
  /** What every public write route needs: the secrets, read once, and Cloudflare's check. */
  publicSubmit: { config: PublicConfig; verifyTurnstile: TurnstileVerifier };
  formsPublic: FormsPublicDeps;
  formsUpload: FormsUploadDeps;
  mobileHomePublic: MobileHomePublicDeps;
  /** The app's guest RSVP and its Turnstile check page (A10d3d). */
  guestRsvp: GuestRsvpDeps;
  member: MemberRouteDeps;
  /** The mobile compatibility router (ADR 0041). */
  compat: CompatDeps;
  pushSettings: PushSettings;
  appGiving: AppGivingDeps;
  appDirectory: AppDirectoryRouteDeps;
  appLinks: AppLinkRouteDeps;
  eventsPublic: EventsPublicDeps;
  forms: FormsRouteDeps;
  enquiries: EnquiriesRouteDeps;
  enquiriesChildView: ChildViewRouteDeps;
  certifications: CertificationsRouteDeps;
  certificationsChildView: CertificationsChildViewRouteDeps;
  records: RecordsRouteDeps;
  pastoralNotes: PastoralNotesRouteDeps;
  volunteers: VolunteersRouteDeps;
  memberships: MembershipsRouteDeps;
  shop: ShopRouteDeps;
  membershipsPublic: MembershipsPublicDeps;
  shopPublic: ShopPublicDeps;
};

export function bindServices(
  env: ServiceEnv,
  pem: string,
  logger: Logger = bootLogger,
  overrides?: ServiceOverrides,
): BoundServices {
  const readSecret =
    overrides?.readSecret ??
    secretsManagerReader(
      new SecretsManagerClient({ region: env.AWS_REGION }) as Parameters<
        typeof secretsManagerReader
      >[0],
    );
  const checkout = createCheckout({
    passwords: {
      app: env.PGPASSWORD_APP,
      identity: env.PGPASSWORD_IDENTITY,
      platform: env.PGPASSWORD_PLATFORM,
    },
    arns: {
      app: env.APP_SECRET_ARN,
      identity: env.IDENTITY_SECRET_ARN,
      platform: env.PLATFORM_SECRET_ARN,
    },
    open: {
      app: (password) => createAppSql(target(env, pem, env.PGUSER_APP, password)),
      identity: (password) => createIdentitySql(target(env, pem, env.PGUSER_IDENTITY, password)),
      platform: (password) => createPlatformSql(target(env, pem, env.PGUSER_PLATFORM, password)),
    },
    readSecret,
    log: () => undefined,
  });
  let kms: KmsPort | undefined;
  const shared = {
    checkout,
    get kms() {
      kms ??=
        overrides?.kms ??
        createAwsKmsPort({
          client: new KMSClient({ region: env.AWS_REGION, maxAttempts: 1 }) as Parameters<
            typeof createAwsKmsPort
          >[0]["client"],
          keyArn: env.ENVELOPE_KEY_ARN,
          // The adapter reports only an operation, a key kind and an outcome, each a fixed value.
          info: (fields) => {
            logger.info("kms", fields);
          },
        });
      return kms;
    },
    keyArn: env.ENVELOPE_KEY_ARN,
    now: () => new Date(),
    log: () => undefined,
  };

  // The donor's name and email are sealed and opened through the people module's field helpers.
  const donorSealer = createDonorSealer({ kms: () => shared.kms, keyArn: shared.keyArn });
  let sesClient: SESv2Client | undefined;
  const mail: OtpMail =
    overrides?.otpMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesOtpMail({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingOtpMail);

  // The enrolment link is sent from this region, through the same lazily built client. Its origin is
  // the configured ops hostname, never a request's Host.
  const enrolmentLinkMail: OperatorEnrolmentMail =
    overrides?.operatorEnrolmentMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesOperatorEnrolmentLink({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          opsOrigin: `https://${env.OPS_HOSTNAME}`,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingOperatorEnrolmentMail);

  const notice: SecondFactorNotice =
    overrides?.secondFactorNotice ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesSecondFactorNotice({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingSecondFactorNotice);

  const memberAccountMail: MemberAccountMail =
    overrides?.memberAccountMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesMemberAccountMail({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingMemberAccountMail);

  const invitationMail: InvitationMail =
    overrides?.invitationMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesInvitationMail({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingInvitationMail);

  // The receipt for a support request is sent from this region, through the same lazily built client.
  const supportReceiptMail: SupportReceiptMail =
    overrides?.supportReceiptMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesSupportReceipt({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingSupportReceiptMail);

  // Billing notices (special pricing, price moves) go to an organisation's `billing.manage` holders.
  // With no mail configured every send is refused, and the ops routes answer `mail_unavailable`.
  const billingNoticeMail: BillingNoticeMail =
    overrides?.billingNoticeMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesBillingNoticeMail({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : rejectingBillingNoticeMail);
  let billingNotices: BillingNotices | undefined;

  // A giving receipt goes out from this region through the same client. With no mail configured
  // every send is refused, so the receipt is marked Failed and the admin can resend.
  const givingReceiptMail: ReceiptMail =
    overrides?.givingReceiptMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesGivingReceipt({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : {
          send: () => Promise.reject(new ReceiptMailUnavailable()),
        });

  // A yearly statement tells a refusal from no answer. With no mail configured none is taken.
  // The adapter is made at the first send.
  let sesStatementMail: StatementMail | undefined;
  const { MAIL_FROM_ADDRESS: statementFrom, SES_CONFIGURATION_SET: statementSet } = env;
  // Without it no run of yearly statements is taken or sent.
  const statementMailReady =
    overrides?.givingStatementMail !== undefined ||
    (statementFrom !== undefined && statementSet !== undefined);
  const givingStatementMail: StatementMail =
    overrides?.givingStatementMail ??
    (statementFrom !== undefined && statementSet !== undefined
      ? {
          send: (message) =>
            (sesStatementMail ??= createSesStatementMail({
              from: statementFrom,
              configurationSet: statementSet,
              info: (fields) => {
                logger.info("mail", fields);
              },
            })).send(message),
        }
      : { send: () => Promise.resolve("throttled") });

  // The two form mails go out from this region through the same client. Without mail configured
  // each send is refused (and class-logged), and the submission is unaffected.
  const formNoticeMail: Pick<FormMailPort, "sendNotice"> =
    overrides?.formNoticeMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesFormNotice({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          adminOrigin: env.ADMIN_ORIGIN,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : { sendNotice: () => Promise.reject(new FormMailUnavailable()) });
  const formConfirmationMail: Pick<FormMailPort, "sendConfirmation"> =
    overrides?.formConfirmationMail ??
    (env.MAIL_FROM_ADDRESS !== undefined && env.SES_CONFIGURATION_SET !== undefined
      ? createSesFormConfirmation({
          client: () => {
            sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
            return sesClient;
          },
          from: env.MAIL_FROM_ADDRESS,
          configurationSet: env.SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : { sendConfirmation: () => Promise.reject(new FormMailUnavailable()) });

  // The files clients are built on first use. Without the four files variables there are none.
  let filesStore: ObjectStore | undefined;
  let filesCdn: PublicFileCdn | undefined;
  const filesLog = (event: FilesLogEvent): void => {
    // The logger keeps only its own allow-listed fields: the event name, an outcome and a class.
    const outcome = event.outcome;
    logger.info(event.event, {
      ...(outcome === "ok" ? { outcome: "ok" as const } : {}),
      ...(outcome !== undefined && outcome.startsWith("rejected")
        ? { outcome: "rejected" as const }
        : {}),
      ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
    });
  };
  const filesEnv = env.FILES;
  const buildFilesService =
    filesEnv === undefined
      ? undefined
      : (sql: Parameters<typeof createFilesService>[0]["sql"]): FilesService => {
          filesStore ??=
            overrides?.objectStore ??
            createS3ObjectStore({
              client: createS3Client(),
              bucket: filesEnv.bucket,
              publicBucket: filesEnv.publicBucket,
              log: filesLog,
            });
          filesCdn ??=
            overrides?.publicFileCdn ??
            createCloudFrontCdn({
              client: createCloudFrontClient(),
              distributionId: filesEnv.distributionId,
            });
          return createFilesService({
            sql,
            store: filesStore,
            cdn: filesCdn,
            logger: { log: filesLog },
          });
        };
  /** The files half of an events repository, when this environment stores files. */
  const eventPictures = (sql: unknown) =>
    filesEnv === undefined || buildFilesService === undefined
      ? {}
      : {
          pictures: {
            files: buildFilesService(sql as Parameters<typeof buildFilesService>[0]),
            publicBaseUrl: filesEnv.publicBaseUrl,
          },
        };
  const files: FilesRouteDeps["files"] =
    buildFilesService === undefined
      ? undefined
      : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]);
  // The files service for the retention timer. Absent when no bucket is set up.
  const retentionFiles: RetentionDeps["files"] =
    buildFilesService === undefined
      ? undefined
      : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]);
  // The forms release of an erased contact's attachments (spec, Deleting): the same files service,
  // under the forms module's port. Absent when no bucket is set up.
  const releaseFiles: RetentionDeps["releaseFiles"] =
    buildFilesService === undefined
      ? undefined
      : (sql) =>
          createFormFilesFor(
            sql as unknown as Parameters<typeof createFormFilesFor>[0],
            buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
            { now: shared.now },
          );
  // Automatic deletion (ADR 0054). Off, nothing is built and nothing is read.
  const retentionDeps: RetentionDeps = {
    checkout: shared.checkout,
    now: shared.now,
    files: retentionFiles,
    releaseFiles,
    log: (message, fields) => {
      logger.info(message, fields);
    },
  };
  const retentionTimer = !env.RETENTION_JOB_ENABLED
    ? undefined
    : () =>
        startRetentionTimer({
          pass: (stopping) => runRetention(retentionDeps, stopping),
          log: (message, fields) => {
            logger.info(message, fields);
          },
        });
  const formFiles: FormsRouteDeps["files"] =
    buildFilesService === undefined
      ? undefined
      : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]);
  // Push (ADR 0048). Keys that are missing or wrong leave it off, and never stop the service.
  const pushKeysRead = readPushKeys(env.PUSH_KEYS);
  if (pushKeysRead.state === "invalid") {
    logger.info("push_keys_invalid", { outcome: "rejected" });
  }
  const pushKeys = pushKeysRead.state === "ok" ? pushKeysRead.keys : null;
  const pushSettings = createPushSettings({ keys: pushKeys, checkout: shared.checkout });
  const announcer = () => createItemAnnouncer({ pushReady: pushSettings.canSend });
  const bulletinPorts: BulletinRouteDeps["ports"] =
    buildFilesService === undefined || filesEnv === undefined
      ? undefined
      : (sql) => {
          const typed = sql as unknown as Parameters<typeof buildFilesService>[0];
          const filesService = buildFilesService(typed);
          return {
            files: filesService,
            bulletins: createBulletinsRepository({
              sql: typed,
              files: filesService,
              publicBaseUrl: filesEnv.publicBaseUrl,
              announcer: announcer(),
              now: shared.now,
              logger: {
                log: (event) => {
                  logger.info(event.event, {
                    ...(event.outcome === "ok" ? { outcome: "ok" as const } : {}),
                    ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
                  });
                },
              },
            }),
          };
        };

  const communityInfoPorts: CommunityInfoRouteDeps["ports"] =
    buildFilesService === undefined
      ? undefined
      : (sql) => ({
          files: buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
        });

  const mobileHomePorts: MobileHomeRouteDeps["ports"] =
    buildFilesService === undefined
      ? undefined
      : (sql) => ({
          files: buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
        });

  let billingSecretInstance: BillingSecret | undefined;
  let billingPort: StripeBilling | undefined;
  const billingLog = (message: string, fields?: BillingLogFields) => {
    logger.info(message, fields);
  };
  if (env.BILLING_SECRET_ARN !== undefined && env.ADMIN_ORIGIN !== undefined) {
    billingSecretInstance = billingSecret(
      (arn, stage = "AWSCURRENT") => readSecret(arn, stage),
      env.BILLING_SECRET_ARN,
      env.COMMUNITY_HUB_ENVIRONMENT,
    );
  }

  const givingSecretOptions = {
    readSecret: (arn: string, stage: "AWSCURRENT" | "AWSPREVIOUS") => readSecret(arn, stage),
    secretArn: env.GIVING_SECRET_ARN,
    environment: env.COMMUNITY_HUB_ENVIRONMENT,
    now: shared.now,
  };
  const givingProvider = overrides?.givingProvider ?? lazyGivingProvider(givingSecretOptions);
  const givingSecret = lazyGivingSecret(givingSecretOptions);

  // Turns a payment, or a joining without one, into a contact.
  const memberContact = createMemberContactResolver({
    kms: () => shared.kms,
    keyArn: shared.keyArn,
    now: shared.now,
  });

  // The same for a paid order of the parish shop.
  const buyerContact = createBuyerContactResolver({
    kms: () => shared.kms,
    keyArn: shared.keyArn,
    now: shared.now,
  });
  const shopSealer = createFormSealer({ kms: () => shared.kms, keyArn: shared.keyArn });

  // A contact's name and address, for gifts added by hand, links and statements.
  const giftContacts = createGiftContacts({ kms: () => shared.kms, keyArn: shared.keyArn });

  const billing: BillingDeps = {
    checkout,
    get kms() {
      return shared.kms;
    },
    keyArn: shared.keyArn,
    get port() {
      if (billingSecretInstance === undefined) {
        return rejectingStripeBilling;
      }
      billingPort ??=
        overrides?.stripeBilling ??
        createStripeBilling({
          secret: billingSecretInstance,
          info: (fields) => {
            logger.info("stripe", fields);
          },
        });
      return billingPort;
    },
    now: shared.now,
    apiHostname: env.API_HOSTNAME,
    webhooksHostname: env.WEBHOOKS_HOSTNAME,
    adminOrigin: env.BILLING_SECRET_ARN === undefined ? undefined : env.ADMIN_ORIGIN,
    log: billingLog,
    guardLog: billingLog,
  };

  const verifyTurnstile =
    overrides?.verifyTurnstile ?? createTurnstileVerifier({ secret: env.TURNSTILE_SECRET });
  const deferred =
    overrides?.deferred ??
    createDeferredTracker({
      // The class of the error only: a job's message could hold a name, an address or a number.
      log: (message, fields) => {
        logger.info(message, fields);
      },
    });

  const eventsRepository = (sql: unknown) =>
    createEventsRepository({
      sql: sql as unknown as Parameters<typeof createEventsRepository>[0]["sql"],
      people: createEventRsvpPeoplePort({
        get kms() {
          return shared.kms;
        },
        keyArn: shared.keyArn,
      }),
      now: shared.now,
      announcer: announcer(),
      communityZone: savedZoneIn,
      ...eventPictures(sql),
      logger: {
        log: (event) => {
          // Outcome and error class only: never log a title, name, email, phone or link.
          logger.info(event.event, {
            ...(event.outcome === "ok" ? { outcome: "ok" as const } : {}),
            ...(event.outcome === "refused" ? { outcome: "rejected" as const } : {}),
            ...(event.outcome === "error" ? { outcome: "failed" as const } : {}),
            ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
          });
        },
      },
    });

  const mobileHomePublic: MobileHomePublicDeps = {
    checkout: shared.checkout as MobileHomePublicDeps["checkout"],
    now: shared.now,
    apiHostname: env.API_HOSTNAME,
    log: shared.log,
    guardLog: (message: string, fields: { errorClass: string }) => {
      logger.info(message, fields);
    },
    config: { limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
    publicBaseUrl: filesEnv?.publicBaseUrl ?? "",
    ...(filesEnv === undefined
      ? {}
      : {
          promoteEventPictures: (
            scope: { orgId: string; communityId: string },
            options: { readonly timeZone: string },
          ) =>
            shared.checkout("app", (sql) => eventsRepository(sql).promotePictures(scope, options)),
        }),
    limiter: (sql) =>
      createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now: shared.now,
      }),
    note: (note) => {
      logger.info("mobile_home_projection_note", { errorCode: note });
    },
  };

  const eventsPublic: EventsPublicDeps = {
    checkout: shared.checkout as EventsPublicDeps["checkout"],
    now: shared.now,
    apiHostname: env.API_HOSTNAME,
    log: shared.log,
    guardLog: (message: string, fields: { errorClass: string }) => {
      logger.info(message, fields);
    },
    config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
    verifyTurnstile,
    sealer: createFormSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
    people: createEventRsvpPeoplePort({
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
    }),
    kms: () => shared.kms,
    keyArn: shared.keyArn,
    ports: (sql) => ({
      limiter: createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now: shared.now,
      }),
      submissions: createSubmissionsRepository({
        sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
        clock: { now: shared.now },
      }),
    }),
  };

  // The broadcast sender (ADR 0046). Its mail adapter has a client of its own, and nothing for it
  // is built until the timer starts.
  const { BROADCAST_MAIL_ENABLED, MAIL_FROM_ADDRESS, SES_CONFIGURATION_SET } = env;
  // One brake for every email to a list, so that they are all counted. Its client is built at its
  // first reading.
  let quotaClient: SESv2Client | undefined;
  const sendBrake =
    overrides?.sendBrake ??
    createSesSendBrake({
      client: () => {
        quotaClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
        return quotaClient;
      },
      now: shared.now,
      log: (message, fields) => {
        logger.info(message, fields);
      },
    });
  const bulkOverride = overrides?.bulkMail;
  // How the sender gets its adapter, or undefined where it can have none. Called when the timer
  // starts.
  const bulkMail: (() => BulkMail) | undefined =
    bulkOverride !== undefined
      ? () => bulkOverride
      : MAIL_FROM_ADDRESS !== undefined && SES_CONFIGURATION_SET !== undefined
        ? () =>
            createSesBulkMail({
              from: MAIL_FROM_ADDRESS,
              configurationSet: SES_CONFIGURATION_SET,
              info: (fields) => {
                logger.info("mail", fields);
              },
            })
        : undefined;
  const broadcasts: BroadcastService = {
    enabled: () => BROADCAST_MAIL_ENABLED,
    startTimer:
      BROADCAST_MAIL_ENABLED && bulkMail !== undefined
        ? () =>
            startBroadcastTimer({
              sender: createApiBroadcastSender({
                checkout: shared.checkout,
                kms: shared.kms,
                keyArn: shared.keyArn,
                mail: bulkMail(),
                brake: sendBrake,
                items: createAnnouncementItems({ publicBaseUrl: filesEnv?.publicBaseUrl ?? "" }),
                events: { rsvpPersonIds: eventRsvpPersonIds, eventExists },
                now: shared.now,
                unsubscribeBaseUrl: `https://${env.API_HOSTNAME}`,
                mailPerSecond: env.BULK_MAIL_PER_SECOND,
              }),
              log: (message, fields) => {
                logger.info(message, fields);
              },
            })
        : undefined,
  };

  // The newsletter's confirmations. With no sending address or configuration set, and no adapter
  // given, nothing is sent and sign-ups are refused.
  const sesNewsletter =
    MAIL_FROM_ADDRESS !== undefined && SES_CONFIGURATION_SET !== undefined
      ? { from: MAIL_FROM_ADDRESS, configurationSet: SES_CONFIGURATION_SET }
      : undefined;
  const newsletterEnabled =
    BROADCAST_MAIL_ENABLED &&
    (overrides?.newsletterMail !== undefined || sesNewsletter !== undefined);
  const newsletterMail: NewsletterMail =
    overrides?.newsletterMail ??
    (newsletterEnabled && sesNewsletter !== undefined
      ? createSesNewsletterMail({
          ...sesNewsletter,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : { send: async () => {} });

  const bulletinTimer =
    bulletinPorts === undefined
      ? undefined
      : () =>
          startBulletinTimer({
            checkout: shared.checkout,
            now: shared.now,
            promoteDue: (sql, scope) =>
              bulletinPorts(sql as Parameters<typeof bulletinPorts>[0]).bulletins.promoteDue(scope),
            log: (message, fields) => {
              logger.info(message, fields);
            },
          });

  // It runs wherever another timer does, keys or not, so that what waits still ends.
  const pushTimer =
    env.PUSH_KEYS !== undefined ||
    broadcasts.startTimer !== undefined ||
    bulletinTimer !== undefined
      ? () =>
          startPushTimer({
            sender: createApiPushSender({
              checkout: shared.checkout,
              keys: pushKeys,
              settings: pushSettings,
              now: shared.now,
              communityHostZone: env.COMMUNITY_HOST_ZONE,
              events: { rsvpPersonIds: eventRsvpPersonIds, eventExists },
              keyRefused: (platform) => {
                logger.info("push_key_refused", {
                  outcome: "failed",
                  errorCode: platform.toUpperCase(),
                });
              },
            }),
            log: (message, fields) => {
              logger.info(message, fields);
            },
          })
      : undefined;

  const recordOverride = overrides?.recordReminderMail;
  const recordMail: (() => RecordReminderMail) | undefined =
    recordOverride !== undefined
      ? () => recordOverride
      : MAIL_FROM_ADDRESS !== undefined && SES_CONFIGURATION_SET !== undefined
        ? () =>
            createSesRecordReminder({
              from: MAIL_FROM_ADDRESS,
              configurationSet: SES_CONFIGURATION_SET,
              client: () => {
                sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
                return sesClient;
              },
              adminOrigin: env.ADMIN_ORIGIN,
              info: (fields) => {
                logger.info("mail", fields);
              },
            })
        : undefined;
  const recordReminderTimer =
    !env.RECORD_REMINDERS_ENABLED || recordMail === undefined
      ? undefined
      : () =>
          startRecordReminderTimer({
            checkout: shared.checkout,
            now: shared.now,
            readEmails: (userIds) =>
              shared.checkout("identity", (sql) =>
                readUserEmails(
                  sql as Parameters<typeof readUserEmails>[0],
                  shared.kms,
                  shared.keyArn,
                  userIds,
                ),
              ),
            mail: recordMail(),
            log: (message, fields) => {
              logger.info(message, fields);
            },
          });

  const volunteerOverride = overrides?.volunteerReminderMail;
  const volunteerMail: (() => VolunteerReminderMail) | undefined =
    volunteerOverride !== undefined
      ? () => volunteerOverride
      : MAIL_FROM_ADDRESS !== undefined && SES_CONFIGURATION_SET !== undefined
        ? () =>
            createSesVolunteerReminder({
              from: MAIL_FROM_ADDRESS,
              configurationSet: SES_CONFIGURATION_SET,
              client: () => {
                sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
                return sesClient;
              },
              adminOrigin: env.ADMIN_ORIGIN,
              info: (fields) => {
                logger.info("mail", fields);
              },
            })
        : undefined;
  const volunteerReminderTimer =
    !env.VOLUNTEER_REMINDERS_ENABLED || volunteerMail === undefined
      ? undefined
      : () =>
          startVolunteerReminderTimer({
            checkout: shared.checkout,
            now: shared.now,
            readEmails: (userIds) =>
              shared.checkout("identity", (sql) =>
                readUserEmails(
                  sql as Parameters<typeof readUserEmails>[0],
                  shared.kms,
                  shared.keyArn,
                  userIds,
                ),
              ),
            mail: volunteerMail(),
            log: (message, fields) => {
              logger.info(message, fields);
            },
          });

  const sesMembershipMail: MembershipMail | undefined =
    MAIL_FROM_ADDRESS !== undefined && SES_CONFIGURATION_SET !== undefined
      ? createSesMembershipMail({
          from: MAIL_FROM_ADDRESS,
          configurationSet: SES_CONFIGURATION_SET,
          info: (fields) => {
            logger.info("mail", fields);
          },
        })
      : undefined;
  // The welcome, renewal and expired emails, and "Send me a test", wait for their switch.
  const membershipMail = env.MEMBERSHIP_EMAILS_ENABLED
    ? (overrides?.membershipMail ?? sesMembershipMail)
    : undefined;
  // A receipt waits for no switch, and can go wherever a gift's can: a rehearsal's mail stand-in
  // for gift receipts takes these too.
  const giftStandIn = overrides?.givingReceiptMail;
  const membershipReceiptMail: MembershipMail | undefined =
    giftStandIn === undefined
      ? sesMembershipMail
      : { send: ({ to, subject, text }) => giftStandIn.send({ to, subject, text }) };
  // Without mail it still runs wherever another timer does, so that an expiry is noted.
  const membershipEmailTimer =
    membershipMail === undefined && pushTimer === undefined
      ? undefined
      : () =>
          startMembershipEmailTimer({
            checkout: shared.checkout,
            get kms() {
              return shared.kms;
            },
            keyArn: shared.keyArn,
            now: shared.now,
            mail: membershipMail,
            brake: sendBrake,
            mailPerSecond: env.BULK_MAIL_PER_SECOND,
            log: (message, fields) => {
              logger.info(message, fields);
            },
          });

  // It waits for no switch: money has been taken or must stop, and unpaid details must go. A part
  // with no provider or no mail to use is skipped.
  const membershipPaymentsTimer = () =>
    startMembershipPaymentsTimer({
      checkout: shared.checkout,
      now: shared.now,
      provider:
        env.GIVING_SECRET_ARN === undefined && overrides?.givingProvider === undefined
          ? undefined
          : givingProvider,
      mail: membershipReceiptMail,
      sealer: createMembershipsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      log: (message, fields) => {
        logger.info(message, fields);
      },
    });

  // The parish shop's emails wait for their switch, and go wherever a gift's receipt can. The
  // timer itself runs either way: what an order no longer needs must still be erased.
  const shopMailNow = (): ShopMail | undefined => {
    if (!env.SHOP_EMAILS_ENABLED) {
      return undefined;
    }
    if (giftStandIn !== undefined) {
      const send: ShopMail["staff"]["send"] = ({ to, subject, text }) =>
        giftStandIn.send({ to, subject, text });
      return { buyer: { send }, staff: { send } };
    }
    if (
      sesMembershipMail === undefined ||
      MAIL_FROM_ADDRESS === undefined ||
      SES_CONFIGURATION_SET === undefined
    ) {
      return undefined;
    }
    return {
      buyer: sesMembershipMail,
      staff: createSesShopAlert({
        from: MAIL_FROM_ADDRESS,
        configurationSet: SES_CONFIGURATION_SET,
        client: () => {
          sesClient ??= new SESv2Client({ region: env.AWS_REGION, maxAttempts: 1 });
          return sesClient;
        },
        info: (fields) => {
          logger.info("mail", fields);
        },
      }),
    };
  };
  const shopTimer = () =>
    startShopTimer({
      checkout: shared.checkout,
      sealer: shopSealer,
      now: shared.now,
      mail: shopMailNow(),
      brake: sendBrake,
      mailPerSecond: env.BULK_MAIL_PER_SECOND,
      readEmails: (userIds) =>
        shared.checkout("identity", (sql) =>
          readUserEmails(
            sql as Parameters<typeof readUserEmails>[0],
            shared.kms,
            shared.keyArn,
            userIds,
          ),
        ),
      adminOrigin: env.ADMIN_ORIGIN,
      log: (message, fields) => {
        logger.info(message, fields);
      },
    });

  // The runs of yearly statements, only where statement mail is configured: elsewhere none is
  // taken, and a run waits.
  const statementTimer = !statementMailReady
    ? undefined
    : () =>
        startStatementTimer({
          checkout: shared.checkout,
          now: shared.now,
          statements: (sql) =>
            createStatementsRepository({
              sql: sql as Parameters<typeof createStatementsRepository>[0]["sql"],
              now: shared.now,
              sealer: donorSealer,
              contacts: giftContacts,
              mail: givingStatementMail,
              mailable: (tx, personId) =>
                readMailableAddress(tx, shared.kms, shared.keyArn, { personId }),
            }),
          brake: sendBrake,
          mailPerSecond: env.BULK_MAIL_PER_SECOND,
          log: (message, fields) => {
            logger.info(message, fields);
          },
        });

  return {
    broadcasts,
    statementTimer,
    bulletinTimer,
    pushTimer,
    recordReminderTimer,
    volunteerReminderTimer,
    membershipEmailTimer,
    membershipPaymentsTimer,
    shopTimer,
    retention: retentionDeps,
    retentionTimer,
    deferred,
    newsletter: {
      checkout: shared.checkout,
      kms: () => shared.kms,
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      verifyTurnstile,
      enabled: () => newsletterEnabled,
      brake: sendBrake,
      mail: newsletterMail,
      deferred,
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    publicSubmit: {
      config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      verifyTurnstile,
    },
    auth: {
      checkout: shared.checkout,
      support: supportSessionPorts(shared.checkout as never),
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      mail,
      notice,
      now: shared.now,
      authHostname: env.AUTH_HOSTNAME,
      adminOrigin: env.ADMIN_ORIGIN,
      log: shared.log,
    },
    access: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      notice,
      memberAccountMail,
      adminOrigin: env.ADMIN_ORIGIN,
      supportRequestsEnabled: env.SUPPORT_REQUESTS_ENABLED,
    },
    account: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      mail,
      notice,
      log: shared.log,
    },
    people: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    groups: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    households: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    lifeEvents: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
    },
    minorView: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    engagement: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    files: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      files,
    },
    bulletins: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      sendingEnabled: broadcasts.enabled,
      pushSendingEnabled: pushSettings.canSend,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      housekeepingLog: ({ step, errorClass }) => {
        logger.info(`bulletins_${step}_failed`, { outcome: "failed", errorClass });
      },
      ports: bulletinPorts,
    },
    communityInfo: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      publicBaseUrl: filesEnv?.publicBaseUrl ?? "",
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      housekeepingLog: ({ step, errorClass }) => {
        logger.info(`community_info_${step}_failed`, { outcome: "failed", errorClass });
      },
      ports: communityInfoPorts,
    },
    mobileHome: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      publicBaseUrl: filesEnv?.publicBaseUrl ?? "",
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      housekeepingLog: ({ step, errorClass }) => {
        logger.info(`mobile_home_${step}_failed`, { outcome: "failed", errorClass });
      },
      ports: mobileHomePorts,
    },
    notices: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      sendingEnabled: broadcasts.enabled,
      pushSendingEnabled: pushSettings.canSend,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      ports: (sql) => ({
        notices: createNoticesRepository({
          sql: sql as unknown as Parameters<typeof createNoticesRepository>[0]["sql"],
          now: shared.now,
          announcer: announcer(),
          communityZone: savedZoneIn,
          logger: {
            log: (event) => {
              // The notice id, an outcome and an error class only: never a title, text, link or reason.
              logger.info(event.event, {
                ...(event.outcome === "ok" ? { outcome: "ok" as const } : {}),
                ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
              });
            },
          },
        }),
      }),
    },
    staffBroadcasts: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      // The same switch the sender's timer reads.
      enabled: broadcasts.enabled,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    announcements: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      // The same switch the sender's timer reads.
      enabled: broadcasts.enabled,
      pushSendingEnabled: pushSettings.canSend,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    unsubscribe: {
      checkout: shared.checkout,
      apiHostname: env.API_HOSTNAME,
      now: shared.now,
      log: shared.log,
    },
    events: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      sendingEnabled: broadcasts.enabled,
      pushSendingEnabled: pushSettings.canSend,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      ports: (sql) => ({ events: eventsRepository(sql) }),
    },
    forms: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      uploadsEnabled: env.FORM_UPLOADS_ENABLED,
      files: formFiles,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      ports: (sql) => {
        const typed = sql as unknown as Parameters<typeof createFormsRepository>[0]["sql"];
        return {
          forms: createFormsRepository({ sql: typed, clock: { now: shared.now } }),
          recipients: createRecipientsRepository({ sql: typed }),
          origins: createOriginsRepository({ sql: typed }),
        };
      },
    },
    enquiries: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
      ports: (sql) => {
        const typed = sql as unknown as Parameters<typeof createEnquiriesRepository>[0]["sql"];
        return {
          enquiries: createEnquiriesRepository({
            sql: typed,
            clock: { now: shared.now },
            sealer: createFormSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
          }),
          submissions: createSubmissionsRepository({ sql: typed, clock: { now: shared.now } }),
        };
      },
    },
    enquiriesChildView: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      sealer: createFormSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
    },
    certifications: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      sealer: createRecordsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
    },
    pastoralNotes: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    records: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      sealer: createRecordsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
    },
    volunteers: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      sealer: createVolunteersSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
    },
    membershipsPublic: {
      checkout: shared.checkout,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      verifyTurnstile,
      // Ships off: a join is saved as Pending until the switch is set.
      paymentsEnabled: env.MEMBERSHIP_PAYMENTS_ENABLED,
      sealer: createMembershipsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      resolveContact: memberContact,
      provider: givingProvider,
      returnOrigin: givingSecret.returnOrigin,
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      payments: (sql) =>
        createPaymentsRepository({
          sql: sql as Parameters<typeof createPaymentsRepository>[0]["sql"],
          now: shared.now,
        }),
    },
    shopPublic: {
      checkout: shared.checkout,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      verifyTurnstile,
      // Ships off: the products show and no order is taken until the switch is set.
      paymentsEnabled: env.SHOP_PAYMENTS_ENABLED,
      sealer: shopSealer,
      publicBaseUrl: filesEnv?.publicBaseUrl ?? "",
      provider: givingProvider,
      returnOrigin: givingSecret.returnOrigin,
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      payments: (sql) =>
        createPaymentsRepository({
          sql: sql as Parameters<typeof createPaymentsRepository>[0]["sql"],
          now: shared.now,
        }),
    },
    shop: {
      sealer: shopSealer,
      provider: givingProvider,
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    memberships: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      sealer: createMembershipsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      provider: givingProvider,
      testEmail: {
        mail: membershipMail,
        brake: sendBrake,
        readEmails: (userIds) =>
          shared.checkout("identity", (sql) =>
            readUserEmails(
              sql as Parameters<typeof readUserEmails>[0],
              shared.kms,
              shared.keyArn,
              userIds,
            ),
          ),
        limiter: (sql) =>
          createFormsRateLimiter({
            sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
            now: shared.now,
          }),
      },
    },
    certificationsChildView: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      sealer: createRecordsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      files:
        buildFilesService === undefined
          ? undefined
          : (sql) => buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
    },
    eventsPublic,
    guestRsvp: {
      home: mobileHomePublic,
      siteKey: env.TURNSTILE_SITE_KEY,
      verifyTurnstile,
      writer: createPublicRsvpWriter(eventsPublic),
      log: shared.log,
    },
    appLinks: { appPasskey: env.APP_PASSKEY },
    appDirectory: {
      reader: createDirectoryReader({
        checkout: shared.checkout,
        now: shared.now,
        publicBaseUrl: filesEnv?.publicBaseUrl ?? "",
        communityHostZone: env.COMMUNITY_HOST_ZONE,
      }),
      log: (message: string, fields: { errorClass: string }) => {
        logger.info(message, fields);
      },
    },
    formsPublic: {
      checkout: shared.checkout as FormsPublicDeps["checkout"],
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: { errorClass: string }) => {
        logger.info(message, fields);
      },
      config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      verifyTurnstile,
      deferred,
      sealer: createFormSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
      // Step 10a of the public submit reads and checks the uploaded files over the same service.
      files:
        buildFilesService === undefined
          ? undefined
          : (sql: unknown) =>
              buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
      ports: (sql) => ({
        submissions: createSubmissionsRepository({
          sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
          clock: { now: shared.now },
        }),
        limiter: createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      }),
      contact: createFormContactPort({
        checkout: shared.checkout,
        kms: () => shared.kms,
        keyArn: shared.keyArn,
        now: shared.now,
        guardLog: (message: string, fields: { errorClass: string }) => {
          logger.info(message, fields);
        },
      }),
      mail: createFormsMail({
        enabled: () => env.FORM_MAIL_ENABLED,
        recipients: createFormRecipients({
          checkout: shared.checkout,
          readEmails: (userIds) =>
            shared.checkout("identity", (sql) =>
              readUserEmails(
                sql as Parameters<typeof readUserEmails>[0],
                shared.kms,
                shared.keyArn,
                userIds,
              ),
            ),
        }),
        readRecipientIds: (scope, formId) =>
          shared.checkout("app", (sql) =>
            withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, (tx) =>
              readRecipientIdsIn(tx, formId),
            ),
          ),
        notice: formNoticeMail,
        confirmation: formConfirmationMail,
        confirmWithin: (scope, keyHash) =>
          shared.checkout("app", (sql) =>
            createFormsRateLimiter({
              sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
              now: shared.now,
            }).hit(scope, FORMS_LIMITS.confirm, keyHash),
          ),
        limiterKey: () => env.PUBLIC_RATE_LIMIT_KEY,
        communityName: (communityId) =>
          shared.checkout("platform", (sql) =>
            readCommunityName(sql as Parameters<typeof readCommunityName>[0], communityId),
          ),
        log: (message: string, fields: { errorClass: string }) => {
          logger.info(message, fields);
        },
      }),
    },
    formsUpload: {
      checkout: shared.checkout as FormsUploadDeps["checkout"],
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: { errorClass: string }) => {
        logger.info(message, fields);
      },
      config: { turnstileSecret: env.TURNSTILE_SECRET, limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      verifyTurnstile,
      // Ships off: with FORM_UPLOADS_ENABLED unset the route answers 503 (spec O1).
      uploadsEnabled: env.FORM_UPLOADS_ENABLED,
      files:
        buildFilesService === undefined
          ? undefined
          : (sql: unknown) =>
              buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
      ports: (sql) => ({
        submissions: createSubmissionsRepository({
          sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
          clock: { now: shared.now },
        }),
        limiter: createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      }),
    },
    mobileHomePublic,
    member: {
      checkout: shared.checkout as MemberRouteDeps["checkout"],
      kms: () => shared.kms,
      keyArn: shared.keyArn,
      mail,
      accountMail: memberAccountMail,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      report: (message: string, fields: { accountId?: string; errorClass: string }) => {
        logger.info(message, fields);
      },
      guardLog: (message: string, fields: { errorClass: string }) => {
        logger.info(message, fields);
      },
      config: { limiterKey: env.PUBLIC_RATE_LIMIT_KEY },
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      deferred,
      passkey: memberPasskeyConfig(env.COMMUNITY_HOST_ZONE, env.APP_PASSKEY),
      records:
        buildFilesService === undefined
          ? undefined
          : {
              sealer: createRecordsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
              files: (sql) =>
                buildFilesService(sql as unknown as Parameters<typeof buildFilesService>[0]),
            },
    },
    appGiving: { home: mobileHomePublic, siteKey: env.TURNSTILE_SITE_KEY },
    pushSettings,
    compat: {
      checkout: shared.checkout,
      communityHostZone: env.COMMUNITY_HOST_ZONE,
      log: shared.log,
    },
    givingCheckout: {
      checkout: shared.checkout,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      provider: givingProvider,
      verifyTurnstile,
      rateLimitKey: givingSecret.rateLimitKey,
      returnOrigin: givingSecret.returnOrigin,
      ports: (sql) => ({
        payments: createPaymentsRepository({
          sql: sql as unknown as Parameters<typeof createPaymentsRepository>[0]["sql"],
          now: shared.now,
        }),
        limiter: createRateLimiter({
          sql: sql as unknown as Parameters<typeof createRateLimiter>[0]["sql"],
          now: shared.now,
        }),
      }),
    },
    givingWebhook: {
      checkout: shared.checkout as GivingWebhookDeps["checkout"],
      webhooksHostname: env.WEBHOOKS_HOSTNAME,
      webhookSecret: givingSecret.webhookSecret,
      log: billingLog,
      ledger: (sql) =>
        createLedgerRepository({
          sql: sql as unknown as Parameters<typeof createLedgerRepository>[0]["sql"],
          now: shared.now,
          sealer: donorSealer,
          provider: givingProvider,
          hooks: {
            onPaid: (tx, scope, paid) => writeReceipt(tx, scope, paid).then(() => undefined),
          },
          // Always, whatever the switch, the package or read-only say: the money was taken.
          membership: createMembershipPayments({
            sealer: createMembershipsSealer({ kms: () => shared.kms, keyArn: shared.keyArn }),
            now: shared.now,
            resolveContact: memberContact,
            timeZone: storedZoneIn,
          }),
          // Always too: a paid order is taken whatever the shop's switches say now.
          order: createOrderPayments({
            sealer: shopSealer,
            resolveContact: buyerContact,
            now: shared.now,
          }),
        }),
      afterProcessed: async (sql, scope) => {
        await createReceiptsRepository({
          sql: sql as unknown as Parameters<typeof createReceiptsRepository>[0]["sql"],
          now: shared.now,
          sealer: donorSealer,
          mail: givingReceiptMail,
          defaultWording: async () =>
            (
              await shared.checkout("platform", (platform) =>
                getGivingReceiptDefault(platform as never),
              )
            )?.wording ?? null,
        }).sendPending(scope);
      },
    },
    giving: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      adminOrigin: env.ADMIN_ORIGIN,
      statementMail: statementMailReady,
      sendHeld: () => sendBrake.holds(),
      ports: (sql) => {
        const receipts = createReceiptsRepository({
          sql: sql as unknown as Parameters<typeof createReceiptsRepository>[0]["sql"],
          now: shared.now,
          sealer: donorSealer,
          mail: givingReceiptMail,
          defaultWording: async () =>
            (
              await shared.checkout("platform", (platform) =>
                getGivingReceiptDefault(platform as never),
              )
            )?.wording ?? null,
        });
        const giftDeps = {
          sql: sql as unknown as Parameters<typeof createManualGiftsRepository>[0]["sql"],
          sealer: donorSealer,
          contacts: giftContacts,
        };
        return {
          // The provider reads its secret on first use, so nothing here touches the network.
          payments: givingProvider,
          settings: createSettingsRepository({
            sql: sql as unknown as Parameters<typeof createSettingsRepository>[0]["sql"],
            now: shared.now,
          }),
          donations: createDonationsRepository({
            sql: sql as unknown as Parameters<typeof createDonationsRepository>[0]["sql"],
            now: shared.now,
            sealer: donorSealer,
            provider: givingProvider,
            receipts,
          }),
          receipts,
          gifts: createManualGiftsRepository({ ...giftDeps, now: shared.now }),
          links: createGiftLinksRepository(giftDeps),
          statements: createStatementsRepository({
            ...giftDeps,
            now: shared.now,
            mail: givingStatementMail,
            mailable: (tx, personId) =>
              readMailableAddress(tx, shared.kms, shared.keyArn, { personId }),
          }),
          finance: createFinanceRepository({
            sql: sql as unknown as Parameters<typeof createFinanceRepository>[0]["sql"],
            sealer: donorSealer,
          }),
          campaigns: createCampaignRepository({
            sql: sql as unknown as Parameters<typeof createCampaignRepository>[0]["sql"],
            now: shared.now,
            logger: {
              log: (event) => {
                // The campaign id, an outcome and an error class only: never a title or description.
                logger.info(event.event, {
                  ...(event.outcome === "ok" ? { outcome: "ok" as const } : {}),
                  ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
                });
              },
            },
          }),
        };
      },
    },
    support: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: (message, fields) => {
        logger.info(message, fields);
      },
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
      enabled: env.SUPPORT_REQUESTS_ENABLED,
      receiptMail: supportReceiptMail,
    },
    entitlements: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
    billing,
    ops: {
      checkout: shared.checkout,
      // The `app` checkout for the support reset route (P2) and the community routes (audit, first owner).
      appCheckout: shared.checkout,
      // The community billing reconcile and the ops billing routes: the same lazily built port as the billing routes.
      get stripe() {
        return billing.port;
      },
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      mail,
      enrolmentLinkMail,
      now: shared.now,
      opsHostname: env.OPS_HOSTNAME,
      permissions: DEFAULT_OPS_PERMISSIONS,
      log: (message: string) => {
        logger.info(message);
      },
      notice,
      adminOrigin: env.ADMIN_ORIGIN,
      supportRequestsEnabled: env.SUPPORT_REQUESTS_ENABLED,
      supportMail: supportReceiptMail,
      // Built on first use: the contacts need the KMS port, which is itself built lazily.
      get billingNotices() {
        billingNotices ??= createBillingNotices({
          contacts: billingContactsFromCheckout({
            checkout: shared.checkout as never,
            kms: shared.kms,
            keyArn: shared.keyArn,
          }),
          mail: billingNoticeMail,
          log: (fields) => {
            // Counts and a class name only, never an address.
            logger.info(
              `billing_notice_${fields.kind}`,
              fields.errorClass === undefined ? {} : { errorClass: fields.errorClass },
            );
          },
        });
        return billingNotices;
      },
    },
    invitations: {
      checkout: shared.checkout,
      get kms() {
        return shared.kms;
      },
      keyArn: shared.keyArn,
      now: shared.now,
      apiHostname: env.API_HOSTNAME,
      adminOrigin: env.BILLING_SECRET_ARN === undefined ? undefined : env.ADMIN_ORIGIN,
      mail: invitationMail,
      log: shared.log,
      guardLog: (message: string, fields: BillingLogFields) => {
        logger.info(message, fields);
      },
    },
  };
}

export type GivingPorts = GivingCampaignPorts &
  GivingSettingsPorts &
  GivingDonationPorts &
  GivingGiftPorts &
  GivingStatementPorts;

export function buildRoutes(
  bound: BoundServices,
  staticRoutes: readonly GateRoute[],
): readonly GateRoute[] {
  return [
    healthRoute,
    ...authRoutes(bound.auth),
    ...secondFactorRoutes(bound.auth),
    ...accessRoutes(bound.access),
    ...accountRoutes(bound.account),
    ...invitationRoutes(bound.invitations),
    ...peopleRoutes(bound.people),
    ...groupsRoutes(bound.groups),
    ...householdRoutes(bound.households),
    ...lifeEventRoutes(bound.lifeEvents),
    ...minorViewRoutes(bound.minorView),
    ...engagementRoutes(bound.engagement),
    ...filesRoutes(bound.files),
    ...bulletinRoutes(bound.bulletins),
    ...communityInfoRoutes(bound.communityInfo),
    ...mobileHomeRoutes(bound.mobileHome),
    ...noticeRoutes(bound.notices),
    ...broadcastRoutes(bound.staffBroadcasts),
    ...announcementRoutes(bound.announcements),
    ...unsubscribeRoutes(bound.unsubscribe),
    ...newsletterRoutes(bound.newsletter),
    ...eventRoutes(bound.events),
    ...givingCampaignRoutes(bound.giving),
    ...givingDonationRoutes(bound.giving),
    ...givingGiftRoutes(bound.giving),
    ...givingStatementRoutes(bound.giving),
    ...givingSettingsRoutes(bound.giving),
    ...givingCheckoutRoutes(bound.givingCheckout),
    ...givingReturnRoutes(bound.givingCheckout),
    ...givingWebhookRoutes(bound.givingWebhook),
    ...formsPublicRoutes(bound.formsPublic),
    ...formsUploadRoutes(bound.formsUpload),
    ...mobileHomePublicRoutes(bound.mobileHomePublic),
    ...memberRoutes(bound.member),
    ...compatAuthRoutes(bound.compat, memberHandlers(bound.member)),
    ...compatHomeRoutes(bound.compat, bound.mobileHomePublic, {
      apps: bound.pushSettings.apps,
      checkout: bound.mobileHomePublic.checkout,
      now: bound.mobileHomePublic.now,
    }),
    ...compatContentRoutes(bound.compat, bound.mobileHomePublic),
    ...compatFormRoutes(bound.compat, bound.mobileHomePublic, bound.formsPublic),
    ...compatRsvpRoutes(bound.compat, memberHandlers(bound.member)),
    ...compatCertificateRoutes(bound.compat, memberHandlers(bound.member)),
    ...compatFamilyRoutes(bound.compat, memberHandlers(bound.member)),
    ...compatSecondStepRoutes(bound.compat, memberHandlers(bound.member)),
    ...compatMyChildrenRoutes(bound.compat, memberHandlers(bound.member)),
    ...compatGuestRsvpRoutes(bound.compat, bound.guestRsvp),
    ...compatNotificationRoutes(bound.compat, {
      home: bound.mobileHomePublic,
      signedInPerson: memberHandlers(bound.member).signedInPerson,
      verifyTurnstile: bound.guestRsvp.verifyTurnstile,
    }),
    ...compatGivingRoutes(bound.compat, bound.appGiving, bound.givingCheckout),
    ...compatGivingHistoryRoutes(bound.compat, memberHandlers(bound.member)),
    ...eventsPublicRoutes(bound.eventsPublic),
    ...appDirectoryRoutes(bound.appDirectory),
    ...appLinkRoutes(bound.appLinks),
    ...formsRoutes(bound.forms),
    ...enquiriesRoutes(bound.enquiries),
    ...enquiriesChildViewRoutes(bound.enquiriesChildView),
    ...certificationsRoutes(bound.certifications),
    ...certificationsChildViewRoutes(bound.certificationsChildView),
    ...recordsRoutes(bound.records),
    ...pastoralNotesRoutes(bound.pastoralNotes),
    ...volunteersRoutes(bound.volunteers),
    ...membershipsRoutes(bound.memberships),
    ...shopRoutes(bound.shop),
    ...membershipsPublicRoutes(bound.membershipsPublic),
    ...shopPublicRoutes(bound.shopPublic),
    ...supportRoutes(bound.support),
    ...entitlementRoutes(bound.entitlements),
    ...billingWebhookRoutes(bound.billing),
    ...billingRoutes(bound.billing),
    ...opsRoutes(bound.ops),
    ...staticRoutes,
  ];
}

export function productionRoutes(
  env: ServiceEnv,
  pem: string,
  deferred?: DeferredTracker,
): readonly GateRoute[] {
  return productionService(env, pem, deferred).routes;
}

function productionService(env: ServiceEnv, pem: string, deferred?: DeferredTracker) {
  const bound = bindServices(
    env,
    pem,
    undefined,
    deferred === undefined ? undefined : { deferred },
  );
  const staticRoutes = env.OPS_STATIC_DIR !== undefined ? loadOpsStatic(env.OPS_STATIC_DIR) : [];
  return { bound, routes: buildRoutes(bound, staticRoutes) };
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  boot({
    readPem: () => readFileSync(IMAGE_CERT_PATH, "utf8"),
    source: process.env,
    routes: [],
    exit: (code) => {
      process.exit(code);
    },
  });
}

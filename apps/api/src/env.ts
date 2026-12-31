import { createHash } from "node:crypto";

import type { JellycubeKeys } from "@community-hub/website-jellycube";

export const CERT_SHA256 = "d73890748b5a95551800df8a6f07c9c800e32ed34da7e6c9505918bf8ac2398b";
export const IMAGE_CERT_PATH = "/app/certs/rds-ap-southeast-2-bundle.pem";

const ARN =
  /^arn:aws:kms:ap-southeast-2:[0-9]{12}:key\/(mrk-[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const REQUIRED = [
  "AWS_REGION",
  "NODE_ENV",
  "COMMUNITY_HUB_ENVIRONMENT",
  "API_HOSTNAME",
  "AUTH_HOSTNAME",
  "WEBHOOKS_HOSTNAME",
  "OPS_HOSTNAME",
  "PGHOST",
  "PGDATABASE",
  "PGUSER_APP",
  "PGUSER_IDENTITY",
  "PGUSER_PLATFORM",
  "PGPASSWORD_APP",
  "PGPASSWORD_IDENTITY",
  "PGPASSWORD_PLATFORM",
  "ENVELOPE_KEY_ARN",
  "APP_SECRET_ARN",
  "IDENTITY_SECRET_ARN",
  "PLATFORM_SECRET_ARN",
] as const;

export type ServiceEnv = {
  PORT: number;
  PGPORT: number;
  AWS_REGION: "ap-southeast-2";
  NODE_ENV: "production" | "test";
  COMMUNITY_HUB_ENVIRONMENT: "staging" | "prod";
  API_HOSTNAME: string;
  AUTH_HOSTNAME: string;
  WEBHOOKS_HOSTNAME: string;
  OPS_HOSTNAME: string;
  /**
   * The zone the community hosts (`{slug}.<zone>`) and the directory host (the apex) sit under, such
   * as `communityhub.one` (ADR 0041). Optional: without it the gate has neither host class, so a
   * deploy that runs before the infrastructure change is safe.
   */
  COMMUNITY_HOST_ZONE?: string;
  PGHOST: string;
  PGDATABASE: string;
  PGUSER_APP: string;
  PGUSER_IDENTITY: string;
  PGUSER_PLATFORM: string;
  PGPASSWORD_APP: string;
  PGPASSWORD_IDENTITY: string;
  PGPASSWORD_PLATFORM: string;
  ENVELOPE_KEY_ARN: string;
  APP_SECRET_ARN: string;
  IDENTITY_SECRET_ARN: string;
  PLATFORM_SECRET_ARN: string;
  MAIL_FROM_ADDRESS?: string;
  SES_CONFIGURATION_SET?: string;
  BILLING_SECRET_ARN?: string;
  /**
   * The Stripe Billing portal configuration without plan switching (`bpc_...`). The portal session
   * uses it while a Community Hub schedule is on the subscription, so a plan switch cannot fight the
   * schedule. Not a secret. Without it, a portal session for such an organisation is refused.
   */
  /**
   * The `${name}-giving` secret: JSON with `base_url`, `api_key`, `webhook_secret`, `return_origin` and `rate_limit_key` (see
   * `parseGivingSecret` in `@community-hub/payments`). Only the ARN is in the environment; the
   * values are read lazily from Secrets Manager on the first giving call, as billing's are.
   */
  GIVING_SECRET_ARN?: string;
  /**
   * Cloudflare Turnstile's secret key, injected as an ECS secret. Without it the public checkout
   * answers 503 and takes no gift (it never skips the check).
   */
  TURNSTILE_SECRET?: string;
  /**
   * Cloudflare Turnstile's site key, for the page the app opens to run the check. It is a public
   * value (it is in every page that shows the widget), so it is a plain environment variable and
   * not a secret. Only letters, digits, `_` and `-`, at most 64. Without it the check page and the
   * app's guest RSVP answer 503 (the feature is off), and nothing else changes.
   */
  TURNSTILE_SITE_KEY?: string;
  /**
   * The public identifiers of the app that may use passkeys for the zone's apex (ADR 0045). From
   * `APP_PASSKEY_IOS_APP_ID`, `APP_PASSKEY_ANDROID_PACKAGE` and `APP_PASSKEY_ANDROID_CERT_SHA256`:
   * all three or none, and never without `COMMUNITY_HOST_ZONE`. Unset, the two files on the
   * directory host and the app's passkey calls answer 404.
   */
  APP_PASSKEY?: AppPasskeyEnv;
  /**
   * What Jellycube shows when the integration is registered, for the signed reads behind a parish's
   * website: `JELLYCUBE_API_URL`, `JELLYCUBE_HOST_ID`, `JELLYCUBE_KEY_ID` and
   * `JELLYCUBE_KEY_SECRET`, with `JELLYCUBE_TEMPLATE_ID`, the template a new website is made from.
   * All five or none. Unset, the three `/jellycube` routes answer 404 and no website can be made.
   */
  JELLYCUBE?: JellycubeEnv;
  ADMIN_ORIGIN?: string;
  OPS_STATIC_DIR?: string;
  /** Staging only: the domain whose mail the proof harness reads. */
  PROOF_INBOX_DOMAIN?: string;
  /**
   * Help & Support is built and switched off. Only the exact text `true` turns it on; a missing,
   * empty or any other value leaves it off and never stops the service from starting.
   */
  SUPPORT_REQUESTS_ENABLED: boolean;
  /**
   * The key the public routes hash a caller's address under, decoded from base64. A key that is
   * missing, not base64 or under 32 decoded bytes is left out: it never stops the service from
   * starting, and every public call answers 503 until a good key is set. No fallback key exists.
   */
  PUBLIC_RATE_LIMIT_KEY?: Uint8Array;
  /**
   * Form notices and confirmations. Only the exact text `true` turns it on; a submission is saved
   * either way.
   */
  FORM_MAIL_ENABLED: boolean;
  /**
   * The email to staff before a parish record is due. Only the exact text `true` turns it on; off,
   * nothing is claimed or sent.
   */
  RECORD_REMINDERS_ENABLED: boolean;
  VOLUNTEER_REMINDERS_ENABLED: boolean;
  /**
   * The welcome, renewal and expired emails to members. Only the exact text `true` turns it on;
   * off, nothing is queued for a renewal or an expiry and nothing is sent.
   */
  MEMBERSHIP_EMAILS_ENABLED: boolean;
  /**
   * Paying online to join. Only the exact text `true` offers it; off, a person who joins on the
   * website is saved as Pending. A payment already made is honoured either way.
   */
  MEMBERSHIP_PAYMENTS_ENABLED: boolean;
  /**
   * Paying online in the parish shop. Only the exact text `true` takes orders; off, the products
   * still show. A payment already made is honoured either way.
   */
  SHOP_PAYMENTS_ENABLED: boolean;
  /**
   * The parish shop's receipts, status emails and staff alerts. Only the exact text `true` sends
   * them; off, they wait, and what an order no longer needs is still erased.
   */
  SHOP_EMAILS_ENABLED: boolean;
  /**
   * Sending broadcasts. Only the exact text `true` turns it on, and then the mail settings must be
   * set too. Off, nothing is claimed or sent.
   */
  BROADCAST_MAIL_ENABLED: boolean;
  /** Broadcast emails a second from each task, 1 to 50. 1 when unset. */
  BULK_MAIL_PER_SECOND: number;
  /**
   * The push keys, an ECS secret (see `readPushKeys`). Kept as text: a missing or malformed value
   * leaves push off and never stops the service from starting.
   */
  PUSH_KEYS?: string;
  /**
   * Form file fields. Only the exact text `true` turns it on. Off, the builder offers no file field
   * and publishing a version with one is refused (422 `uploads_unavailable`).
   */
  FORM_UPLOADS_ENABLED: boolean;
  FILES?: FilesEnv;
};

export type AppPasskeyEnv = {
  /** `<team id>.<bundle id>`. */
  iosAppId: string;
  androidPackage: string;
  /** One to five different fingerprints, each 32 upper-case bytes with colons between them. */
  androidCertSha256: readonly string[];
};

export type FilesEnv = {
  bucket: string;
  publicBucket: string;
  /** `https://host`, no path. The public copy URL is this plus `/p/<id>.pdf`. */
  publicBaseUrl: string;
  distributionId: string;
};

export function text(source: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = source[key];
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return value;
}

export function portNumber(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return undefined;
  }
  return parsed;
}

/** The shortest limiter key the public routes accept, in bytes after decoding. */
export const PUBLIC_RATE_LIMIT_KEY_MIN_BYTES = 32;

const BASE64_TEXT = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** The decoded key, or `undefined` when the text is not base64 or decodes to under 32 bytes. */
export function decodePublicRateLimitKey(value: string | undefined): Uint8Array | undefined {
  if (value === undefined || !BASE64_TEXT.test(value)) {
    return undefined;
  }
  const decoded = Buffer.from(value, "base64");
  return decoded.length >= PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ? new Uint8Array(decoded) : undefined;
}

const TURNSTILE_SITE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const IOS_APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const CERT_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const CERT_FINGERPRINTS_MAX = 5;
const PROOF_INBOX_DOMAIN = /^inbox\.[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** True for a value the service accepts as `PROOF_INBOX_DOMAIN` (staging only, enforced elsewhere). */
export function isProofInboxDomain(value: string): boolean {
  return PROOF_INBOX_DOMAIN.test(value);
}

const JELLYCUBE_HOST_ID = /^hst_[a-f0-9]{16}$/;
const JELLYCUBE_KEY_ID = /^hk_[a-f0-9]{16}$/;
const JELLYCUBE_KEY_SECRET = /^hks_[a-f0-9]{64}$/;
const JELLYCUBE_TEMPLATE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export type JellycubeEnv = JellycubeKeys & { readonly templateId: string };

/**
 * Jellycube's five settings, or undefined when none is set. False for part of a set or a value of
 * the wrong shape: that must stop the service, not fail on the first call.
 */
export function readJellycubeEnv(
  source: Record<string, string | undefined>,
): JellycubeEnv | undefined | false {
  const apiUrl = text(source, "JELLYCUBE_API_URL");
  const hostId = text(source, "JELLYCUBE_HOST_ID");
  const keyId = text(source, "JELLYCUBE_KEY_ID");
  const keySecret = text(source, "JELLYCUBE_KEY_SECRET");
  const templateId = text(source, "JELLYCUBE_TEMPLATE_ID");
  if ([apiUrl, hostId, keyId, keySecret, templateId].every((value) => value === undefined)) {
    return undefined;
  }
  if (
    apiUrl === undefined ||
    hostId === undefined ||
    keyId === undefined ||
    keySecret === undefined ||
    templateId === undefined ||
    !isValidJellycubeUrl(apiUrl) ||
    !JELLYCUBE_HOST_ID.test(hostId) ||
    !JELLYCUBE_KEY_ID.test(keyId) ||
    !JELLYCUBE_KEY_SECRET.test(keySecret) ||
    !JELLYCUBE_TEMPLATE_ID.test(templateId)
  ) {
    return false;
  }
  return { apiUrl, hostId, keyId, keySecret, templateId };
}

const CONFIG_SET_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const BILLING_SECRET_ARN =
  /^arn:aws:secretsmanager:ap-southeast-2:[0-9]{12}:secret:[^\s:]+-billing-[A-Za-z0-9]{6}$/;

const GIVING_SECRET_ARN =
  /^arn:aws:secretsmanager:ap-southeast-2:[0-9]{12}:secret:[^\s:]+-giving-[A-Za-z0-9]{6}$/;

const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const DISTRIBUTION_ID = /^E[A-Z0-9]{8,20}$/;

/** `https://host` and nothing else: no port, path, query, fragment or credentials. */
function isValidPublicBaseUrl(value: string): boolean {
  return value.startsWith("https://") && isValidAdminOrigin(value) && !value.endsWith("/");
}

const HOSTNAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
// A zone has at least two labels, each a lowercase letter-digit-hyphen label.
const ZONE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidAdminOrigin(origin: string): boolean {
  if (!origin.startsWith("https://")) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) {
    return false;
  }
  if (url.protocol !== "https:") {
    return false;
  }
  if (url.port !== "") {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.pathname !== "/") {
    return false;
  }
  if (url.search !== "" || url.hash !== "") {
    return false;
  }
  if (!HOSTNAME.test(url.hostname)) {
    return false;
  }
  return true;
}

/** An `https:` address, with a path if Jellycube gives one, and no credentials, query or fragment. */
function isValidJellycubeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

function isValidEmail(address: string): boolean {
  if (address.length === 0 || /\s/.test(address) || /[<>]/.test(address)) {
    return false;
  }
  const parts = address.split("@");
  if (parts.length !== 2) {
    return false;
  }
  const [local, domain] = parts;
  return (local?.length ?? 0) > 0 && (domain?.length ?? 0) > 0;
}

export function readServiceEnv(
  source: NodeJS.ProcessEnv,
  pem: string,
): { ok: true; env: ServiceEnv } | { ok: false } {
  const values: Record<string, string> = {};
  for (const key of REQUIRED) {
    const value = text(source, key);
    if (value === undefined) {
      return { ok: false };
    }
    values[key] = value;
  }

  const port = portNumber(text(source, "PORT"));
  const pgPort = portNumber(text(source, "PGPORT"));
  if (port === undefined || pgPort === undefined) {
    return { ok: false };
  }
  const nodeEnv = values.NODE_ENV;
  const hubEnv = values.COMMUNITY_HUB_ENVIRONMENT;
  if (values.AWS_REGION !== "ap-southeast-2") {
    return { ok: false };
  }
  if (nodeEnv !== "production" && nodeEnv !== "test") {
    return { ok: false };
  }
  if (hubEnv !== "staging" && hubEnv !== "prod") {
    return { ok: false };
  }

  const mailFrom = text(source, "MAIL_FROM_ADDRESS");
  const sesConfigSet = text(source, "SES_CONFIGURATION_SET");
  if ((mailFrom === undefined) !== (sesConfigSet === undefined)) {
    return { ok: false };
  }
  if (mailFrom !== undefined && sesConfigSet !== undefined) {
    if (!isValidEmail(mailFrom) || !CONFIG_SET_NAME.test(sesConfigSet)) {
      return { ok: false };
    }
  }

  const broadcastMail = text(source, "BROADCAST_MAIL_ENABLED") === "true";
  if (broadcastMail && mailFrom === undefined) {
    return { ok: false };
  }
  const bulkRateText = text(source, "BULK_MAIL_PER_SECOND") ?? "1";
  const bulkRate = Number(bulkRateText);
  if (!/^[0-9]+$/.test(bulkRateText) || bulkRate < 1 || bulkRate > 50) {
    return { ok: false };
  }

  const billingSecretArn = text(source, "BILLING_SECRET_ARN");
  const adminOrigin = text(source, "ADMIN_ORIGIN");
  if (billingSecretArn !== undefined && adminOrigin === undefined) {
    return { ok: false };
  }
  if (adminOrigin !== undefined && !isValidAdminOrigin(adminOrigin)) {
    return { ok: false };
  }
  if (billingSecretArn !== undefined && !BILLING_SECRET_ARN.test(billingSecretArn)) {
    return { ok: false };
  }

  const givingSecretArn = text(source, "GIVING_SECRET_ARN");
  if (givingSecretArn !== undefined && !GIVING_SECRET_ARN.test(givingSecretArn)) {
    return { ok: false };
  }

  const turnstileSecret = text(source, "TURNSTILE_SECRET");
  const turnstileSiteKey = text(source, "TURNSTILE_SITE_KEY");
  if (turnstileSiteKey !== undefined && !TURNSTILE_SITE_KEY.test(turnstileSiteKey)) {
    return { ok: false };
  }

  const proofInboxDomain = text(source, "PROOF_INBOX_DOMAIN");
  if (proofInboxDomain !== undefined) {
    if (hubEnv === "prod" || !PROOF_INBOX_DOMAIN.test(proofInboxDomain)) {
      return { ok: false };
    }
  }

  const filesBucket = text(source, "FILES_BUCKET");
  const publicFilesBucket = text(source, "PUBLIC_FILES_BUCKET");
  const publicFilesBaseUrl = text(source, "PUBLIC_FILES_BASE_URL");
  const publicFilesDistributionId = text(source, "PUBLIC_FILES_DISTRIBUTION_ID");
  const filesSet = [
    filesBucket,
    publicFilesBucket,
    publicFilesBaseUrl,
    publicFilesDistributionId,
  ].filter((value) => value !== undefined).length;
  // All four or none: a half-configured files service must stop the service, not fail later.
  if (filesSet !== 0 && filesSet !== 4) {
    return { ok: false };
  }
  let filesEnv: FilesEnv | undefined;
  if (
    filesBucket !== undefined &&
    publicFilesBucket !== undefined &&
    publicFilesBaseUrl !== undefined &&
    publicFilesDistributionId !== undefined
  ) {
    if (
      !BUCKET_NAME.test(filesBucket) ||
      !BUCKET_NAME.test(publicFilesBucket) ||
      filesBucket === publicFilesBucket ||
      !isValidPublicBaseUrl(publicFilesBaseUrl) ||
      !DISTRIBUTION_ID.test(publicFilesDistributionId)
    ) {
      return { ok: false };
    }
    filesEnv = {
      bucket: filesBucket,
      publicBucket: publicFilesBucket,
      publicBaseUrl: publicFilesBaseUrl,
      distributionId: publicFilesDistributionId,
    };
  }

  const communityHostZone = text(source, "COMMUNITY_HOST_ZONE");
  if (communityHostZone !== undefined && !ZONE.test(communityHostZone)) {
    return { ok: false };
  }

  const iosAppId = text(source, "APP_PASSKEY_IOS_APP_ID");
  const androidPackage = text(source, "APP_PASSKEY_ANDROID_PACKAGE");
  const androidCerts = text(source, "APP_PASSKEY_ANDROID_CERT_SHA256");
  let appPasskey: AppPasskeyEnv | undefined;
  if (iosAppId !== undefined || androidPackage !== undefined || androidCerts !== undefined) {
    // All three or none, and only where there is an apex to serve the files from.
    if (
      iosAppId === undefined ||
      androidPackage === undefined ||
      androidCerts === undefined ||
      communityHostZone === undefined
    ) {
      return { ok: false };
    }
    const fingerprints = androidCerts.split(",");
    if (
      !IOS_APP_ID.test(iosAppId) ||
      !ANDROID_PACKAGE.test(androidPackage) ||
      fingerprints.length > CERT_FINGERPRINTS_MAX ||
      !fingerprints.every((fingerprint) => CERT_FINGERPRINT.test(fingerprint)) ||
      new Set(fingerprints).size !== fingerprints.length
    ) {
      return { ok: false };
    }
    appPasskey = { iosAppId, androidPackage, androidCertSha256: fingerprints };
  }

  const jellycube = readJellycubeEnv(source);
  if (jellycube === false) {
    return { ok: false };
  }

  const hostnames = [
    values.API_HOSTNAME,
    values.AUTH_HOSTNAME,
    values.WEBHOOKS_HOSTNAME,
    values.OPS_HOSTNAME,
    ...(adminOrigin !== undefined ? [new URL(adminOrigin).hostname] : []),
    ...(communityHostZone !== undefined ? [communityHostZone] : []),
  ].map((hostname) => (hostname ?? "").toLowerCase());
  if (new Set(hostnames).size !== hostnames.length) {
    return { ok: false };
  }
  if (!ARN.test(values.ENVELOPE_KEY_ARN ?? "")) {
    return { ok: false };
  }
  const digest = createHash("sha256").update(pem).digest("hex");
  if (digest !== CERT_SHA256) {
    return { ok: false };
  }

  const env: ServiceEnv = {
    PORT: port,
    PGPORT: pgPort,
    AWS_REGION: "ap-southeast-2",
    NODE_ENV: nodeEnv,
    COMMUNITY_HUB_ENVIRONMENT: hubEnv,
    API_HOSTNAME: values.API_HOSTNAME ?? "",
    AUTH_HOSTNAME: values.AUTH_HOSTNAME ?? "",
    WEBHOOKS_HOSTNAME: values.WEBHOOKS_HOSTNAME ?? "",
    OPS_HOSTNAME: values.OPS_HOSTNAME ?? "",
    PGHOST: values.PGHOST ?? "",
    PGDATABASE: values.PGDATABASE ?? "",
    PGUSER_APP: values.PGUSER_APP ?? "",
    PGUSER_IDENTITY: values.PGUSER_IDENTITY ?? "",
    PGUSER_PLATFORM: values.PGUSER_PLATFORM ?? "",
    PGPASSWORD_APP: values.PGPASSWORD_APP ?? "",
    PGPASSWORD_IDENTITY: values.PGPASSWORD_IDENTITY ?? "",
    PGPASSWORD_PLATFORM: values.PGPASSWORD_PLATFORM ?? "",
    ENVELOPE_KEY_ARN: values.ENVELOPE_KEY_ARN ?? "",
    APP_SECRET_ARN: values.APP_SECRET_ARN ?? "",
    IDENTITY_SECRET_ARN: values.IDENTITY_SECRET_ARN ?? "",
    PLATFORM_SECRET_ARN: values.PLATFORM_SECRET_ARN ?? "",
    SUPPORT_REQUESTS_ENABLED: text(source, "SUPPORT_REQUESTS_ENABLED") === "true",
    FORM_MAIL_ENABLED: text(source, "FORM_MAIL_ENABLED") === "true",
    RECORD_REMINDERS_ENABLED: text(source, "RECORD_REMINDERS_ENABLED") === "true",
    VOLUNTEER_REMINDERS_ENABLED: text(source, "VOLUNTEER_REMINDERS_ENABLED") === "true",
    MEMBERSHIP_EMAILS_ENABLED: text(source, "MEMBERSHIP_EMAILS_ENABLED") === "true",
    MEMBERSHIP_PAYMENTS_ENABLED: text(source, "MEMBERSHIP_PAYMENTS_ENABLED") === "true",
    SHOP_PAYMENTS_ENABLED: text(source, "SHOP_PAYMENTS_ENABLED") === "true",
    SHOP_EMAILS_ENABLED: text(source, "SHOP_EMAILS_ENABLED") === "true",
    FORM_UPLOADS_ENABLED: text(source, "FORM_UPLOADS_ENABLED") === "true",
    BROADCAST_MAIL_ENABLED: broadcastMail,
    BULK_MAIL_PER_SECOND: bulkRate,
  };

  if (communityHostZone !== undefined) {
    env.COMMUNITY_HOST_ZONE = communityHostZone;
  }

  if (appPasskey !== undefined) {
    env.APP_PASSKEY = appPasskey;
  }

  if (jellycube !== undefined) {
    env.JELLYCUBE = jellycube;
  }

  const publicRateLimitKey = decodePublicRateLimitKey(text(source, "PUBLIC_RATE_LIMIT_KEY"));
  if (publicRateLimitKey !== undefined) {
    env.PUBLIC_RATE_LIMIT_KEY = publicRateLimitKey;
  }

  if (mailFrom !== undefined && sesConfigSet !== undefined) {
    env.MAIL_FROM_ADDRESS = mailFrom;
    env.SES_CONFIGURATION_SET = sesConfigSet;
  }

  if (adminOrigin !== undefined) {
    env.ADMIN_ORIGIN = adminOrigin;
  }

  if (billingSecretArn !== undefined && adminOrigin !== undefined) {
    env.BILLING_SECRET_ARN = billingSecretArn;
  }

  if (givingSecretArn !== undefined) {
    env.GIVING_SECRET_ARN = givingSecretArn;
  }

  if (turnstileSecret !== undefined) {
    env.TURNSTILE_SECRET = turnstileSecret;
  }

  const pushKeys = text(source, "PUSH_KEYS");
  if (pushKeys !== undefined) {
    env.PUSH_KEYS = pushKeys;
  }

  if (turnstileSiteKey !== undefined) {
    env.TURNSTILE_SITE_KEY = turnstileSiteKey;
  }

  const opsStaticDir = text(source, "OPS_STATIC_DIR");
  if (opsStaticDir !== undefined) {
    env.OPS_STATIC_DIR = opsStaticDir;
  }

  if (proofInboxDomain !== undefined) {
    env.PROOF_INBOX_DOMAIN = proofInboxDomain;
  }

  if (filesEnv !== undefined) {
    env.FILES = filesEnv;
  }

  return {
    ok: true,
    env,
  };
}

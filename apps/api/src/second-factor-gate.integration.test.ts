import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  confirmTotpSetup,
  rejectingSecondFactorNotice,
  startEmailOtp,
  startTotpSetup,
  verifyEmailOtp,
  type OtpMail,
  claimSupportHandoff,
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createSession,
  createSessionWithoutRecord,
  sessionAccessHash,
} from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { productionRoutes } from "./index.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const WEBHOOKS_HOSTNAME = "webhooks.au.example.test";
const OPS_HOSTNAME = "ops.au.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const ZERO_UUID = "00000000-0000-4000-8000-000000000001";
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function totpCodeAt(secretBase32: string, now: Date): string {
  const clean = secretBase32.replace(/=+$/u, "").toUpperCase();
  let bits = 0;
  let buffer = 0;
  const keyBytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    buffer = (buffer << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      keyBytes.push((buffer >>> bits) & 0xff);
    }
  }
  const step = Math.floor(now.getTime() / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", new Uint8Array(keyBytes)).update(msg).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const bin =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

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

function roleUrl(runtime: Runtime, role: Role): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const runtimeState = loadRuntime();
const appSql = createPlaintextAppSql(roleUrl(runtimeState, "app"));
const identitySql = createPlaintextIdentitySql(roleUrl(runtimeState, "identity"));
const platformSql = createPlaintextPlatformSql(roleUrl(runtimeState, "platform"));
const directSql = createPlaintextDirectSql(runtimeState.productOnlyUrl);
const localKms = createLocalKmsPort();

vi.mock("./checkout.js", () => ({
  createCheckout:
    () =>
    async <T>(role: Role, run: (sql: unknown) => Promise<T>) => {
      const db = role === "app" ? appSql : role === "identity" ? identitySql : platformSql;
      return run(db);
    },
}));

vi.mock("./kms/aws-kms-adapter.js", () => ({
  createAwsKmsPort: () => localKms,
}));

function buildEnv(): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: "18499",
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME,
      WEBHOOKS_HOSTNAME,
      OPS_HOSTNAME,
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: runtimeState.passwords.app,
      PGPASSWORD_IDENTITY: runtimeState.passwords.identity,
      PGPASSWORD_PLATFORM: runtimeState.passwords.platform,
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
      // Synthetic names so the files routes exist and answer 401 before any S3 call.
      SUPPORT_REQUESTS_ENABLED: "true",
      FILES_BUCKET: "synthetic-private-files",
      PUBLIC_FILES_BUCKET: "synthetic-public-files",
      PUBLIC_FILES_BASE_URL: "https://files.example.test",
      PUBLIC_FILES_DISTRIBUTION_ID: "ESYNTHETIC0001",
      ADMIN_ORIGIN,
      BILLING_SECRET_ARN:
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:staging-billing-123456",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("invalid synthetic env");
  }
  return read.env;
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;
  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

async function cleanIdentity(): Promise<void> {
  await directSql`delete from identity.second_factor_events`;
  await identitySql`delete from identity.backup_codes`;
  await identitySql`delete from identity.totp_credentials`;
  await identitySql`delete from identity.sessions`;
  await identitySql`delete from identity.passkey_credentials`;
  await identitySql`delete from identity.passkey_challenges`;
  await identitySql`delete from identity.otp_challenges`;
  await identitySql`delete from identity.users`;
  await identitySql`delete from identity.identity_keys`;
}

beforeAll(async () => {
  await applyProductMigrations(directSql);
});

afterAll(async () => {
  await cleanIdentity();
  await appSql.end({ timeout: 1 });
  await identitySql.end({ timeout: 1 });
  await platformSql.end({ timeout: 1 });
  await directSql.end({ timeout: 1 });
});

const PUBLIC_ROUTES = new Set<string>([
  "GET /health",
  "POST /v1/auth/email-otp/start",
  "POST /v1/auth/email-otp/verify",
  "POST /v1/auth/passkey/authenticate/options",
  "POST /v1/auth/passkey/authenticate/verify",
  "POST /v1/auth/session/refresh",
  // Authenticated by its one-time code, not a bearer token (ADR 0034).
  "POST /v1/auth/support-session/claim",
  "POST /v1/stripe/webhook",
  "POST /v1/webhooks/giving/stripe",
  "POST /v1/public/giving/checkouts",
  "GET /v1/public/giving/checkouts/{session_id}",
  "GET /v1/public/forms/schema",
  "POST /v1/public/forms/submissions",
  "POST /v1/public/forms/uploads",
  // Joining a parish on its website (spec 2026-12-27-membership): no sign-in.
  "GET /v1/public/memberships/plans",
  "POST /v1/public/memberships/join",
  "GET /v1/public/memberships/join/{session_id}",
  // Buying from the parish shop on its website (spec 2026-12-28-commerce): no sign-in.
  "GET /v1/public/shop/products",
  "GET /v1/public/shop/products/{id}",
  "POST /v1/public/shop/checkout",
  "GET /v1/public/shop/orders/{session_id}",
  "POST /v1/public/events/rsvps",
  // The App Registry's public directory: no sign-in, no personal data (spec 2026-12-16-app-registry).
  "GET /v1/apps/info",
  "GET /v1/apps/communities",
  "GET /api/v1/communities",
  // The two app link files on the directory host (ADR 0045): public identifiers, no session.
  "GET /.well-known/apple-app-site-association",
  "GET /.well-known/assetlinks.json",
  // The Parish Hub app's home reads: no sign-in, public content only (spec 2026-12-17-mobile-home).
  "GET /v1/public/app-home",
  "GET /v1/public/app-home/screen",
  // The parishioner's sign-in and register: a code or nothing, no bearer session (ADR 0039).
  "POST /v1/member/auth/start",
  "POST /v1/member/auth/verify",
  "POST /v1/member/register",
  // The compatibility router on community hosts (ADR 0041): public reads, a code or nothing, and
  // the legacy delete, which takes a member token and answers Laravel's own 401 body. The same
  // handlers as the /v1 member routes, whose token-kind refusals their own suites pin.
  "POST /api/mobile/auth/send-otp",
  "POST /api/v1/mobile/auth/send-otp",
  "POST /api/mobile/auth/verify-otp",
  "POST /api/v1/mobile/auth/verify-otp",
  "POST /api/mobile-app/register",
  "POST /api/v1/mobile-app/register",
  "DELETE /api/mobile/account",
  "DELETE /api/v1/mobile/account",
  "GET /api/mobile-app/events",
  "GET /api/v1/mobile-app/events",
  "GET /api/mobile-app/bulletins",
  "GET /api/v1/mobile-app/bulletins",
  "GET /api/mobile-app/notices",
  "GET /api/v1/mobile-app/notices",
  "GET /api/mobile-app/mass-timings",
  "GET /api/v1/mobile-app/mass-timings",
  "GET /api/mobile-app/articles",
  "GET /api/v1/mobile-app/articles",
  "GET /api/mobile-app/notifications",
  "GET /api/v1/mobile-app/notifications",
  "GET /api/mobile-app/settings",
  "GET /api/v1/mobile-app/settings",
  "GET /api/mobile-app/custom-card/{id}",
  "GET /api/v1/mobile-app/custom-card/{id}",
  "GET /api/community/info",
  "GET /api/v1/community/info",
  "GET /api/mobile-app/form/{id}",
  "GET /api/v1/mobile-app/form/{id}",
  "POST /api/forms/{slug}/submit",
  "POST /api/v1/forms/{slug}/submit",
  "POST /api/mobile-app/events/{id}/rsvp",
  "POST /api/v1/mobile-app/events/{id}/rsvp",
  "GET /api/mobile-app/rsvps",
  "GET /api/v1/mobile-app/rsvps",
  "GET /api/mobile-app/events/{id}/my-status",
  "GET /api/v1/mobile-app/events/{id}/my-status",
  "POST /api/mobile-app/certificate-request",
  "POST /api/v1/mobile-app/certificate-request",
  "GET /api/mobile-app/certificate-history",
  "GET /api/v1/mobile-app/certificate-history",
  "DELETE /api/mobile-app/certificate-requests/{id}",
  "DELETE /api/v1/mobile-app/certificate-requests/{id}",
  "GET /api/mobile-app/family-members",
  "GET /api/v1/mobile-app/family-members",
  "POST /api/mobile-app/family-members/add",
  "POST /api/v1/mobile-app/family-members/add",
  "DELETE /api/mobile-app/family-members/{id}",
  "DELETE /api/v1/mobile-app/family-members/{id}",
  // The parent's second step and own children (ADR 0045): a member token and the handlers' own
  // checks, pinned by my-children-routes.integration.test.ts.
  "GET /api/mobile-app/second-step",
  "GET /api/v1/mobile-app/second-step",
  "POST /api/mobile-app/second-step/set-up/options",
  "POST /api/v1/mobile-app/second-step/set-up/options",
  "POST /api/mobile-app/second-step/set-up",
  "POST /api/v1/mobile-app/second-step/set-up",
  "POST /api/mobile-app/second-step/confirm/options",
  "POST /api/v1/mobile-app/second-step/confirm/options",
  "POST /api/mobile-app/second-step/confirm",
  "POST /api/v1/mobile-app/second-step/confirm",
  "GET /api/mobile-app/my-children",
  "GET /api/v1/mobile-app/my-children",
  "DELETE /api/mobile-app/my-children/{id}",
  "DELETE /api/v1/mobile-app/my-children/{id}",
  // The guest RSVP and its check page: no sign-in, a Turnstile check instead (spec 2026-12-22-mobile-guest-rsvp).
  "GET /api/mobile-app/guest-check",
  "GET /api/v1/mobile-app/guest-check",
  "POST /api/mobile-app/events/{id}/guest-rsvp",
  "POST /api/v1/mobile-app/events/{id}/guest-rsvp",
  // The app's notification switch (spec 2026-12-24-push-and-inbox): no sign-in needed; a member
  // token only links the phone, pinned by notification-routes.integration.test.ts.
  "POST /api/mobile-app/phone-notifications",
  "POST /api/v1/mobile-app/phone-notifications",
  // The app's giving return pages (spec 2026-12-22-app-giving): no sign-in.
  "GET /v1/public/giving/app-done/{community}",
  "GET /v1/public/giving/app-cancelled/{community}",
  // The unsubscribe page and its one-click request (spec 2026-12-23-broadcast-messages): no
  // sign-in, the link's token says whose it is.
  "GET /v1/public/unsubscribe",
  "POST /v1/public/unsubscribe",
  "POST /v1/public/newsletter/sign-ups",
  "GET /v1/public/newsletter/confirm",
  "POST /v1/public/newsletter/confirm",
  // The app's campaign list, donation link, give page and checkout: no sign-in, and Turnstile
  // guards the checkout.
  "GET /api/mobile-app/campaigns",
  "GET /api/v1/mobile-app/campaigns",
  "POST /api/mobile-app/donation",
  "POST /api/v1/mobile-app/donation",
  "GET /api/mobile-app/give",
  "GET /api/v1/mobile-app/give",
  "POST /api/mobile-app/give/checkout",
  "POST /api/v1/mobile-app/give/checkout",
  // The donation history takes a member token, pinned by giving-routes.integration.test.ts.
  "GET /api/mobile-app/donation-history",
  "GET /api/v1/mobile-app/donation-history",
]);

const PRE_2FA_ROUTES = new Set<string>([
  "POST /v1/auth/second-factor/verify",
  "POST /v1/auth/second-factor/passkey/options",
  "POST /v1/auth/second-factor/passkey/verify",
  "POST /v1/auth/second-factor/setup-code",
  "POST /v1/auth/second-factor/totp/start",
  "POST /v1/auth/second-factor/totp/confirm",
  "POST /v1/auth/passkey/register/options",
  "POST /v1/auth/passkey/register/verify",
]);

const OPS_ROUTES = new Set<string>([
  "POST /v1/ops/entitlements/organisations/get",
  "POST /v1/ops/entitlements/plan/options",
  "POST /v1/ops/entitlements/add-ons/options",
  "POST /v1/ops/entitlements/exceptions/options",
  "POST /v1/ops/entitlements/allocations/options",
  "POST /v1/ops/admin-sessions/options",
  "POST /v1/ops/admin-sessions/start",
  "POST /v1/ops/admin-sessions/list",
  "POST /v1/ops/admin-sessions/end",
  "POST /v1/ops/entitlements/plan/set",
  "POST /v1/ops/entitlements/add-ons/set",
  "POST /v1/ops/entitlements/exceptions/grant",
  "POST /v1/ops/entitlements/exceptions/revoke",
  "POST /v1/ops/entitlements/allocations/set",
  "POST /v1/ops/entitlements/allocations/all",
  "POST /v1/ops/giving/receipt-default/get",
  "POST /v1/ops/giving/receipt-default/options",
  "POST /v1/ops/giving/receipt-default/set",
  "POST /v1/ops/giving/stripe-emails-off/options",
  "POST /v1/ops/giving/stripe-emails-off/confirm",
  "POST /v1/ops/enrolment/start",
  "POST /v1/ops/enrolment/verify",
  "POST /v1/ops/passkey/register/options",
  "POST /v1/ops/passkey/register/verify",
  "POST /v1/ops/passkey/authenticate/options",
  "POST /v1/ops/passkey/authenticate/verify",
  "POST /v1/ops/session/refresh",
  "POST /v1/ops/session/end",
  "POST /v1/ops/second-factor/reset/options",
  "POST /v1/ops/second-factor/reset",
  "POST /v1/ops/second-factor/setup-code/options",
  "POST /v1/ops/second-factor/setup-code",
  "POST /v1/ops/organisations/get",
  "POST /v1/ops/community-types/list",
  "POST /v1/ops/communities/create/options",
  "POST /v1/ops/communities/create",
  "POST /v1/ops/organisations/update",
  "POST /v1/ops/communities/update",
  "POST /v1/ops/communities/lifecycle/options",
  "POST /v1/ops/communities/suspend",
  "POST /v1/ops/communities/unsuspend",
  "POST /v1/ops/organisations/billing/reconcile",
  "POST /v1/ops/community-types/create",
  "POST /v1/ops/apps/list",
  "POST /v1/ops/apps/get",
  "POST /v1/ops/apps/create",
  "POST /v1/ops/apps/update",
  "POST /v1/ops/apps/listings/list",
  "POST /v1/ops/apps/listings/eligible",
  "POST /v1/ops/apps/listings/set",
  "POST /v1/ops/billing/options",
  "POST /v1/ops/billing/prices/list",
  "POST /v1/ops/billing/prices/tag",
  "POST /v1/ops/billing/prices/create",
  "POST /v1/ops/billing/prices/change",
  "POST /v1/ops/billing/prices/sync",
  "POST /v1/ops/billing/prices/sync/record",
  "POST /v1/ops/billing/settings/get",
  "POST /v1/ops/billing/settings/change",
  "POST /v1/ops/billing/organisations/get",
  "POST /v1/ops/billing/organisations/apply-tax-rate",
  "POST /v1/ops/billing/organisations/setup-fee-paid",
  "POST /v1/ops/billing/organisations/mode/set",
  "POST /v1/ops/billing/organisations/special-price/set",
  "POST /v1/ops/billing/organisations/special-price/cancel",
  "POST /v1/ops/billing/organisations/special-price/end",
  "POST /v1/ops/billing/organisations/setup-fee/override",
  "POST /v1/ops/billing/organisations/price-move/start",
  "POST /v1/ops/billing/organisations/price-move/cancel",
  "POST /v1/ops/billing/price-moves/preview",
  "POST /v1/ops/billing/price-moves/run",
  "POST /v1/ops/billing/price-moves/cancel-run",
  "POST /v1/ops/billing/price-moves/runs/list",
  "POST /v1/ops/support/requests/list",
  "POST /v1/ops/support/requests/counts",
  "POST /v1/ops/support/requests/find",
  "POST /v1/ops/support/requests/options",
  "POST /v1/ops/support/requests/open",
  "POST /v1/ops/support/requests/answer",
  "POST /v1/ops/support/requests/close",
  "POST /v1/ops/support/requests/remove-text",
  "POST /v1/ops/operators/options",
  "POST /v1/ops/operators/grant",
  "POST /v1/ops/operators/revoke",
  "POST /v1/ops/operators/roles",
  "POST /v1/ops/operators/enrolment-link",
  "POST /v1/ops/operators/recover",
  "POST /v1/ops/operators/list",
  "POST /v1/ops/operators/find",
  "POST /v1/ops/audit/events",
  "GET /v1/ops/me",
  "GET /v1/ops/directory",
]);

type RouteSpec = { hostname: string; body?: unknown };

const slug = "missing-community";
const SESSION_ROUTES = new Map<string, RouteSpec>([
  ["GET /v1/auth/second-factor", { hostname: AUTH_HOSTNAME }],
  ["POST /v1/auth/second-factor/fresh", { hostname: AUTH_HOSTNAME, body: { code: "123456" } }],
  ["POST /v1/auth/second-factor/fresh/passkey/options", { hostname: AUTH_HOSTNAME, body: {} }],
  [
    "POST /v1/auth/second-factor/fresh/passkey/verify",
    {
      hostname: AUTH_HOSTNAME,
      body: {
        credentialId: "YQ",
        clientDataJSON: "YQ",
        authenticatorData: "YQ",
        signature: "YQ",
      },
    },
  ],
  ["POST /v1/auth/second-factor/totp/remove", { hostname: AUTH_HOSTNAME, body: {} }],
  [
    "POST /v1/auth/second-factor/passkeys/remove",
    { hostname: AUTH_HOSTNAME, body: { passkeyId: ZERO_UUID } },
  ],
  ["POST /v1/auth/second-factor/backup-codes", { hostname: AUTH_HOSTNAME, body: {} }],
  [
    "POST /v1/billing/checkout",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, planKey: "starter" } },
  ],
  ["POST /v1/billing/portal", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/billing/status", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/billing/plans", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/invitations/accept",
    { hostname: API_HOSTNAME, body: { token: "sample-token", code: "sample-code" } },
  ],
  ["POST /v1/account/profile/read", { hostname: API_HOSTNAME, body: {} }],
  ["POST /v1/account/profile/update", { hostname: API_HOSTNAME, body: { name: "Ada" } }],
  [
    "POST /v1/account/email/start",
    { hostname: API_HOSTNAME, body: { newEmail: "next@example.test" } },
  ],
  ["POST /v1/account/email/confirm", { hostname: API_HOSTNAME, body: { code: "12345678" } }],
  ["POST /v1/account/email/cancel", { hostname: API_HOSTNAME, body: {} }],
  ["POST /v1/account/sessions/end-all", { hostname: API_HOSTNAME, body: {} }],
  ["POST /v1/access/grants/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/access/communities/list", { hostname: API_HOSTNAME, body: {} }],
  ["POST /v1/access/users/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/access/capabilities", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/access/second-factor/reset",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/users/setup-code",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/members/app-status",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/members/deactivate",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/members/reactivate",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/members/remove",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/members/app-passkey/reset",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  ["POST /v1/access/invitations/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/access/invitations/create",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, email: "invite@example.test", roleKey: "member" },
    },
  ],
  [
    "POST /v1/access/invitations/resend",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, invitationId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/invitations/revoke",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, invitationId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/grants",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID, roleKey: "member" } },
  ],
  [
    "POST /v1/access/grants/revoke",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, grantId: ZERO_UUID, scope: "community" },
    },
  ],
  [
    "POST /v1/access/custom-roles",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        key: "role_a",
        name: "Role A",
        description: "Role A description",
        permissions: [],
      },
    },
  ],
  [
    "POST /v1/access/custom-roles/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        customRoleId: ZERO_UUID,
        name: "Role A",
        description: "Role A description",
        permissions: ["people.view"],
      },
    },
  ],
  [
    "POST /v1/access/custom-roles/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, customRoleId: ZERO_UUID } },
  ],
  [
    "POST /v1/access/user-links",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, userId: ZERO_UUID, personId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/access/user-links/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, userId: ZERO_UUID } },
  ],
  ["POST /v1/people/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/people/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/people/summary",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, addedSince: "2026-01-01T00:00:00.000Z" },
    },
  ],
  [
    "POST /v1/people/activity",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/people/create",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, givenName: "Ada", familyName: "Lovelace" },
    },
  ],
  [
    "POST /v1/people/update",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, personId: ZERO_UUID, version: 1, givenName: "Ada" },
    },
  ],
  [
    "POST /v1/people/status",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, personId: ZERO_UUID, version: 1, status: "active" },
    },
  ],
  [
    "POST /v1/people/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/people/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/people/life-events/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/people/life-events/photos",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, eventId: ZERO_UUID } },
  ],
  [
    "POST /v1/people/life-events/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        personId: ZERO_UUID,
        title: "Parish record",
        type: "baptism",
        date: "2026-01-01",
      },
    },
  ],
  [
    "POST /v1/people/life-events/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        eventId: ZERO_UUID,
        version: 1,
        title: "Parish record",
        type: "baptism",
        date: "2026-01-01",
      },
    },
  ],
  [
    "POST /v1/people/life-events/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, eventId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/people/life-events/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, eventId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/people/minors/view",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, personId: ZERO_UUID, field: "name" },
    },
  ],
  [
    "POST /v1/people/minors/life-events/view",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, personId: ZERO_UUID, lifeEventId: ZERO_UUID, field: "place" },
    },
  ],
  ["POST /v1/households/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/households/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, householdId: ZERO_UUID } },
  ],
  [
    "POST /v1/households/create",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, label: "Lovelace" } },
  ],
  [
    "POST /v1/households/rename",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, version: 1, label: "Lovelace" },
    },
  ],
  [
    "POST /v1/households/members/move-adult",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, personId: ZERO_UUID, version: 1 },
    },
  ],
  [
    "POST /v1/households/members/add-minor",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        householdId: ZERO_UUID,
        givenName: "Child",
        familyName: "Lovelace",
        dateOfBirth: "2020-01-01",
        guardianId: ZERO_UUID,
      },
    },
  ],
  [
    "POST /v1/households/members/add-adult",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        householdId: ZERO_UUID,
        givenName: "Charles",
        familyName: "Babbage",
      },
    },
  ],
  [
    "POST /v1/households/guardians/link",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        householdId: ZERO_UUID,
        guardianId: ZERO_UUID,
        childId: ZERO_UUID,
      },
    },
  ],
  [
    "POST /v1/households/guardians/unlink",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, linkId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/households/status",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, version: 1, status: "active" },
    },
  ],
  [
    "POST /v1/households/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, householdId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/households/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, householdId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/households/emergency-contacts/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, householdId: ZERO_UUID } },
  ],
  [
    "POST /v1/households/emergency-contacts/save",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, version: 1, contacts: [] },
    },
  ],
  [
    "POST /v1/households/members/minor/update",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, personId: ZERO_UUID, version: 1, givenName: "Child" },
    },
  ],
  [
    "POST /v1/households/members/minor/move",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        personId: ZERO_UUID,
        version: 1,
        targetHouseholdId: ZERO_UUID,
        guardianId: ZERO_UUID,
      },
    },
  ],
  [
    "POST /v1/households/members/minor/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/households/members/minor/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID, version: 1 } },
  ],
  [
    "POST /v1/people/groups",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, personId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/people/family",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/groups/list",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug },
    },
  ],
  [
    "POST /v1/groups/read",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/groups/members/list",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/groups/export",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/groups/create",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, name: "Parish Choir", kind: "group" },
    },
  ],
  [
    "POST /v1/groups/update",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID, updatedAt: "2026-12-07T00:00:00.000Z" },
    },
  ],
  [
    "POST /v1/groups/archive",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/groups/restore",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/groups/members/add",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID, personIds: [ZERO_UUID] },
    },
  ],
  [
    "POST /v1/groups/members/remove",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID, personId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/groups/members/role",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, groupId: ZERO_UUID, personId: ZERO_UUID, role: "leader" },
    },
  ],
  ["POST /v1/giving/campaigns/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/campaigns/get",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/giving/campaigns/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        title: "Appeal",
        description: "Synthetic",
        status: "active",
        goalCents: null,
        startDate: null,
        endDate: null,
        presetAmountsCents: [2500],
        allowRecurring: false,
        showGoal: true,
        showRaised: false,
        splits: [{ name: "Tiles" }],
      },
    },
  ],
  [
    "POST /v1/giving/campaigns/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        id: ZERO_UUID,
        expectedUpdatedAt: "2026-12-14T00:00:00.000Z",
        title: "Appeal",
        description: "Synthetic",
        status: "active",
        goalCents: null,
        startDate: null,
        endDate: null,
        presetAmountsCents: [2500],
        allowRecurring: false,
        showGoal: true,
        showRaised: false,
        splits: [{ name: "Tiles" }],
      },
    },
  ],
  [
    "POST /v1/giving/campaigns/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/giving/donations/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/donations/get",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/giving/donations/refund",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID, amountCents: 100 } },
  ],
  [
    "POST /v1/giving/donations/resend-receipt",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/giving/donations/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, ids: [ZERO_UUID] } },
  ],
  ["POST /v1/giving/donations/export", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/recurring/cancel",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, recurringId: ZERO_UUID } },
  ],
  ["POST /v1/giving/finance/get", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/giving/finance/week", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/donations/add",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        id: ZERO_UUID,
        campaignId: ZERO_UUID,
        amountCents: 100,
        method: "cash",
        receivedOn: "2026-01-01",
        donor: { kind: "none" },
        anonymous: false,
        note: null,
        emailReceipt: false,
        confirmDuplicate: false,
      },
    },
  ],
  [
    "POST /v1/giving/donations/link",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID, personId: null } },
  ],
  [
    "POST /v1/giving/donations/receipt-print",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/giving/contact",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/giving/statement/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, donationId: ZERO_UUID } },
  ],
  [
    "POST /v1/giving/statement/send",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, donationId: ZERO_UUID, financialYear: 2026 },
    },
  ],
  ["POST /v1/giving/statements/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/statements/start",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, financialYear: 2026, includeChanged: false },
    },
  ],
  ["POST /v1/giving/statements/stop", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/statements/settle",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        financialYear: 2026,
        donationId: ZERO_UUID,
        action: "mark_sent",
      },
    },
  ],
  [
    "POST /v1/giving/statements/print",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, financialYear: 2026 } },
  ],
  ["POST /v1/giving/settings/get", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/giving/settings/save",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        legalName: "Parish",
        abn: null,
        isDgr: false,
        receiptPrefix: "R",
        useDefaultWording: true,
        wording: null,
      },
    },
  ],
  [
    "POST /v1/giving/settings/onboarding-link",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/giving/settings/dashboard-link",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/giving/settings/refresh-status",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/engagement/service-times/get",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/engagement/service-times/save",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, html: "<p>9am</p>", version: 0 } },
  ],
  ["POST /v1/engagement/bulletins/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/engagement/bulletins/recent",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/engagement/bulletins/get",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/view",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/open",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/download",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/save",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        title: "T",
        kind: "text",
        html: "<p>x</p>",
        status: "draft",
        timeZone: "Australia/Sydney",
      },
    },
  ],
  [
    "POST /v1/engagement/bulletins/set-status",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, status: "draft", timeZone: "Australia/Sydney" },
    },
  ],
  ["POST /v1/community-info/get", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/community-info/save",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        version: null,
        siteTitle: "T",
        siteDescription: null,
        denomination: null,
        missionStatement: null,
        description: null,
        physicalAddress: null,
        mailingAddress: null,
        phone: null,
        emergencyPhone: null,
        fax: null,
        generalEmail: null,
        website: null,
        timeZone: "Australia/Sydney",
        logoFileId: null,
      },
    },
  ],
  // A member session's own route: a second_factor or a support token is refused with a bare 401.
  [
    "POST /v1/member/account/delete",
    { hostname: API_HOSTNAME, body: { community: "00000000-0000-4000-8000-000000000001" } },
  ],
  ["POST /v1/mobile-home/get", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/mobile-home/save",
    {
      hostname: API_HOSTNAME,
      body: {
        tab: "navigation",
        communitySlug: slug,
        version: null,
        navigation: [],
      },
    },
  ],
  ["POST /v1/mobile-home/posts/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/mobile-home/posts/create",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, title: "T", text: "X", pictureFileId: null },
    },
  ],
  [
    "POST /v1/mobile-home/posts/update",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, title: "T", text: "X", pictureFileId: null },
    },
  ],
  [
    "POST /v1/mobile-home/posts/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/duplicate",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, ids: [ZERO_UUID] } },
  ],
  [
    "POST /v1/engagement/bulletins/deleted/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/engagement/bulletins/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/bulletins/delete-now",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/engagement/notices/recent", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/engagement/notices/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, timeZone: "Australia/Sydney" } },
  ],
  [
    "POST /v1/engagement/notices/get",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/notices/view",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/notices/export",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, timeZone: "Australia/Sydney" } },
  ],
  [
    "POST /v1/engagement/notices/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        title: "T",
        html: "<p>x</p>",
        category: "general",
        priority: "medium",
        publishDate: "2026-12-12",
        isActive: true,
        timeZone: "Australia/Sydney",
      },
    },
  ],
  [
    "POST /v1/engagement/notices/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        id: ZERO_UUID,
        expectedUpdatedAt: "2026-12-12T00:00:00.000Z",
        title: "T",
        html: "<p>x</p>",
        category: "general",
        priority: "medium",
        publishDate: "2026-12-12",
        isActive: true,
        timeZone: "Australia/Sydney",
      },
    },
  ],
  [
    "POST /v1/engagement/notices/duplicate",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/notices/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, ids: [ZERO_UUID] } },
  ],
  [
    "POST /v1/engagement/notices/deleted/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/engagement/notices/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/notices/delete-now",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/notices/approve",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        timeZone: "Australia/Sydney",
        id: ZERO_UUID,
        expectedUpdatedAt: "2026-12-12T00:00:00.000Z",
      },
    },
  ],
  [
    "POST /v1/engagement/notices/reject",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        timeZone: "Australia/Sydney",
        id: ZERO_UUID,
        expectedUpdatedAt: "2026-12-12T00:00:00.000Z",
      },
    },
  ],
  [
    "POST /v1/engagement/notices/pin",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/notices/unpin",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/newsletter/contact-status",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, personId: ZERO_UUID } },
  ],
  ["POST /v1/broadcasts/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/broadcasts/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/broadcasts/audience-count", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/broadcasts/month-count", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/announcements/audience-count",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, audience: "everyone" } },
  ],
  [
    "POST /v1/broadcasts/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        clientKey: ZERO_UUID,
        subject: "Synthetic",
        body: "Synthetic",
        schedule: null,
      },
    },
  ],
  [
    "POST /v1/broadcasts/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/events/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, timeZone: "Australia/Sydney" } },
  ],
  ["POST /v1/engagement/events/recent", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/engagement/events/get",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/events/view",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/events/export",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, timeZone: "Australia/Sydney" } },
  ],
  [
    "POST /v1/engagement/events/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        timeZone: "Australia/Sydney",
        title: "T",
        action: "draft",
      },
    },
  ],
  [
    "POST /v1/engagement/events/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        timeZone: "Australia/Sydney",
        id: ZERO_UUID,
        expectedUpdatedAt: "2026-12-12T00:00:00.000Z",
        title: "T",
        action: "draft",
      },
    },
  ],
  [
    "POST /v1/engagement/events/unpublish",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        timeZone: "Australia/Sydney",
        id: ZERO_UUID,
        expectedUpdatedAt: "2026-12-12T00:00:00.000Z",
      },
    },
  ],
  [
    "POST /v1/engagement/events/duplicate",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", id: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/events/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/events/deleted/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/engagement/events/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/events/delete-now",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/forms/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/forms/get",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, formId: ZERO_UUID } },
  ],
  ["POST /v1/forms/create", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/forms/save-draft",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, formId: ZERO_UUID } },
  ],
  [
    "POST /v1/forms/publish",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, formId: ZERO_UUID } },
  ],
  [
    "POST /v1/forms/set-status",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, formId: ZERO_UUID } },
  ],
  [
    "POST /v1/forms/duplicate",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, formId: ZERO_UUID } },
  ],
  [
    "POST /v1/forms/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, formId: ZERO_UUID } },
  ],
  ["POST /v1/forms/deleted/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/forms/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/forms/delete-now",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/forms/recipient-candidates",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  ["POST /v1/forms/origins/get", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/forms/origins/save", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/forms/install-ready-made", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/enquiries/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/enquiries/summary", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  ["POST /v1/enquiries/recent", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/enquiries/get",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, submissionId: ZERO_UUID } },
  ],
  ["POST /v1/enquiries/export", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/enquiries/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, submissionId: ZERO_UUID } },
  ],
  [
    "POST /v1/enquiries/attachment/open",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, submissionId: ZERO_UUID, fieldKey: ZERO_UUID },
    },
  ],
  [
    "POST /v1/enquiries/child-field/view",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, submissionId: ZERO_UUID, fieldKey: ZERO_UUID },
    },
  ],
  [
    "POST /v1/enquiries/child-attachment/open",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, submissionId: ZERO_UUID, fieldKey: ZERO_UUID },
    },
  ],
  ["POST /v1/certifications/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/certifications/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/certifications/status",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, status: "PROCESSING", estimatedDays: 5 },
    },
  ],
  [
    "POST /v1/certifications/attach",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, fileId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/certifications/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/certifications/open",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/certifications/child-field/view",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, field: "person" },
    },
  ],
  [
    "POST /v1/pastoral-notes/list",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/pastoral-notes/create",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, body: "A visit.", noChildDetails: true },
    },
  ],
  [
    "POST /v1/pastoral-notes/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        householdId: ZERO_UUID,
        noteId: ZERO_UUID,
        version: 1,
        body: "A visit.",
        noChildDetails: true,
      },
    },
  ],
  [
    "POST /v1/pastoral-notes/delete",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, householdId: ZERO_UUID, noteId: ZERO_UUID },
    },
  ],
  ["POST /v1/records/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/records/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/records/create",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, title: "Lease", dueDate: "2027-06-01", autoRenewal: false },
    },
  ],
  [
    "POST /v1/records/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        id: ZERO_UUID,
        version: 1,
        title: "Lease",
        dueDate: "2027-06-01",
        autoRenewal: false,
        state: "open",
      },
    },
  ],
  [
    "POST /v1/records/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/records/deleted/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/records/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/records/delete-now",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/records/documents/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/records/documents/add",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        recordId: ZERO_UUID,
        files: [{ fileId: ZERO_UUID, name: "a.pdf" }],
        noChildDetails: true,
      },
    },
  ],
  [
    "POST /v1/records/documents/open",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/records/documents/remove",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/volunteers/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/volunteers/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/volunteers/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        birthDate: "1990-05-01",
        ministryAreas: ["hospitality"],
        roleTitle: "Morning tea",
        worksWithChildren: false,
        fullName: "Alex Sample",
        email: "alex@example.com",
      },
    },
  ],
  [
    "POST /v1/volunteers/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        birthDate: "1990-05-01",
        ministryAreas: ["hospitality"],
        roleTitle: "Morning tea",
        worksWithChildren: false,
        id: ZERO_UUID,
        version: 1,
      },
    },
  ],
  [
    "POST /v1/volunteers/status",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID, status: "rejected" } },
  ],
  [
    "POST /v1/volunteers/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/volunteers/deleted/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/volunteers/restore",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/volunteers/delete-now",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/volunteers/identity-checked",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID, checked: true } },
  ],
  [
    "POST /v1/volunteers/checks/add",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        volunteerId: ZERO_UUID,
        kind: "police",
        result: "cleared",
        checkedOn: "2026-01-01",
        confirmed: true,
      },
    },
  ],
  [
    "POST /v1/volunteers/checks/remove",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/volunteers/checks/number",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/volunteers/documents/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/volunteers/documents/add",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        volunteerId: ZERO_UUID,
        files: [{ fileId: ZERO_UUID, name: "a.pdf" }],
        noChildDetails: true,
      },
    },
  ],
  [
    "POST /v1/volunteers/documents/open",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/volunteers/documents/remove",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/shop/products/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/shop/products/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/shop/products/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        name: "Candle",
        priceCents: 1500,
        featured: false,
        gstFree: false,
        status: "active",
      },
    },
  ],
  [
    "POST /v1/shop/products/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        id: ZERO_UUID,
        version: 1,
        name: "Candle",
        priceCents: 1500,
        featured: false,
        gstFree: false,
        status: "active",
      },
    },
  ],
  [
    "POST /v1/shop/products/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/shop/categories/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/shop/categories/create",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, name: "Books", colour: "blue" } },
  ],
  [
    "POST /v1/shop/categories/update",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, version: 1, name: "Books", colour: "blue" },
    },
  ],
  [
    "POST /v1/shop/categories/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/shop/settings/read", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/shop/settings/save",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, pickupText: null, pricesIncludeGst: false },
    },
  ],
  ["POST /v1/shop/orders/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/shop/orders/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/shop/orders/status",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, version: 1, status: "ready", emailBuyer: true },
    },
  ],
  [
    "POST /v1/shop/orders/refund",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/shop/orders/accept",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/shop/orders/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/shop/orders/resend-receipt",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/shop/orders/alert/read", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/shop/orders/alert/save",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, on: true } },
  ],
  ["POST /v1/memberships/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/memberships/read",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/memberships/quote",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, kind: "join", planId: ZERO_UUID, startsOn: "2026-01-01" },
    },
  ],
  [
    "POST /v1/memberships/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        personId: ZERO_UUID,
        planId: ZERO_UUID,
        startsOn: "2026-01-01",
        status: "active",
      },
    },
  ],
  [
    "POST /v1/memberships/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        id: ZERO_UUID,
        version: 1,
        planId: ZERO_UUID,
        startsOn: "2026-01-01",
        notes: null,
        emailsEnabled: true,
      },
    },
  ],
  [
    "POST /v1/memberships/renew",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, id: ZERO_UUID, version: 1, planId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/memberships/status",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID, status: "inactive" } },
  ],
  [
    "POST /v1/memberships/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/memberships/plans/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/memberships/plans/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        name: "Family",
        type: "annual",
        priceCents: 12000,
        partYearPrice: false,
        status: "published",
      },
    },
  ],
  [
    "POST /v1/memberships/plans/update",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        name: "Family",
        type: "annual",
        priceCents: 12000,
        partYearPrice: false,
        status: "published",
        id: ZERO_UUID,
        version: 1,
      },
    },
  ],
  [
    "POST /v1/memberships/plans/delete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  ["POST /v1/memberships/emails/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/memberships/emails/remove",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, ids: [ZERO_UUID] } },
  ],
  [
    "POST /v1/memberships/templates/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/memberships/templates/save",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, kind: "welcome", enabled: true, subject: "S", body: "B" },
    },
  ],
  [
    "POST /v1/memberships/templates/test",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, kind: "welcome" } },
  ],
  [
    "POST /v1/memberships/attention/list",
    { hostname: API_HOSTNAME, body: { communitySlug: slug } },
  ],
  [
    "POST /v1/memberships/attention/resolve",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID, personId: ZERO_UUID } },
  ],
  [
    "POST /v1/memberships/attention/remove",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/memberships/payments/refund",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/memberships/payments/cancel-repeat",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/memberships/settings/save",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, pricesIncludeGst: false } },
  ],
  [
    "POST /v1/memberships/payments/resend-receipt",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, id: ZERO_UUID } },
  ],
  [
    "POST /v1/engagement/events/rsvps/list",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", eventId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/events/rsvps/export",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, timeZone: "Australia/Sydney", eventId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/engagement/events/rsvps/add",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        eventId: ZERO_UUID,
        personId: ZERO_UUID,
        status: "attending",
      },
    },
  ],
  [
    "POST /v1/engagement/events/rsvps/delete",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, eventId: ZERO_UUID, rsvpId: ZERO_UUID },
    },
  ],
  [
    "POST /v1/files/uploads",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 1,
      },
    },
  ],
  [
    "POST /v1/files/uploads/complete",
    { hostname: API_HOSTNAME, body: { communitySlug: slug, uploadId: ZERO_UUID } },
  ],
  ["POST /v1/entitlements/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/entitlements/toggle",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, key: "people.directory", enabled: true },
    },
  ],
  [
    "POST /v1/support/requests/create",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        category: "question",
        subject: "A question",
        message: "A question about the gate.",
        confirmedNoPersonalDetails: true,
      },
    },
  ],
  ["POST /v1/support/requests/list", { hostname: API_HOSTNAME, body: { communitySlug: slug } }],
  [
    "POST /v1/support/requests/get",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, requestId: "00000000-0000-4000-8000-0000000000a1" },
    },
  ],
  [
    "POST /v1/support/requests/reply",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        requestId: "00000000-0000-4000-8000-0000000000a1",
        message: "A follow-up about the gate.",
        confirmedNoPersonalDetails: true,
      },
    },
  ],
  [
    "POST /v1/support/requests/close",
    {
      hostname: API_HOSTNAME,
      body: { communitySlug: slug, requestId: "00000000-0000-4000-8000-0000000000a1" },
    },
  ],
  [
    "POST /v1/support/requests/remove-text",
    {
      hostname: API_HOSTNAME,
      body: {
        communitySlug: slug,
        requestId: "00000000-0000-4000-8000-0000000000a1",
        target: { kind: "subject" },
      },
    },
  ],
]);

describe("second-factor route gate", () => {
  it("pin 45: the admin reset route is a production route and is listed in SESSION_ROUTES", () => {
    const key = "POST /v1/access/second-factor/reset";
    const routes = productionRoutes(buildEnv(), pem);

    expect(routes.some((route) => `${route.method} ${route.pattern}` === key)).toBe(true);
    expect(SESSION_ROUTES.has(key)).toBe(true);
  });

  it("every session route refuses a second_factor token (walks productionRoutes; a route on no list fails)", async () => {
    const now = new Date();
    const mail = new MemoryMail();
    const routes = productionRoutes(buildEnv(), pem);

    await cleanIdentity();
    const email = `gate-sf-${newId()}@example.test`;
    await startEmailOtp(identitySql, localKms, KEY_ARN, mail, { email, now });
    const firstPre = await verifyEmailOtp(identitySql, localKms, KEY_ARN, {
      email,
      code: mail.last?.code ?? "",
      now,
    });
    expect(firstPre).not.toBeNull();
    const started = await startTotpSetup(identitySql, localKms, KEY_ARN, {
      accessToken: firstPre!.accessToken,
      now,
      adminRpId: "admin.au.example.test",
    });
    expect(started.outcome).toBe("started");
    if (started.outcome === "started") {
      await confirmTotpSetup(
        identitySql,
        localKms,
        KEY_ARN,
        {
          accessToken: firstPre!.accessToken,
          now,
          code: totpCodeAt(started.secret, now),
          adminRpId: "admin.au.example.test",
        },
        { notice: rejectingSecondFactorNotice },
      );
    }
    const sf = await createSession(identitySql, localKms, KEY_ARN, {
      userId: firstPre!.userId,
      now,
      kind: "second_factor",
    });

    const seenKeys = new Set<string>();
    for (const route of routes) {
      const key = `${route.method} ${route.pattern}`;
      seenKeys.add(key);

      if (PUBLIC_ROUTES.has(key) || PRE_2FA_ROUTES.has(key) || OPS_ROUTES.has(key)) {
        continue;
      }
      if (key === "POST /v1/auth/session/end") {
        continue;
      }

      const spec = SESSION_ROUTES.get(key);
      expect(spec, `unclassified production route ${key}`).toBeDefined();
      if (spec === undefined) {
        continue;
      }

      const headers = new Headers({
        "x-community-hub-hostname": spec.hostname,
        authorization: `Bearer ${sf!.accessToken}`,
      });
      const init: RequestInit = { method: route.method, headers };
      if (route.method !== "GET") {
        headers.set("content-type", "application/json");
        init.body = JSON.stringify(spec.body ?? {});
      }

      const response = await withRequest({ requestId: REQUEST_ID }, () =>
        Promise.resolve(
          route.handle(new Request(`http://127.0.0.1${route.pattern}`, init), {
            billing: route.billing,
            pattern: route.pattern,
          }),
        ),
      );
      expect(response.status, `expected 401 for ${key} with second_factor token`).toBe(401);
      expect(await response.text(), `expected empty body for ${key}`).toBe("");
    }

    for (const expectedKey of SESSION_ROUTES.keys()) {
      expect(seenKeys.has(expectedKey), `missing expected session route ${expectedKey}`).toBe(true);
    }

    // Check session/end accepts second_factor and returns 204
    const endRoute = routes.find((r) => `${r.method} ${r.pattern}` === "POST /v1/auth/session/end");
    expect(endRoute).toBeDefined();
    const endRes = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        endRoute!.handle(
          new Request("http://127.0.0.1/v1/auth/session/end", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": AUTH_HOSTNAME,
              authorization: `Bearer ${sf!.accessToken}`,
            },
            body: JSON.stringify({}),
          }),
          { billing: endRoute!.billing, pattern: endRoute!.pattern },
        ),
      ),
    );
    expect(endRes.status).toBe(204);
  });

  it("every route outside SUPPORT_SESSION_ROUTES refuses a support token (walks productionRoutes; a route on no list fails)", async () => {
    const now = new Date();
    const mail = new MemoryMail();
    const routes = productionRoutes(buildEnv(), pem);

    await cleanIdentity();
    const email = `gate-support-${newId()}@example.test`;
    await startEmailOtp(identitySql, localKms, KEY_ARN, mail, { email, now });
    const pre = await verifyEmailOtp(identitySql, localKms, KEY_ARN, {
      email,
      code: mail.last?.code ?? "",
      now,
    });
    expect(pre).not.toBeNull();
    const userId = pre!.userId;
    await directSql`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(now.getTime() - 7_200_000).toISOString()}::timestamptz, ${new Date(now.getTime() - 3_600_000).toISOString()}::timestamptz,
        ${new Date(now.getTime() - 3_600_000).toISOString()}::timestamptz, ${null}
      )
    `;
    await createSession(identitySql, localKms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * 3_600_000),
    });
    const fam = await directSql<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' limit 1
    `;
    try {
      const started = await startSupportSession(identitySql, localKms, KEY_ARN, {
        operatorFamily: fam[0]!.refresh_family,
        operatorUserId: userId,
        orgId: newId(),
        communityId: newId(),
        now,
      });
      const claimed = await claimSupportHandoff(identitySql, localKms, KEY_ARN, {
        code: started.handoffCode,
        now,
      });
      expect(claimed).not.toBeNull();

      const seenKeys = new Set<string>();
      for (const route of routes) {
        const key = `${route.method} ${route.pattern}`;
        seenKeys.add(key);
        if (PUBLIC_ROUTES.has(key) || PRE_2FA_ROUTES.has(key) || OPS_ROUTES.has(key)) {
          continue;
        }
        if (SUPPORT_SESSION_ROUTES.has(key)) {
          continue;
        }
        const spec = SESSION_ROUTES.get(key);
        expect(spec, `unclassified production route ${key}`).toBeDefined();
        if (spec === undefined) {
          continue;
        }
        const headers = new Headers({
          "x-community-hub-hostname": spec.hostname,
          authorization: `Bearer ${claimed!.accessToken}`,
        });
        const init: RequestInit = { method: route.method, headers };
        if (route.method !== "GET") {
          headers.set("content-type", "application/json");
          init.body = JSON.stringify(spec.body ?? {});
        }
        const response = await withRequest({ requestId: REQUEST_ID }, () =>
          Promise.resolve(
            route.handle(new Request(`http://127.0.0.1${route.pattern}`, init), {
              billing: route.billing,
              pattern: route.pattern,
            }),
          ),
        );
        expect(response.status, `expected 401 for ${key} with a support token`).toBe(401);
        expect(await response.text(), `expected empty body for ${key}`).toBe("");
      }
      for (const expectedKey of SESSION_ROUTES.keys()) {
        expect(seenKeys.has(expectedKey), `missing expected session route ${expectedKey}`).toBe(
          true,
        );
      }
      for (const listed of SUPPORT_SESSION_ROUTES) {
        expect(seenKeys.has(listed), `${listed} is on the list but is not a route`).toBe(true);
      }
    } finally {
      await directSql`delete from identity.support_handoffs`;
      await directSql`delete from identity.operator_grants where user_id = ${userId}::uuid`;
    }
  });

  it("a tenant session with no factor is refused", async () => {
    const now = new Date();
    const mail = new MemoryMail();
    const routes = productionRoutes(buildEnv(), pem);

    await cleanIdentity();
    const email = `gate-nofactor-${newId()}@example.test`;
    await startEmailOtp(identitySql, localKms, KEY_ARN, mail, { email, now });
    const pre = await verifyEmailOtp(identitySql, localKms, KEY_ARN, {
      email,
      code: mail.last?.code ?? "",
      now,
    });
    expect(pre).not.toBeNull();

    // A tenant row with no factor is what an image from before the second factor left behind. The
    // service no longer mints one, so the test clears the factor of a normal session.
    const factorless = await createSessionWithoutRecord(identitySql, localKms, KEY_ARN, {
      userId: pre!.userId,
      now,
      kind: "tenant",
      factor: "otp_totp",
    });
    const factorlessHash = await sessionAccessHash(
      identitySql,
      localKms,
      KEY_ARN,
      factorless.accessToken,
    );
    await identitySql`update identity.sessions set factor = null where access_hash = ${factorlessHash}`;

    const listGrants = routes.find(
      (r) => `${r.method} ${r.pattern}` === "POST /v1/access/grants/list",
    );
    expect(listGrants).toBeDefined();
    const resGrants = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        listGrants!.handle(
          new Request("http://127.0.0.1/v1/access/grants/list", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": API_HOSTNAME,
              authorization: `Bearer ${factorless.accessToken}`,
            },
            body: JSON.stringify({ communitySlug: slug }),
          }),
          { billing: listGrants!.billing, pattern: listGrants!.pattern },
        ),
      ),
    );
    expect(resGrants.status).toBe(401);
    expect(await resGrants.text()).toBe("");

    const securityList = routes.find(
      (r) => `${r.method} ${r.pattern}` === "GET /v1/auth/second-factor",
    );
    expect(securityList).toBeDefined();
    const resSec = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        securityList!.handle(
          new Request("http://127.0.0.1/v1/auth/second-factor", {
            method: "GET",
            headers: {
              "x-community-hub-hostname": AUTH_HOSTNAME,
              authorization: `Bearer ${factorless.accessToken}`,
            },
          }),
          { billing: securityList!.billing, pattern: securityList!.pattern },
        ),
      ),
    );
    expect(resSec.status).toBe(401);
    expect(await resSec.text()).toBe("");
  });
});

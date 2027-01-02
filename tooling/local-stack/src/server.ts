import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { KmsPort } from "@community-hub/crypto";
import {
  applyProductMigrations,
  createAppSql,
  createDirectSql,
  createIdentitySql,
  createPlatformSql,
  runBootstrap,
  setLoginPasswords,
} from "@community-hub/db";
import {
  bindServices,
  buildRoutes,
  loadOpsStatic,
  startServer,
  type BoundServices,
  type ServiceEnv,
  type ServiceOverrides,
} from "@community-hub/api/local-seams";
import { givingJarProvider } from "@community-hub/payments";

import { startBucketStandIn, type BucketStandIn } from "./bucket-stand-in.js";
import { allocateNewCommunity } from "@community-hub/entitlements";
import {
  findOrganisationBySlug,
  getOrganisation,
  resolveOrCreateCommunity,
} from "@community-hub/tenancy";

import { LOCAL_PROOF_ZONE, LOCALHOST_NAME, type RehearsalCerts } from "./certs.js";
import { assertPortFree, type LocalPostgres } from "./compose.js";
import { LocalStackError } from "./errors.js";
import { createInMemoryKms } from "./kms.js";
import { createMailSink, type MailSink } from "./mail-sink.js";
import { PROXY_PORT, startProxy, type ProxyRoute, type RunningProxy } from "./proxy.js";
import { createFakeGiving, type FakeGiving } from "./giving-fake.js";
import { createFakeStripe, type FakeStripe } from "./stripe-fake.js";

export type LocalHostnames = {
  api: string;
  auth: string;
  webhooks: string;
  ops: string;
  admin: string;
  checkout: string;
  /** The GivingJar stand-in's pages. */
  giving: string;
};

export const LOCAL_HOSTNAMES: LocalHostnames = {
  api: "api.localhost",
  auth: "auth.localhost",
  webhooks: "webhooks.localhost",
  ops: "ops.localhost",
  admin: "admin.localhost",
  checkout: "checkout.localhost",
  giving: "giving.localhost",
};

/** The one place the local stack serves its API. Never anything but loopback. */
export const API_BIND_HOST = "127.0.0.1";

export { LOCAL_PROOF_ZONE };

/** The proof inbox domain the staging-only proof path wants. Local mail never leaves the sink. */
export const LOCAL_PROOF_INBOX_DOMAIN = `inbox.${LOCAL_PROOF_ZONE}`;

// None of these is read: the secret reader, the KMS and Stripe are all replaced. They only have the
// shape the API's settings expect, with an account number that cannot belong to anyone.
const ACCOUNT = "000000000000";
const KEY_ARN = `arn:aws:kms:ap-southeast-2:${ACCOUNT}:key/mrk-${"0".repeat(32)}`;
const secretArn = (name: string, suffix: string) =>
  `arn:aws:secretsmanager:ap-southeast-2:${ACCOUNT}:secret:local-rehearsal-${name}-${suffix}`;
const APP_SECRET_ARN = secretArn("app", "AbCdEf");
const IDENTITY_SECRET_ARN = secretArn("identity", "AbCdEf");
const PLATFORM_SECRET_ARN = secretArn("platform", "AbCdEf");
const BILLING_SECRET_ARN = secretArn("billing", "AbCdEf");
const GIVING_SECRET_ARN = secretArn("giving", "AbCdEf");

const secret = () => randomBytes(18).toString("base64url");

export type RolePasswords = { app: string; identity: string; platform: string };
export type Role = keyof RolePasswords;

type RoleSql = {
  app: ReturnType<typeof createAppSql>;
  identity: ReturnType<typeof createIdentitySql>;
  platform: ReturnType<typeof createPlatformSql>;
};

export type LocalEnvOptions = {
  hostnames?: Partial<LocalHostnames>;
  postgresPort: number;
  database: string;
  passwords: RolePasswords;
};

/**
 * Refuses any name that is not `.localhost`. The local stack holds an in-memory KMS and mails
 * nothing, so it must never answer for a real hostname.
 */
export function assertLocalHostnames(names: LocalHostnames): void {
  for (const [role, name] of Object.entries(names)) {
    if (!LOCALHOST_NAME.test(name)) {
      throw new LocalStackError(
        "hostname",
        `the local stack serves .localhost names only, not ${JSON.stringify(name)} for ${role}`,
      );
    }
  }
}

/**
 * The API's settings for a local rehearsal, built directly (the production reader insists on the
 * RDS certificate bundle). Staging, so the proof path is allowed; the database is the rehearsal
 * Postgres at `localhost`, whose certificate names `localhost` and which the connection verifies
 * against the rehearsal CA.
 */
export function buildLocalEnv(options: LocalEnvOptions): {
  env: ServiceEnv;
  hostnames: LocalHostnames;
} {
  const hostnames = { ...LOCAL_HOSTNAMES, ...options.hostnames };
  assertLocalHostnames(hostnames);
  const env: ServiceEnv = {
    PORT: 0,
    PGPORT: options.postgresPort,
    AWS_REGION: "ap-southeast-2",
    NODE_ENV: "test",
    COMMUNITY_HUB_ENVIRONMENT: "staging",
    API_HOSTNAME: hostnames.api,
    AUTH_HOSTNAME: hostnames.auth,
    WEBHOOKS_HOSTNAME: hostnames.webhooks,
    OPS_HOSTNAME: hostnames.ops,
    // Parish addresses, `{slug}.` this zone, as on staging.
    COMMUNITY_HOST_ZONE: LOCAL_PROOF_ZONE,
    PGHOST: "localhost",
    PGDATABASE: options.database,
    PGUSER_APP: "app",
    PGUSER_IDENTITY: "identity",
    PGUSER_PLATFORM: "platform",
    PGPASSWORD_APP: options.passwords.app,
    PGPASSWORD_IDENTITY: options.passwords.identity,
    PGPASSWORD_PLATFORM: options.passwords.platform,
    ENVELOPE_KEY_ARN: KEY_ARN,
    APP_SECRET_ARN,
    IDENTITY_SECRET_ARN,
    PLATFORM_SECRET_ARN,
    // Billing and invitations only get their admin origin when a billing secret ARN is set.
    BILLING_SECRET_ARN,
    GIVING_SECRET_ARN,
    ADMIN_ORIGIN: `https://${hostnames.admin}`,
    PROOF_INBOX_DOMAIN: LOCAL_PROOF_INBOX_DOMAIN,
    // Help & Support is on locally, as on staging; production stays off until the proof.
    SUPPORT_REQUESTS_ENABLED: true,
    // The public routes fail closed without these. The values exist only for this run and are
    // never written anywhere; the fake verifier below never contacts Cloudflare.
    TURNSTILE_SECRET: `local-${randomBytes(16).toString("hex")}`,
    // Cloudflare's published test site key, as on staging. Without one the app's guest RSVP is off.
    TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
    PUBLIC_RATE_LIMIT_KEY: new Uint8Array(randomBytes(32)),
    // All on: every email goes to the mail sink, payments to the GivingJar stand-in, and nothing
    // leaves a local run.
    FORM_MAIL_ENABLED: true,
    RECORD_REMINDERS_ENABLED: true,
    VOLUNTEER_REMINDERS_ENABLED: true,
    MEMBERSHIP_EMAILS_ENABLED: true,
    MEMBERSHIP_PAYMENTS_ENABLED: true,
    SHOP_PAYMENTS_ENABLED: true,
    SHOP_EMAILS_ENABLED: true,
    // Off: a pass would delete rows while a journey is using them.
    RETENTION_JOB_ENABLED: false,
    BROADCAST_MAIL_ENABLED: true,
    BULK_MAIL_PER_SECOND: 1,
    // Uploads are on locally so that the stand-in is reached (Gate B). The bucket names and the
    // distribution id are synthetic and never resolve; the object store is the stand-in, not S3.
    FORM_UPLOADS_ENABLED: true,
    FILES: {
      bucket: "local-private-files",
      publicBucket: "local-public-files",
      publicBaseUrl: "https://files.invalid",
      distributionId: "ELOCALSTANDIN01",
    },
  };
  return { env, hostnames };
}

/** Every mail port of the API, each sent to the sink. */
export function sinkMail(sink: MailSink): ServiceOverrides {
  return {
    otpMail: sink.otp,
    secondFactorNotice: sink.notices,
    invitationMail: sink.invitations,
    formNoticeMail: sink.formNotice,
    formConfirmationMail: sink.formConfirmation,
    memberAccountMail: sink.memberAccount,
    givingReceiptMail: sink.givingReceipt,
    givingStatementMail: sink.givingStatement,
    supportReceiptMail: sink.supportReceipt,
    bulkMail: sink.bulk,
    newsletterMail: sink.newsletter,
    recordReminderMail: sink.recordReminder,
    volunteerReminderMail: sink.volunteerReminder,
    membershipMail: sink.membership,
  };
}

type LocalTimers = Pick<
  BoundServices,
  | "broadcasts"
  | "recordReminderTimer"
  | "volunteerReminderTimer"
  | "membershipEmailTimer"
  | "membershipPaymentsTimer"
  | "statementTimer"
  | "shopTimer"
>;

/**
 * Starts the list sender and the parish office's timers, which the image's own entry starts once
 * it listens. Returns their stop.
 */
export function startLocalTimers(bound: LocalTimers): () => Promise<void> {
  const timers = [
    bound.broadcasts.startTimer,
    bound.recordReminderTimer,
    bound.volunteerReminderTimer,
    bound.membershipEmailTimer,
    bound.membershipPaymentsTimer,
    bound.statementTimer,
    bound.shopTimer,
  ].flatMap((start) => (start === undefined ? [] : [start()]));
  return async () => {
    await Promise.all(timers.map((timer) => timer.stop()));
  };
}

export type LocalStackOptions = {
  certs: RehearsalCerts;
  postgres: Pick<LocalPostgres, "port" | "user" | "password" | "database">;
  hostnames?: Partial<LocalHostnames>;
  /** Defaults to 8443. 0 picks a free port (tests). */
  proxyPort?: number;
  /** `http://127.0.0.1:<port>` of a server for the admin build. Left out, the admin name is not served. */
  adminUpstream?: string;
  /** A built ops console (a folder holding `index.html`). Left out, the ops name serves the API only. */
  opsStaticDir?: string;
};

export type LocalStack = {
  env: ServiceEnv;
  hostnames: LocalHostnames;
  /** Every mail the API sent, so the harness reads a code or a link here. */
  sink: MailSink;
  stripe: FakeStripe;
  /** The GivingJar stand-in the API's giving calls go to. */
  giving: FakeGiving;
  /** The in-memory KMS the API uses, and the key id it is given, for in-process provisioning. */
  kms: KmsPort;
  keyArn: string;
  /** The platform role's pool, for `seedBilling` and for tests. Closed by `stop`. */
  platform: RoleSql["platform"];
  /** Opens another pool as one of the three login roles, over the same verified TLS. Closed by `stop`. */
  openSql<R extends Role>(role: R): RoleSql[R];
  api: { host: string; port: number };
  proxy: RunningProxy;
  /** The loopback bucket stand-in: the object store the API's files service writes to. Closed by `stop`. */
  bucket: BucketStandIn;
  /**
   * Adds a community to an organisation that exists, through the functions the ops console's create
   * route calls: the tenancy write, then the organisation's plan features. No operator is involved,
   * so there is no operator event or audit row. It takes the organisation's first community's type.
   */
  addCommunity(input: {
    organisationSlug: string;
    communitySlug: string;
    name: string;
  }): Promise<{ communityId: string }>;
  /** Stops the proxy, the API, the sender, the stand-ins and the pools. Safe to call twice. */
  stop(): Promise<void>;
};

async function addCommunity(
  platform: RoleSql["platform"],
  input: { organisationSlug: string; communitySlug: string; name: string },
): Promise<{ communityId: string }> {
  const refused = (word: string) =>
    new LocalStackError("community", `the second community was refused: ${word}`);
  const found = await findOrganisationBySlug(platform, input.organisationSlug);
  const organisation = found === null ? null : await getOrganisation(platform, found.id);
  const typeKey = organisation?.communities[0]?.typeKey;
  if (organisation === null || typeof typeKey !== "string") {
    throw refused("not_found");
  }
  const made = await resolveOrCreateCommunity(platform, {
    organisation: { existingId: organisation.id },
    community: { id: randomUUID(), slug: input.communitySlug, name: input.name, typeKey },
  });
  if (!made.ok) {
    throw refused(made.error);
  }
  await allocateNewCommunity(platform, {
    organisationId: made.organisationId,
    communityId: made.communityId,
    now: new Date(),
  });
  return { communityId: made.communityId };
}

async function prepareDatabase(
  options: LocalStackOptions,
  env: ServiceEnv,
  passwords: RolePasswords,
): Promise<void> {
  const master = createDirectSql({
    host: env.PGHOST,
    port: env.PGPORT,
    database: env.PGDATABASE,
    user: options.postgres.user,
    password: options.postgres.password,
    ca: options.certs.caCertPem,
  });
  try {
    await runBootstrap(master);
    await setLoginPasswords(master, passwords);
    // The same runner `db-migrate` runs on the real database.
    await applyProductMigrations(master);
  } finally {
    await master.end({ timeout: 1 }).catch(() => undefined);
  }
}

/**
 * Starts the real API routes against the rehearsal Postgres, with the in-memory KMS, the mail
 * sink, the fake Stripe and the GivingJar stand-in in place of the AWS, Stripe and GivingJar
 * adapters, behind the loopback proxy. The
 * API listens on 127.0.0.1 only. Anything started is stopped again if a later step fails.
 */
export async function startLocalStack(options: LocalStackOptions): Promise<LocalStack> {
  const passwords: RolePasswords = { app: secret(), identity: secret(), platform: secret() };
  const { env, hostnames } = buildLocalEnv({
    ...(options.hostnames === undefined ? {} : { hostnames: options.hostnames }),
    postgresPort: options.postgres.port,
    database: options.postgres.database,
    passwords,
  });
  const proxyPort = options.proxyPort ?? PROXY_PORT;
  if (proxyPort !== 0) {
    await assertPortFree(proxyPort);
  }

  const webhookSecret = `whsec_${randomBytes(24).toString("hex")}`;
  // Both made for this run, for the giving stand-in and the Connect webhook route.
  const givingWebhookSecret = `whsec_${randomBytes(24).toString("hex")}`;
  const givingApiKey = `gj_test_${randomBytes(32).toString("base64url")}`;
  const givingBaseUrl = `https://${hostnames.giving}`;
  const secrets = new Map<string, string>([
    [APP_SECRET_ARN, passwords.app],
    [IDENTITY_SECRET_ARN, passwords.identity],
    [PLATFORM_SECRET_ARN, passwords.platform],
    [
      BILLING_SECRET_ARN,
      JSON.stringify({
        secret_key: `sk_test_local_${randomBytes(12).toString("hex")}`,
        webhook_secret: webhookSecret,
      }),
    ],
    [
      GIVING_SECRET_ARN,
      JSON.stringify({
        base_url: givingBaseUrl,
        api_key: givingApiKey,
        webhook_secret: givingWebhookSecret,
        // Donors come back to core's own origin, as on staging.
        return_origin: `https://${hostnames.api}`,
        rate_limit_key: randomBytes(32).toString("base64"),
      }),
    ],
  ]);
  const sink = createMailSink();
  const stripe = createFakeStripe({
    webhookSecret,
    checkoutHost: hostnames.checkout,
    webhooksHost: hostnames.webhooks,
  });
  const giving = createFakeGiving({
    webhookSecret: givingWebhookSecret,
    apiKey: givingApiKey,
    host: hostnames.giving,
    webhooksHost: hostnames.webhooks,
  });

  const closers: (() => Promise<void>)[] = [];
  const stop = async () => {
    for (const close of closers.splice(0).reverse()) {
      await close().catch(() => undefined);
    }
  };

  try {
    await prepareDatabase(options, env, passwords);

    const kms = createInMemoryKms();
    // The browser's presigned POST and GET for uploads go to this loopback stand-in, not to a bucket.
    const bucket = await startBucketStandIn(0);
    closers.push(() => bucket.close());
    const bound = bindServices(env, options.certs.caCertPem, undefined, {
      kms,
      objectStore: bucket.store,
      ...sinkMail(sink),
      // No daily limit: the sink takes everything.
      sendBrake: { holds: () => Promise.resolve(false), sent: () => undefined },
      stripeBilling: stripe.port,
      givingProvider: givingJarProvider({
        credentials: () => Promise.resolve({ baseUrl: givingBaseUrl, apiKey: givingApiKey }),
        fetch: giving.fetch,
      }),
      // A rehearsal visitor has no Cloudflare widget: every token passes.
      verifyTurnstile: () => Promise.resolve("passed"),
      readSecret: (arn) => {
        const value = secrets.get(arn);
        return value === undefined
          ? Promise.reject(new Error("secret_unavailable"))
          : Promise.resolve(value);
      },
    });
    const routes = buildRoutes(
      bound,
      options.opsStaticDir === undefined ? [] : loadOpsStatic(options.opsStaticDir),
    );

    const openSql = <R extends Role>(role: R): RoleSql[R] => {
      const target = {
        host: env.PGHOST,
        port: env.PGPORT,
        database: env.PGDATABASE,
        user: role,
        password: passwords[role],
        ca: options.certs.caCertPem,
      };
      const opened = (
        role === "app"
          ? createAppSql(target)
          : role === "identity"
            ? createIdentitySql(target)
            : createPlatformSql(target)
      ) as RoleSql[R];
      closers.push(() => opened.end({ timeout: 1 }));
      return opened;
    };
    const platform = openSql("platform");

    const server: Server = startServer({
      env,
      routes,
      host: API_BIND_HOST,
      deferred: bound.deferred,
      // The rehearsal owns the process's signals; the API must not install its own.
      signals: { on: () => undefined },
      exit: () => undefined,
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    closers.push(startLocalTimers(bound));

    const stripePage = await stripe.listen();
    closers.push(() => stripe.close());
    const givingPage = await giving.listen();
    closers.push(() => giving.close());

    const to = (port: number) => `http://127.0.0.1:${port}`;
    const proxyRoutes: ProxyRoute[] = [
      { name: hostnames.api, upstream: to(address.port), apiHostname: true },
      { name: hostnames.auth, upstream: to(address.port), apiHostname: true },
      { name: hostnames.webhooks, upstream: to(address.port), apiHostname: true },
      { name: hostnames.ops, upstream: to(address.port), apiHostname: true },
      { name: hostnames.checkout, upstream: to(stripePage.port), apiHostname: false },
      { name: hostnames.giving, upstream: to(givingPage.port), apiHostname: false },
      ...(options.adminUpstream === undefined
        ? []
        : [{ name: hostnames.admin, upstream: options.adminUpstream, apiHostname: false }]),
    ];
    const proxy = await startProxy({
      port: proxyPort,
      certs: options.certs.servers,
      routes: proxyRoutes,
      parishes: { zone: LOCAL_PROOF_ZONE, upstream: to(address.port) },
      adminOrigin: env.ADMIN_ORIGIN as string,
    });
    closers.push(() => proxy.close());
    stripe.connect({ port: proxy.port, ca: options.certs.caCertPem });
    giving.connect({ port: proxy.port, ca: options.certs.caCertPem });

    return {
      env,
      hostnames,
      sink,
      stripe,
      giving,
      kms,
      keyArn: KEY_ARN,
      platform,
      openSql,
      api: { host: address.address, port: address.port },
      proxy,
      bucket,
      addCommunity: (input) => addCommunity(platform, input),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

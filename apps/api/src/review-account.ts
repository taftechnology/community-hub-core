import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { KMSClient } from "@aws-sdk/client-kms";
import type { KmsPort } from "@community-hub/crypto";
import {
  appendAuditEvent,
  createAppSql,
  createIdentitySql,
  createPlatformSql,
  newId,
  withAppTransaction,
  type SqlTarget,
} from "@community-hub/db";
import { disableReviewAccount, IdentityError, setReviewAccount } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { IMAGE_CERT_PATH, readServiceEnv, type ServiceEnv } from "./env.js";
import { createAwsKmsPort } from "./kms/aws-kms-adapter.js";
import { classify } from "./one-off-failure.js";

/** The `postgres` Sql type, taken from a db export so this package need not depend on `postgres`. */
type Sql = ReturnType<typeof createIdentitySql>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_KEY = /^[a-z0-9-]{3,40}$/;
const CODE = /^\d{6}$/;

export type ReviewAccountDeps = {
  /**
   * The task's environment. Only `REVIEW_APP_KEY`, `REVIEW_COMMUNITY_ID`, `REVIEW_COMMUNITY_SLUG`,
   * `REVIEW_EMAIL`, `REVIEW_CODE` and `REVIEW_ACTION` are ever read from it.
   */
  source: NodeJS.ProcessEnv;
  identity: Sql;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
  /** The community with this slug, from the platform schema, or null. */
  findCommunity: (slug: string) => Promise<{ id: string; organisationId: string } | null>;
  /** Writes the audit row in the community's own log: ids only. */
  audit: (
    scope: { orgId: string; communityId: string },
    action: "identity.review_account.set" | "identity.review_account.disabled",
  ) => Promise<void>;
};

export type ReviewAccountResult = {
  exitCode: 0 | 1;
  stdout: "" | "set\n" | "disabled\n";
  stderr: string;
};

function failed(stderr: string): ReviewAccountResult {
  return { exitCode: 1, stdout: "", stderr };
}

/**
 * The runbook's set and disable for the App Store review account (spec 2026-12-17-mobile-compat-
 * router, docs/runbooks/app-review-account.md). It refuses unless the community's id and slug name
 * the same community, so a mistyped id cannot point the account at a real parish. It prints fixed
 * words only: `set`, `disabled`, `env`, `refused`, or the one-off failure words. The address and
 * the code are read from the task environment and never echoed.
 */
export async function runReviewAccount(deps: ReviewAccountDeps): Promise<ReviewAccountResult> {
  const env = deps.source;
  const action = env.REVIEW_ACTION;
  const appKey = env.REVIEW_APP_KEY;
  const communityId = env.REVIEW_COMMUNITY_ID;
  const slug = env.REVIEW_COMMUNITY_SLUG;
  if (
    (action !== "set" && action !== "disable") ||
    appKey === undefined ||
    !APP_KEY.test(appKey) ||
    communityId === undefined ||
    !UUID.test(communityId) ||
    slug === undefined ||
    slug === ""
  ) {
    return failed("env\n");
  }
  const email = env.REVIEW_EMAIL;
  const code = env.REVIEW_CODE;
  if (
    action === "set" &&
    (email === undefined || email === "" || code === undefined || !CODE.test(code))
  ) {
    return failed("env\n");
  }
  try {
    const community = await deps.findCommunity(slug);
    if (community === null || community.id.toLowerCase() !== communityId.toLowerCase()) {
      return failed("refused\n");
    }
    const scope = { orgId: community.organisationId, communityId: community.id };
    if (action === "set") {
      await setReviewAccount(deps.identity, deps.kms, deps.keyArn, {
        appKey,
        communityId: community.id,
        email: email as string,
        code: code as string,
        now: deps.now(),
      });
      await deps.audit(scope, "identity.review_account.set");
      return { exitCode: 0, stdout: "set\n", stderr: "" };
    }
    if (!(await disableReviewAccount(deps.identity, { appKey, now: deps.now() }))) {
      return failed("refused\n");
    }
    await deps.audit(scope, "identity.review_account.disabled");
    return { exitCode: 0, stdout: "disabled\n", stderr: "" };
  } catch (error) {
    if (error instanceof IdentityError) {
      return failed("refused\n");
    }
    return failed(classify(error));
  }
}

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

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  void (async (): Promise<void> => {
    let pem: string;
    try {
      pem = readFileSync(IMAGE_CERT_PATH, "utf8");
    } catch {
      process.stderr.write("env\n");
      process.exit(1);
    }
    const read = readServiceEnv(process.env, pem);
    if (!read.ok) {
      process.stderr.write("env\n");
      process.exit(1);
    }
    const env = read.env;
    const identity = createIdentitySql(
      target(env, pem, env.PGUSER_IDENTITY, env.PGPASSWORD_IDENTITY),
    );
    const platform = createPlatformSql(
      target(env, pem, env.PGUSER_PLATFORM, env.PGPASSWORD_PLATFORM),
    );
    const app = createAppSql(target(env, pem, env.PGUSER_APP, env.PGPASSWORD_APP));
    const kms = createAwsKmsPort({
      client: new KMSClient({ region: env.AWS_REGION, maxAttempts: 1 }) as Parameters<
        typeof createAwsKmsPort
      >[0]["client"],
      keyArn: env.ENVELOPE_KEY_ARN,
      info: () => undefined,
    });
    let result: ReviewAccountResult;
    try {
      result = await runReviewAccount({
        source: process.env,
        identity,
        kms,
        keyArn: env.ENVELOPE_KEY_ARN,
        now: () => new Date(),
        findCommunity: async (slug) => {
          const found = await findCommunityBySlug(platform, slug);
          return found === null ? null : { id: found.id, organisationId: found.organisationId };
        },
        audit: (scope, action) =>
          withRequest({ requestId: newId() }, () =>
            withAppTransaction(app, scope, async (tx) => {
              await appendAuditEvent(tx, {
                actorKind: "system",
                actorId: null,
                action,
                purpose: action,
                targetIds: [scope.communityId],
              });
            }),
          ),
      }).catch(() => failed("fail\n"));
    } finally {
      await identity.end({ timeout: 1 }).catch(() => undefined);
      await platform.end({ timeout: 1 }).catch(() => undefined);
      await app.end({ timeout: 1 }).catch(() => undefined);
    }
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exit(result.exitCode);
  })();
}

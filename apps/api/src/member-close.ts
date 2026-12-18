import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { KMSClient } from "@aws-sdk/client-kms";
import type { KmsPort } from "@community-hub/crypto";
import { createIdentitySql, type SqlTarget } from "@community-hub/db";
import { closeAccount, IdentityError, isLiveOperator } from "@community-hub/identity";

import { IMAGE_CERT_PATH, readServiceEnv, type ServiceEnv } from "./env.js";
import { createAwsKmsPort } from "./kms/aws-kms-adapter.js";
import { classify } from "./one-off-failure.js";

/** The `postgres` Sql type, taken from a db export so this package need not depend on `postgres`. */
type Sql = ReturnType<typeof createIdentitySql>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MemberCloseDeps = {
  /** The task's environment. Only `MEMBER_CLOSE_ACCOUNT_ID` is ever read from it. */
  source: NodeJS.ProcessEnv;
  identity: Sql;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
};

export type MemberCloseResult = {
  exitCode: 0 | 1;
  stdout: "" | "closed\n";
  stderr: string;
};

function failed(stderr: string): MemberCloseResult {
  return { exitCode: 1, stdout: "", stderr };
}

/**
 * The runbook's close for an account that `member_close_failed` named (ADR 0040,
 * docs/runbooks/member-account-close.md). The owner has already checked that nothing uses the
 * account. It refuses an account with a live operator grant. It prints fixed words only: `closed`,
 * `env`, `refused`, or the one-off failure words. The account id is the one value it reads, and it
 * is never echoed.
 */
export async function runMemberClose(deps: MemberCloseDeps): Promise<MemberCloseResult> {
  const userId = deps.source.MEMBER_CLOSE_ACCOUNT_ID;
  if (userId === undefined || !UUID.test(userId)) {
    return failed("env\n");
  }
  try {
    if (await isLiveOperator(deps.identity, { userId })) {
      return failed("refused\n");
    }
    await closeAccount(deps.identity, deps.kms, deps.keyArn, { userId, now: deps.now() });
    return { exitCode: 0, stdout: "closed\n", stderr: "" };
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
    const kms = createAwsKmsPort({
      client: new KMSClient({ region: env.AWS_REGION, maxAttempts: 1 }) as Parameters<
        typeof createAwsKmsPort
      >[0]["client"],
      keyArn: env.ENVELOPE_KEY_ARN,
      info: () => undefined,
    });
    let result: MemberCloseResult;
    try {
      result = await runMemberClose({
        source: process.env,
        identity,
        kms,
        keyArn: env.ENVELOPE_KEY_ARN,
        now: () => new Date(),
      }).catch(() => failed("fail\n"));
    } finally {
      await identity.end({ timeout: 1 }).catch(() => undefined);
    }
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exit(result.exitCode);
  })();
}

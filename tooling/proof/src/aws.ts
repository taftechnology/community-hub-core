import { GetLogEventsCommand, CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import {
  DescribeClustersCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  ECSClient,
  RunTaskCommand,
} from "@aws-sdk/client-ecs";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  S3Client,
  type _Object,
} from "@aws-sdk/client-s3";
import { ListHostedZonesByNameCommand, Route53Client } from "@aws-sdk/client-route-53";
import {
  DescribeActiveReceiptRuleSetCommand,
  GetSendQuotaCommand,
  SESClient,
} from "@aws-sdk/client-ses";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

import type { GoAws, OneOff } from "./go.js";
import type { InboxDeps } from "./inbox.js";
import { CLUSTER, INBOX_BUCKET_PREFIX, INBOX_PREFIX, type PreflightDeps } from "./preflight.js";
import { readZones } from "./zones.js";

const REGION = "ap-southeast-2";

export const FILES_BUCKET_PREFIX = "ch-staging-files-";

/** The part of the S3 client this file uses, so a test can give it a fake. */
export type S3Like = Pick<S3Client, "send">;

export interface AwsOptions {
  s3?: S3Like;
}

/**
 * Real read-only answers for preflight. The clients take the owner's profile from AWS_PROFILE.
 * The only write is deleting messages in the inbox bucket, and only after the owner confirms.
 */
export function realPreflightDeps(
  inboxBucket: string,
  /** The caller's own account: preflight requires it to equal PROOF_ACCOUNT_ID before any S3 call. */
  bucketOwner: string,
  confirmClear: (count: number) => Promise<boolean>,
  options: AwsOptions = {},
): PreflightDeps {
  const sts = new STSClient({ region: REGION });
  const ecs = new ECSClient({ region: REGION });
  const ses = new SESClient({ region: REGION });
  const route53 = new Route53Client({ region: "us-east-1" });
  const s3 = options.s3 ?? new S3Client({ region: REGION });
  const owner = bucketOwner;
  return {
    zones: readZones(),
    now: () => new Date(),
    async callerAccount() {
      return (await sts.send(new GetCallerIdentityCommand({}))).Account;
    },
    async hostedZone(name) {
      const zone = (
        await route53.send(new ListHostedZonesByNameCommand({ DNSName: name, MaxItems: 1 }))
      ).HostedZones?.[0];
      if (zone?.Name === undefined) {
        return undefined;
      }
      return { name: zone.Name, isPrivate: zone.Config?.PrivateZone === true };
    },
    async describeCluster(name) {
      const cluster = (await ecs.send(new DescribeClustersCommand({ clusters: [name] })))
        .clusters?.[0];
      if (cluster === undefined) {
        return undefined;
      }
      return {
        ...(cluster.status === undefined ? {} : { status: cluster.status }),
        runningTasks: cluster.runningTasksCount ?? 0,
      };
    },
    async activeRuleSet() {
      const response = await ses.send(new DescribeActiveReceiptRuleSetCommand({}));
      const name = response.Metadata?.Name;
      return {
        ...(name === undefined ? {} : { name }),
        recipientSets: (response.Rules ?? []).map((rule) => rule.Recipients ?? []),
      };
    },
    async listInbox() {
      const objects: _Object[] = [];
      let token: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: inboxBucket,
            ExpectedBucketOwner: owner,
            Prefix: INBOX_PREFIX,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );
        objects.push(...(page.Contents ?? []));
        token = page.NextContinuationToken;
      } while (token !== undefined);
      return objects.flatMap((object) =>
        object.Key === undefined || object.LastModified === undefined
          ? []
          : [{ key: object.Key, lastModified: object.LastModified }],
      );
    },
    async deleteInbox(keys) {
      if (keys.length === 0) {
        return;
      }
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: inboxBucket,
          ExpectedBucketOwner: owner,
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        }),
      );
    },
    confirmClear,
  };
}

/**
 * The names of this account's private files buckets. Terraform ends the name with a suffix it
 * makes up, so the account is asked, and only its own buckets are listed.
 */
export async function listFilesBuckets(options: AwsOptions = {}): Promise<string[]> {
  const s3 = (options.s3 ?? new S3Client({ region: REGION })) as S3Client;
  const page = await s3.send(
    new ListBucketsCommand({ BucketRegion: REGION, Prefix: FILES_BUCKET_PREFIX }),
  );
  return (page.Buckets ?? [])
    .map((bucket) => bucket.Name)
    .filter((name): name is string => name?.startsWith(FILES_BUCKET_PREFIX) === true);
}

/** The inbox reader's S3 access: list, read and delete under `mail/` in the staging inbox bucket. */
export function realInboxDeps(
  zone: string,
  inboxBucket: string,
  bucketOwner: string,
  options: AwsOptions = {},
): InboxDeps {
  const s3 = options.s3 ?? new S3Client({ region: REGION });
  const owner = bucketOwner;
  return {
    zone,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    async list() {
      const objects: _Object[] = [];
      let token: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: inboxBucket,
            ExpectedBucketOwner: owner,
            Prefix: INBOX_PREFIX,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );
        objects.push(...(page.Contents ?? []));
        token = page.NextContinuationToken;
      } while (token !== undefined);
      return objects.flatMap((object) =>
        object.Key === undefined || object.LastModified === undefined
          ? []
          : [{ key: object.Key, lastModified: object.LastModified }],
      );
    },
    async read(key) {
      const response = await s3.send(
        new GetObjectCommand({ Bucket: inboxBucket, ExpectedBucketOwner: owner, Key: key }),
      );
      return (await response.Body?.transformToString("utf8")) ?? "";
    },
    async remove(key) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: inboxBucket, ExpectedBucketOwner: owner, Key: key }),
      );
    },
  };
}

/** The part of an SDK client this file uses, so a test can give it a fake. */
export interface SendLike {
  send(command: unknown): Promise<unknown>;
}

export interface GoAwsOptions {
  sts?: SendLike;
  s3?: SendLike;
  ecs?: SendLike;
  secrets?: SendLike;
  logs?: SendLike;
  ses?: SendLike;
  sleep?(ms: number): Promise<void>;
}

const SERVICE_NAME = CLUSTER;
const CONTAINER = "service";
const LOG_GROUP = `/community-hub/${CLUSTER}/service`;
const APP_SECRET = `${CLUSTER}-app`;
const STOP_POLL_MS = 3_000;
const STOP_LIMIT_MS = 5 * 60_000;
const LOG_TRIES = 6;
const LOG_POLL_MS = 2_000;

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

/**
 * `go`'s AWS calls. Every client is pinned to ap-southeast-2 and takes the owner's profile from
 * AWS_PROFILE. Nothing here reads a secret's value: the one-off's log is read only as far as its
 * first word.
 */
export function realGoAws(options: GoAwsOptions = {}): GoAws {
  const sts = (options.sts ?? new STSClient({ region: REGION })) as STSClient;
  const s3 = (options.s3 ?? new S3Client({ region: REGION })) as S3Client;
  const ecs = (options.ecs ?? new ECSClient({ region: REGION })) as ECSClient;
  const secrets = (options.secrets ??
    new SecretsManagerClient({ region: REGION })) as SecretsManagerClient;
  const logs = (options.logs ??
    new CloudWatchLogsClient({ region: REGION })) as CloudWatchLogsClient;
  const ses = (options.ses ?? new SESClient({ region: REGION })) as SESClient;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // The revision the staging check read. The one-offs run on exactly this revision, so the check
  // and the one-off can never be about different task definitions. It is never printed.
  let checkedDefinition: string | undefined;

  async function describeService() {
    const service = (
      await ecs.send(new DescribeServicesCommand({ cluster: CLUSTER, services: [SERVICE_NAME] }))
    ).services?.[0];
    if (service === undefined) {
      throw new Error("service");
    }
    return service;
  }

  return {
    async callerAccount() {
      return (await sts.send(new GetCallerIdentityCommand({}))).Account;
    },
    async emailsSentInLastDay() {
      const sent = (await ses.send(new GetSendQuotaCommand({}))).SentLast24Hours;
      if (sent === undefined) {
        throw new Error("send-quota");
      }
      return sent;
    },
    async listInboxBuckets() {
      const names: string[] = [];
      let token: string | undefined;
      do {
        const page = await s3.send(
          new ListBucketsCommand({
            BucketRegion: REGION,
            Prefix: INBOX_BUCKET_PREFIX,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );
        for (const bucket of page.Buckets ?? []) {
          if (bucket.Name?.startsWith(INBOX_BUCKET_PREFIX) === true) {
            names.push(bucket.Name);
          }
        }
        token = page.ContinuationToken;
      } while (token !== undefined);
      return names;
    },
    async serviceHasInboxDomain() {
      const definitionArn = (await describeService()).taskDefinition;
      if (definitionArn === undefined) {
        return false;
      }
      checkedDefinition = definitionArn;
      const definition = (
        await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: definitionArn }))
      ).taskDefinition;
      const container = definition?.containerDefinitions?.find((c) => c.name === CONTAINER);
      return (
        container?.environment?.some(
          (entry) => entry.name === "PROOF_INBOX_DOMAIN" && (entry.value ?? "") !== "",
        ) === true
      );
    },
    async secretExists(name) {
      try {
        await secrets.send(new DescribeSecretCommand({ SecretId: name }));
        return true;
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") {
          return false;
        }
        throw error;
      }
    },
    async createProvisionSecret(name, value) {
      const keyId = (await secrets.send(new DescribeSecretCommand({ SecretId: APP_SECRET })))
        .KmsKeyId;
      if (keyId === undefined) {
        throw new Error("kms-key");
      }
      const created = await secrets.send(
        new CreateSecretCommand({ Name: name, KmsKeyId: keyId, SecretString: value }),
      );
      if (created.ARN === undefined) {
        throw new Error("secret-arn");
      }
      return created.ARN;
    },
    async deleteSecret(name) {
      try {
        await secrets.send(
          new DeleteSecretCommand({ SecretId: name, ForceDeleteWithoutRecovery: true }),
        );
      } catch (error) {
        if (errorName(error) !== "ResourceNotFoundException") {
          throw error;
        }
      }
    },
    async runOneOff(oneOff: OneOff) {
      if (checkedDefinition === undefined) {
        throw new Error("task-definition");
      }
      const network = (await describeService()).networkConfiguration?.awsvpcConfiguration;
      const environment = Object.entries(oneOff.env ?? {}).map(([name, value]) => ({
        name,
        value,
      }));
      const started = await ecs.send(
        new RunTaskCommand({
          cluster: CLUSTER,
          taskDefinition: checkedDefinition,
          launchType: "FARGATE",
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: network?.subnets ?? [],
              securityGroups: network?.securityGroups ?? [],
              assignPublicIp: "ENABLED",
            },
          },
          overrides: {
            containerOverrides: [
              {
                name: CONTAINER,
                command: oneOff.command,
                ...(environment.length === 0 ? {} : { environment }),
              },
            ],
          },
        }),
      );
      const arn = started.tasks?.[0]?.taskArn;
      if (arn === undefined) {
        throw new Error("run-task");
      }
      return arn.slice(arn.lastIndexOf("/") + 1);
    },
    async waitStopped(taskId) {
      for (let waited = 0; waited <= STOP_LIMIT_MS; waited += STOP_POLL_MS) {
        const task = (
          await ecs.send(new DescribeTasksCommand({ cluster: CLUSTER, tasks: [taskId] }))
        ).tasks?.[0];
        if (task?.lastStatus === "STOPPED") {
          return;
        }
        await sleep(STOP_POLL_MS);
      }
      throw new Error("task-timeout");
    },
    async firstLogWord(taskId) {
      for (let attempt = 0; attempt < LOG_TRIES; attempt += 1) {
        try {
          const events = (
            await logs.send(
              new GetLogEventsCommand({
                logGroupName: LOG_GROUP,
                logStreamName: `${CONTAINER}/${CONTAINER}/${taskId}`,
                startFromHead: true,
                limit: 10,
              }),
            )
          ).events;
          const message = events?.find((event) => (event.message ?? "").trim() !== "")?.message;
          if (message !== undefined) {
            return message.trim().split(/\s+/, 1)[0];
          }
        } catch (error) {
          if (errorName(error) !== "ResourceNotFoundException") {
            throw error;
          }
        }
        await sleep(LOG_POLL_MS);
      }
      return undefined;
    },
  };
}

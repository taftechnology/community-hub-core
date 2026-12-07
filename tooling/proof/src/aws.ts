import { DescribeClustersCommand, ECSClient } from "@aws-sdk/client-ecs";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
  type _Object,
} from "@aws-sdk/client-s3";
import { DescribeActiveReceiptRuleSetCommand, SESClient } from "@aws-sdk/client-ses";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

import { readAccounts } from "./accounts.js";
import type { InboxDeps } from "./inbox.js";
import { INBOX_PREFIX, type PreflightDeps } from "./preflight.js";
import { readZones } from "./zones.js";

const REGION = "ap-southeast-2";

/**
 * Real read-only answers for preflight. The clients take the owner's profile from AWS_PROFILE.
 * The only write is deleting messages in the inbox bucket, and only after the owner confirms.
 */
export function realPreflightDeps(
  inboxBucket: string,
  confirmClear: (count: number) => Promise<boolean>,
): PreflightDeps {
  const sts = new STSClient({ region: REGION });
  const ecs = new ECSClient({ region: REGION });
  const ses = new SESClient({ region: REGION });
  const s3 = new S3Client({ region: REGION });
  return {
    zones: readZones(),
    accounts: readAccounts(),
    now: () => new Date(),
    async callerAccount() {
      return (await sts.send(new GetCallerIdentityCommand({}))).Account;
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
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        }),
      );
    },
    confirmClear,
  };
}

/** The inbox reader's S3 access: list, read and delete under `mail/` in the staging inbox bucket. */
export function realInboxDeps(zone: string, inboxBucket: string): InboxDeps {
  const s3 = new S3Client({ region: REGION });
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
      const response = await s3.send(new GetObjectCommand({ Bucket: inboxBucket, Key: key }));
      return (await response.Body?.transformToString("utf8")) ?? "";
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: inboxBucket, Key: key }));
    },
  };
}

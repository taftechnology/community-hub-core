import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import type { PublicFileCdn } from "@community-hub/files";

import { DEFAULT_DEADLINE_MS, errorClassOf, FILES_REGION, FilesFailed } from "./s3-object-store.js";

/**
 * CloudFront is a global API, so the region only picks the signing scope. The call carries paths
 * and a distribution id, never personal data (rule 1).
 */
export function createCloudFrontClient(credentials?: {
  accessKeyId: string;
  secretAccessKey: string;
}): CloudFrontClient {
  return new CloudFrontClient({
    region: FILES_REGION,
    maxAttempts: 2,
    ...(credentials === undefined ? {} : { credentials }),
  });
}

export interface CloudFrontCdnOptions {
  readonly client: {
    send: (
      command: CreateInvalidationCommand,
      options?: { abortSignal?: AbortSignal },
    ) => Promise<unknown>;
  };
  readonly distributionId: string;
  readonly now?: () => number;
  readonly deadlineMs?: number;
}

export function createCloudFrontCdn(options: CloudFrontCdnOptions): PublicFileCdn {
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  return {
    async invalidate(paths: readonly string[]): Promise<void> {
      if (paths.length === 0) {
        return;
      }
      try {
        await options.client.send(
          new CreateInvalidationCommand({
            DistributionId: options.distributionId,
            InvalidationBatch: {
              CallerReference: String(now()),
              Paths: { Quantity: paths.length, Items: [...paths] },
            },
          }),
          { abortSignal: AbortSignal.timeout(deadlineMs) },
        );
      } catch (error) {
        throw new FilesFailed(errorClassOf(error));
      }
    },
  };
}

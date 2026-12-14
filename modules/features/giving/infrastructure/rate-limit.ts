import type { Sql } from "postgres";

import { withAppTransaction } from "@community-hub/db";

import { GivingError } from "../domain/error.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RATE_LIMIT_PER_MINUTE = 10;
/** A counter row is deleted once it is this old. */
export const RATE_LIMIT_RETENTION_MS = 2 * 60_000;

export interface RateLimitScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface RateLimiter {
  /**
   * Counts one request against `keyHash` (an HMAC of the caller's address, 32 bytes) in this
   * community's current minute and answers whether it is within the limit. Rows older than two
   * minutes are deleted in the same transaction. The address itself never reaches this code.
   */
  hit(scope: RateLimitScope, keyHash: Uint8Array): Promise<boolean>;
}

export function createRateLimiter(deps: {
  readonly sql: Sql;
  readonly now?: () => Date;
  readonly limit?: number;
}): RateLimiter {
  const now = deps.now ?? (() => new Date());
  const limit = deps.limit ?? RATE_LIMIT_PER_MINUTE;
  return {
    async hit(scope, keyHash) {
      if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId) || keyHash.length !== 32) {
        throw new GivingError("invalid_input");
      }
      const at = now();
      const windowStart = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
      const cutoff = new Date(at.getTime() - RATE_LIMIT_RETENTION_MS);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await tx`delete from app.giving_rate_limits where window_start < ${cutoff}`;
        const rows = await tx<{ count: number }[]>`
          insert into app.giving_rate_limits (org_id, community_id, key_hash, window_start, count)
          values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${Buffer.from(keyHash)},
                  ${windowStart}, 1)
          on conflict (org_id, community_id, key_hash, window_start)
          do update set count = app.giving_rate_limits.count + 1
          returning count
        `;
        return (rows[0]?.count ?? 1) <= limit;
      });
    },
  };
}

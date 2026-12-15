import type { Sql } from "postgres";

import { withAppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import { requireScope, type FormScope } from "./scope.js";

export interface RateLimitRule {
  readonly name: string;
  readonly windowSeconds: number;
  readonly limit: number;
}

/** The three limits of the spec: submit and read per address and community, confirm per recipient. */
export const FORMS_LIMITS = {
  submit: { name: "forms.submit", windowSeconds: 60, limit: 10 },
  read: { name: "forms.read", windowSeconds: 60, limit: 60 },
  confirm: { name: "forms.confirm", windowSeconds: 3600, limit: 3 },
} as const satisfies Record<string, RateLimitRule>;

export interface FormsRateLimiter {
  /**
   * Counts one request against `keyHash` (a keyed hash of the caller's address, 32 bytes) in this
   * community's current window of the rule and answers whether it is within the limit. Rows of the
   * rule older than two windows are deleted in the same transaction. The address never reaches here.
   */
  hit(scope: FormScope, rule: RateLimitRule, keyHash: Uint8Array): Promise<boolean>;
}

export function createFormsRateLimiter(deps: {
  readonly sql: Sql;
  readonly now: () => Date;
}): FormsRateLimiter {
  return {
    async hit(scope, rule, keyHash) {
      requireScope(scope);
      if (keyHash.length !== 32 || rule.windowSeconds < 1 || rule.limit < 1) {
        throw new FormsError("invalid_input");
      }
      const windowMs = rule.windowSeconds * 1000;
      const at = deps.now();
      const windowStart = new Date(Math.floor(at.getTime() / windowMs) * windowMs);
      const cutoff = new Date(at.getTime() - 2 * windowMs);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await tx`
          delete from app.public_rate_limits
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and scope = ${rule.name}
            and window_start < ${cutoff}
        `;
        const rows = await tx<{ count: number }[]>`
          insert into app.public_rate_limits (org_id, community_id, scope, key_hash, window_start, count)
          values (
            current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid,
            ${rule.name}, ${Buffer.from(keyHash)}, ${windowStart}, 1
          )
          on conflict (org_id, community_id, scope, key_hash, window_start)
          do update set count = app.public_rate_limits.count + 1
          returning count
        `;
        return (rows[0]?.count ?? 1) <= rule.limit;
      });
    },
  };
}

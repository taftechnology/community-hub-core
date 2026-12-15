import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import { requireScope, type FormScope } from "./scope.js";

export const MAX_ORIGINS = 20;
const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/;
const ORIGIN_MAX = 200;

/** An exact `https://` origin: no path, no wildcard. Anything else is a refusal. */
export function cleanOrigin(value: unknown): string {
  if (typeof value !== "string") {
    throw new FormsError("invalid_input");
  }
  const origin = value.trim().toLowerCase();
  if (origin.length > ORIGIN_MAX || !ORIGIN_RE.test(origin)) {
    throw new FormsError("invalid_input");
  }
  return origin;
}

/** The community's website addresses, read in a transaction the caller opened. */
export async function readOriginsIn(tx: AppTransaction): Promise<string[]> {
  const rows = await tx<{ origin: string }[]>`
    select origin from app.public_site_origins
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by origin
  `;
  return rows.map((row) => row.origin);
}

/** True when `origin` is one of the community's addresses. Exact comparison. */
export async function isAllowedOriginIn(tx: AppTransaction, origin: string): Promise<boolean> {
  const rows = await tx<{ found: boolean }[]>`
    select exists (
      select 1 from app.public_site_origins
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and origin = ${origin}
    ) as found
  `;
  return rows[0]?.found === true;
}

/** Runs in the save's own transaction before it commits; a throw rolls the save back. */
export interface OriginsWriteHooks {
  readonly onCommitting?: (tx: AppTransaction, origins: readonly string[]) => Promise<void>;
}

export interface OriginsRepository {
  read(scope: FormScope): Promise<string[]>;
  /** Replaces the community's addresses with `origins` (up to 20). */
  save(
    scope: FormScope,
    origins: readonly unknown[],
    now: Date,
    hooks?: OriginsWriteHooks,
  ): Promise<string[]>;
  isAllowed(scope: FormScope, origin: string): Promise<boolean>;
}

export function createOriginsRepository(deps: { readonly sql: Sql }): OriginsRepository {
  return {
    async read(scope) {
      requireScope(scope);
      return withAppTransaction(deps.sql, scope, (tx) => readOriginsIn(tx));
    },
    async save(scope, origins, now, hooks) {
      requireScope(scope);
      const clean = [...new Set(origins.map(cleanOrigin))].sort();
      if (clean.length > MAX_ORIGINS) {
        throw new FormsError("form_limit");
      }
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await tx`
          delete from app.public_site_origins
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
        `;
        for (const origin of clean) {
          await tx`
            insert into app.public_site_origins (org_id, community_id, id, origin, created_at)
            values (
              current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
              ${newId()}::uuid, ${origin}, ${now}
            )
          `;
        }
        await hooks?.onCommitting?.(tx, clean);
        return clean;
      });
    },
    async isAllowed(scope, origin) {
      requireScope(scope);
      return withAppTransaction(deps.sql, scope, (tx) => isAllowedOriginIn(tx, origin));
    },
  };
}

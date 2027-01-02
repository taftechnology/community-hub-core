import type { Sql } from "postgres";

import {
  newId,
  withAppTransaction,
  withDeletedItemsTransaction,
  type AppTransaction,
} from "@community-hub/db";

import { FormsError } from "../domain/error.js";

import type {
  FormClock,
  FormFilesPort,
  FormUploadSourceOutcome,
  VerifiedFormFile,
} from "./ports.js";
import { requireScope, requireUuid, type FormScope } from "./scope.js";

/** How long an upload token is good for after it is issued (spec: token life 1 hour). */
export const FORM_TOKEN_LIFE_MS = 60 * 60 * 1000;

/**
 * The release, as one statement: a released row (claimed, no submission) and an unclaimed row whose
 * token has expired. Parameters: $1 organisation, $2 community, $3 now, $4 limit. `now` is a bound
 * parameter, never `now()`. Its text is exported so a test can read the predicates it names.
 */
export const RELEASE_SELECT = `
  select file_id
  from app.form_submission_files
  where org_id = $1::uuid
    and community_id = $2::uuid
    and (
      (claimed_at is not null and submission_id is null)
      or (claimed_at is null and expires_at <= $3)
    )
  order by created_at, id
  limit $4
  for update skip locked`;

/** The unclaimed, unexpired tokens of one community (the cap). Parameters: $1, $2 scope, $3 now. */
export const LIVE_UNCLAIMED_COUNT = `
  select count(*)::int as n
  from app.form_submission_files
  where org_id = $1::uuid
    and community_id = $2::uuid
    and claimed_at is null
    and expires_at > $3`;

export interface FormFileToken {
  readonly id: string;
  readonly formId: string;
  readonly versionId: string;
  readonly fieldKey: string;
  readonly fileId: string;
  readonly submissionId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly claimedAt: Date | null;
}

export interface TokenInput {
  readonly id?: string;
  readonly formId: string;
  readonly versionId: string;
  readonly fieldKey: string;
  readonly fileId: string;
}

export interface FormFiles {
  /** Issues a token for one file of one field, expiring after FORM_TOKEN_LIFE_MS from the clock. */
  insertToken(scope: FormScope, input: TokenInput): Promise<FormFileToken>;
  readToken(scope: FormScope, tokenId: string): Promise<FormFileToken | null>;
  /** The unclaimed, unexpired tokens of the community: the count the cap compares. */
  countLiveUnclaimed(scope: FormScope): Promise<number>;
  /**
   * Discards the files of released rows and of expired unclaimed tokens (at most `limit`), inside one
   * transaction, then sweeps the port with the same limit. Returns how many rows were released.
   */
  releaseFiles(scope: FormScope, options: { limit: number }): Promise<number>;
  /** The verified facts of a checked file, for the save (A20). Relayed from the files port unchanged. */
  prepareAttach(scope: FormScope, fileId: string): Promise<VerifiedFormFile>;
  /** The source delete after a save (A20). Relayed from the files port; it never throws. */
  deleteUploadSource(scope: FormScope, fileId: string): Promise<FormUploadSourceOutcome>;
}

interface TokenRow {
  id: string;
  form_id: string;
  version_id: string;
  field_key: string;
  file_id: string;
  submission_id: string | null;
  created_at: Date;
  expires_at: Date;
  claimed_at: Date | null;
}

function toToken(row: TokenRow): FormFileToken {
  return {
    id: row.id,
    formId: row.form_id,
    versionId: row.version_id,
    fieldKey: row.field_key,
    fileId: row.file_id,
    submissionId: row.submission_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    claimedAt: row.claimed_at,
  };
}

function requireLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  return limit;
}

export function createFormFiles(deps: {
  readonly sql: Sql;
  readonly port: FormFilesPort;
  readonly clock: FormClock;
  readonly newId?: () => string;
}): FormFiles {
  const { sql, port, clock } = deps;
  const makeId = deps.newId ?? newId;

  return {
    async insertToken(scope, input) {
      requireScope(scope);
      const id = requireUuid(input.id ?? makeId());
      const formId = requireUuid(input.formId);
      const versionId = requireUuid(input.versionId);
      const fieldKey = requireUuid(input.fieldKey);
      const fileId = requireUuid(input.fileId);
      const now = clock.now();
      const expiresAt = new Date(now.getTime() + FORM_TOKEN_LIFE_MS);
      return withAppTransaction(sql, scope, async (tx) => {
        // As a submit does: an upload that raced a delete of the form waits, and finds no form.
        const held = await tx`
          select 1 from app.forms
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${formId}::uuid
          for share
        `;
        if (held.length === 0) {
          throw new FormsError("not_found");
        }
        const rows = await tx<TokenRow[]>`
          insert into app.form_submission_files
            (org_id, community_id, id, form_id, version_id, field_key, file_id, created_at, expires_at)
          values
            (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${formId}::uuid,
             ${versionId}::uuid, ${fieldKey}::uuid, ${fileId}::uuid, ${now}, ${expiresAt})
          returning id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new Error("token insert returned no row");
        }
        return toToken(row);
      });
    },

    async prepareAttach(scope, fileId) {
      requireScope(scope);
      return port.prepareAttach(scope, requireUuid(fileId));
    },

    async deleteUploadSource(scope, fileId) {
      requireScope(scope);
      return port.deleteUploadSource(scope, requireUuid(fileId));
    },

    async readToken(scope, tokenId) {
      requireScope(scope);
      const id = requireUuid(tokenId);
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<TokenRow[]>`
          select id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at
          from app.form_submission_files
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
        `;
        const row = rows[0];
        return row === undefined ? null : toToken(row);
      });
    },

    async countLiveUnclaimed(scope) {
      requireScope(scope);
      const now = clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx.unsafe<{ n: number }[]>(LIVE_UNCLAIMED_COUNT, [
          scope.orgId,
          scope.communityId,
          now,
        ]);
        return rows[0]?.n ?? 0;
      });
    },

    async releaseFiles(scope, options) {
      requireScope(scope);
      const limit = requireLimit(options.limit);
      const now = clock.now();
      // A deleted form's rows too: an enquiry erased from it leaves a released file, and that must
      // not wait out the 30 days. A file its enquiry still holds is never selected.
      const released = await withDeletedItemsTransaction(sql, scope, async (tx: AppTransaction) => {
        const rows = await tx.unsafe<{ file_id: string }[]>(RELEASE_SELECT, [
          scope.orgId,
          scope.communityId,
          now,
          limit,
        ]);
        for (const row of rows) {
          await port.discard(tx, scope, row.file_id);
        }
        return rows.length;
      });
      // After the transaction: no store call runs while the marking transaction is open.
      await port.sweepStale(scope, { limit, now });
      return released;
    },
  };
}

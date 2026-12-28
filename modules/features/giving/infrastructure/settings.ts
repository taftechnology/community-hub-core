import type { Sql } from "postgres";

import { withAppTransaction, type AppTransaction } from "@community-hub/db";

import { GivingError } from "../domain/error.js";
import {
  STATUS_REFRESH_INTERVAL_MS,
  validateSettings,
  type AccountState,
  type SettingsInput,
} from "../domain/settings.js";

export interface SettingsScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface SettingsRecord extends SettingsInput {
  readonly providerAccountId: string | null;
  readonly accountStatus: AccountState;
  readonly requirementsDue: number;
  readonly statusCheckedAt: Date | null;
}

export interface SettingsWriteHooks {
  /** Runs in the same transaction as the write. A throw rolls the write back. */
  readonly onCommitting?: (tx: AppTransaction) => Promise<void>;
}

export interface SettingsRepositoryDeps {
  readonly sql: Sql;
  readonly now?: () => Date;
}

export interface SettingsRepository {
  get(scope: SettingsScope): Promise<SettingsRecord>;
  save(
    scope: SettingsScope,
    input: SettingsInput,
    hooks?: SettingsWriteHooks,
  ): Promise<SettingsRecord>;
  /** Records the connected account's id once. A different id for a community that has one is refused. */
  recordAccount(scope: SettingsScope, providerAccountId: string): Promise<void>;
  /**
   * Takes the right to refresh the status. True at most once a minute per community; false means a
   * refresh ran less than a minute ago and the stored status stands.
   */
  claimRefresh(scope: SettingsScope): Promise<boolean>;
  applyStatus(
    scope: SettingsScope,
    status: { accountStatus: AccountState; requirementsDue: number },
  ): Promise<void>;
  /** True when the community's account is Ready. */
  isReady(scope: SettingsScope): Promise<boolean>;
}

type Row = {
  provider_account_id: string | null;
  account_status: AccountState;
  requirements_due: number;
  status_checked_at: Date | null;
  legal_name: string | null;
  abn: string | null;
  is_dgr: boolean;
  receipt_prefix: string;
  wording: string | null;
  use_default_wording: boolean;
};

const DEFAULTS: SettingsRecord = {
  providerAccountId: null,
  accountStatus: "not_set_up",
  requirementsDue: 0,
  statusCheckedAt: null,
  legalName: null,
  abn: null,
  isDgr: false,
  receiptPrefix: "R",
  wording: null,
  useDefaultWording: true,
};

function toRecord(row: Row): SettingsRecord {
  return {
    providerAccountId: row.provider_account_id,
    accountStatus: row.account_status,
    requirementsDue: row.requirements_due,
    statusCheckedAt: row.status_checked_at,
    legalName: row.legal_name,
    abn: row.abn,
    isDgr: row.is_dgr,
    receiptPrefix: row.receipt_prefix,
    wording: row.wording,
    useDefaultWording: row.use_default_wording,
  };
}

/** Who the parish's receipts say it is, inside the caller's transaction. */
export async function readReceiptIdentityIn(
  tx: AppTransaction,
  scope: SettingsScope,
): Promise<{ legalName: string | null; abn: string | null }> {
  const [row] = await tx<{ legal_name: string | null; abn: string | null }[]>`
    select legal_name, abn from app.giving_settings
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  return { legalName: row?.legal_name ?? null, abn: row?.abn ?? null };
}

export function createSettingsRepository(deps: SettingsRepositoryDeps): SettingsRepository {
  const now = deps.now ?? (() => new Date());

  async function ensureRow(tx: AppTransaction, scope: SettingsScope): Promise<void> {
    await tx`
      insert into app.giving_settings (org_id, community_id)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid)
      on conflict do nothing
    `;
  }

  async function read(tx: AppTransaction, scope: SettingsScope): Promise<SettingsRecord> {
    const rows = await tx<Row[]>`
      select provider_account_id, account_status, requirements_due, status_checked_at,
             legal_name, abn, is_dgr, receipt_prefix, wording, use_default_wording
      from app.giving_settings
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    const row = rows[0];
    return row === undefined ? DEFAULTS : toRecord(row);
  }

  return {
    get: (scope) => withAppTransaction(deps.sql, scope, (tx) => read(tx, scope)),

    async save(scope, input, hooks) {
      const fields = validateSettings(input);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await ensureRow(tx, scope);
        await tx`
          update app.giving_settings
          set legal_name = ${fields.legalName}, abn = ${fields.abn}, is_dgr = ${fields.isDgr},
              receipt_prefix = ${fields.receiptPrefix}, wording = ${fields.wording},
              use_default_wording = ${fields.useDefaultWording}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        `;
        await hooks?.onCommitting?.(tx);
        return read(tx, scope);
      });
    },

    async recordAccount(scope, providerAccountId) {
      await withAppTransaction(deps.sql, scope, async (tx) => {
        await ensureRow(tx, scope);
        const rows = await tx<{ provider_account_id: string | null }[]>`
          select provider_account_id from app.giving_settings
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          for update
        `;
        const held = rows[0]?.provider_account_id ?? null;
        if (held !== null && held !== providerAccountId) {
          throw new GivingError("invalid_input");
        }
        if (held === null) {
          await tx`
            update app.giving_settings
            set provider_account_id = ${providerAccountId}, account_status = 'in_progress'
            where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          `;
        }
      });
    },

    async claimRefresh(scope) {
      const at = now();
      const earliest = new Date(at.getTime() - STATUS_REFRESH_INTERVAL_MS);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await ensureRow(tx, scope);
        const claimed = await tx`
          update app.giving_settings
          set status_checked_at = ${at}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and (status_checked_at is null or status_checked_at <= ${earliest})
          returning 1
        `;
        return claimed.length > 0;
      });
    },

    async applyStatus(scope, status) {
      await withAppTransaction(deps.sql, scope, async (tx) => {
        await ensureRow(tx, scope);
        await tx`
          update app.giving_settings
          set account_status = ${status.accountStatus}, requirements_due = ${status.requirementsDue}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        `;
      });
    },

    async isReady(scope) {
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx<{ ok: boolean }[]>`
          select (account_status = 'ready') as ok from app.giving_settings
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        `;
        return rows[0]?.ok === true;
      });
    },
  };
}

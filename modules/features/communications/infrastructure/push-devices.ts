import { newId, type AppTransaction } from "@community-hub/db";

import { PUSH_PLATFORMS } from "../db/schema.js";
import { BroadcastsError } from "../domain/error.js";
import type { AudienceScope } from "./audience.js";

// The phones that said yes to notifications, one row a phone a community (spec
// docs/specs/2026-12-24-push-and-inbox.md, "The switch in the app"). A token is never put in an
// error, a log line or an audit row, and nothing here logs.

const PER_PERSON_MAX = 10;
const NEW_PER_DAY_MAX = 2_000;
const DAY_MS = 86_400_000;
// Printable, with no spaces.
const TOKEN = /^[\x21-\x7e]{1,1024}$/;

export interface PushDeviceKey {
  appKey: string;
  platform: unknown;
  token: unknown;
  // The token the phone had before Apple or Google gave it this one.
  previousToken?: unknown;
}

export interface SavePushDeviceInput extends PushDeviceKey {
  // The signed-in person's contact; null when signed out, which clears the link.
  personId: string | null;
  // Whether a phone that isn't saved yet may be added: signed in, or the check passed.
  mayAdd: boolean;
  now: Date;
}

// A phone already saved is never refused: when the person has ten others it stays, linked to
// nobody. The three refusals are for a phone that isn't saved yet, and write nothing.
export type SavePushDeviceResult = "saved" | "check_required" | "person_limit" | "daily_limit";

function parseKey(input: PushDeviceKey) {
  const platform = PUSH_PLATFORMS.find((candidate) => candidate === input.platform);
  const valid = (value: unknown): value is string => typeof value === "string" && TOKEN.test(value);
  const { token, previousToken } = input;
  if (
    platform === undefined ||
    input.appKey === "" ||
    !valid(token) ||
    (previousToken !== undefined && !valid(previousToken))
  ) {
    throw new BroadcastsError("invalid_input");
  }
  return {
    appKey: input.appKey,
    platform,
    token,
    previous: previousToken === token ? undefined : previousToken,
  };
}

// Saves a yes, inside the caller's transaction.
export async function savePushDevice(
  tx: AppTransaction,
  scope: AudienceScope,
  input: SavePushDeviceInput,
): Promise<SavePushDeviceResult> {
  const { appKey, platform, token, previous } = parseKey(input);
  const { personId, now } = input;

  // A community's phones take turns until this transaction ends, so two requests can't both
  // count before either has written.
  await tx`select pg_advisory_xact_lock(hashtextextended(${`push:${scope.communityId}`}, 0))`;

  const phone = tx`
    org_id = ${scope.orgId}::uuid
    and community_id = ${scope.communityId}::uuid
    and app_key = ${appKey}
    and platform = ${platform}
  `;
  const find = async (value: string) => {
    const rows = await tx<{ id: string; person_id: string | null }[]>`
      select id::text as id, person_id::text as person_id from app.push_devices
      where ${phone} and token = ${value}
      for update
    `;
    return rows[0];
  };
  const current = await find(token);
  const old = previous === undefined ? undefined : await find(previous);
  const saved = current ?? old;
  if (saved === undefined && !input.mayAdd) {
    return "check_required";
  }

  let full = false;
  if (personId !== null && saved?.person_id !== personId) {
    const [linked] = await tx<{ n: number }[]>`
      select count(*)::int as n from app.push_devices
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and person_id = ${personId}::uuid
    `;
    full = linked!.n >= PER_PERSON_MAX;
  }

  if (saved === undefined) {
    if (full) {
      return "person_limit";
    }
    const [added] = await tx<{ n: number }[]>`
      select count(*)::int as n from app.push_devices
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and opted_in_at > ${new Date(now.getTime() - DAY_MS)}
    `;
    if (added!.n >= NEW_PER_DAY_MAX) {
      return "daily_limit";
    }
    await tx`
      insert into app.push_devices
        (org_id, community_id, id, app_key, platform, token, person_id, opted_in_at,
         last_seen_at)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid, ${appKey},
        ${platform}, ${token}, ${personId}::uuid, ${now}, ${now})
    `;
    return "saved";
  }

  if (current !== undefined && old !== undefined) {
    await tx`delete from app.push_devices where ${phone} and id = ${old.id}::uuid`;
  }
  // Whoever it was linked to before, it is not theirs now.
  await tx`
    update app.push_devices
    set token = ${token}, person_id = ${full ? null : personId}::uuid, last_seen_at = ${now}
    where ${phone} and id = ${saved.id}::uuid
  `;
  return "saved";
}

// A no: the phone's row goes, under its new token or its old one. A first no finds nothing.
export async function removePushDevice(
  tx: AppTransaction,
  scope: AudienceScope,
  input: PushDeviceKey,
): Promise<void> {
  const { appKey, platform, token, previous } = parseKey(input);
  await tx`
    delete from app.push_devices
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and app_key = ${appKey}
      and platform = ${platform}
      and token = any(${previous === undefined ? [token] : [token, previous]}::text[])
  `;
}

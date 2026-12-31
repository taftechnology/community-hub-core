import { isUuid } from "../domain/community-input.js";
import { inTransaction, type PlatformDb } from "./community-writes.js";

// The platform-role reads and writes of the website template library. The zip waits here in pieces
// only until it has been sent on: whoever serves the templates keeps the file.

export type WebsiteTemplateStatus = "sending" | "checking" | "ready" | "failed";
export type WebsiteTemplateFault = "refused" | "check_failed" | "unreachable" | "interrupted";

export type WebsiteTemplateRow = {
  id: string;
  name: string;
  fileName: string;
  state: WebsiteTemplateStatus;
  problem: WebsiteTemplateFault | null;
  detail: string | null;
  providerTemplateId: string | null;
  hasCover: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/** An upload nobody finished. */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;
/** Longer than sending 64 MB may take, so the service that was sending it has stopped. */
const INTERRUPTED_AFTER_MS = 5 * 60 * 1000;
const MAX_DETAIL = 500;

export async function addWebsiteTemplate(
  db: PlatformDb,
  input: {
    id: string;
    name: string;
    fileName: string;
    sizeBytes: number;
    cover: Uint8Array | null;
    operatorEventId: string;
    now: Date;
  },
): Promise<void> {
  await db`
    insert into platform.website_templates
      (id, name, file_name, size_bytes, cover, operator_event_id, created_at, updated_at)
    values (${input.id}, ${input.name}, ${input.fileName}, ${input.sizeBytes}, ${input.cover},
            ${input.operatorEventId}, ${input.now}, ${input.now})
  `;
}

/** Saves one piece of an upload that is still open. Sending the same piece again is harmless. */
export async function saveWebsiteTemplatePiece(
  db: PlatformDb,
  input: { id: string; position: number; bytes: Uint8Array; pieceBytes: number; now: Date },
): Promise<"saved" | "not_found" | "wrong_size"> {
  return inTransaction(db, async (tx) => {
    const [open] = await tx<{ size_bytes: number }[]>`
      update platform.website_templates set updated_at = ${input.now}
      where id = ${input.id} and state = 'receiving'
      returning size_bytes
    `;
    if (open === undefined) {
      return "not_found";
    }
    const left = open.size_bytes - input.position * input.pieceBytes;
    if (input.bytes.byteLength !== Math.min(input.pieceBytes, left)) {
      return "wrong_size";
    }
    await tx`
      insert into platform.website_template_pieces (template_id, position, bytes)
      values (${input.id}, ${input.position}, ${input.bytes})
      on conflict (template_id, position) do update set bytes = excluded.bytes
    `;
    return "saved";
  });
}

export async function isWebsiteTemplateBusy(db: PlatformDb): Promise<boolean> {
  const rows = await db`
    select 1 from platform.website_templates where state in ('sending', 'checking') limit 1
  `;
  return rows.length > 0;
}

/**
 * Closes the upload, for one caller only. One template is sent and checked at a time. `already` is
 * the answer to a repeated call whose first answer was lost.
 */
export async function claimWebsiteTemplate(
  db: PlatformDb,
  input: { id: string; now: Date },
): Promise<
  | { result: "claimed"; name: string; sizeBytes: number }
  | { result: "already" | "not_found" | "incomplete" | "busy" }
> {
  return inTransaction(db, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended('platform-website-templates', 0))`;
    const [row] = await tx<{ name: string; state: string; size_bytes: number; held: number }[]>`
      select t.name, t.state, t.size_bytes,
             (select coalesce(sum(octet_length(p.bytes)), 0)::int
                from platform.website_template_pieces p where p.template_id = t.id) as held
      from platform.website_templates t where t.id = ${input.id}
    `;
    if (row === undefined) return { result: "not_found" };
    if (row.state !== "receiving") return { result: "already" };
    if (row.held !== row.size_bytes) return { result: "incomplete" };
    if (await isWebsiteTemplateBusy(tx)) return { result: "busy" };
    await tx`
      update platform.website_templates set state = 'sending', updated_at = ${input.now}
      where id = ${input.id}
    `;
    return { result: "claimed", name: row.name, sizeBytes: row.size_bytes };
  });
}

/** Puts the file together, one piece at a time. Null when a piece is missing. */
export async function readWebsiteTemplateFile(
  db: PlatformDb,
  input: { id: string; sizeBytes: number; pieceBytes: number },
): Promise<Uint8Array | null> {
  const file = new Uint8Array(input.sizeBytes);
  for (let position = 0; position * input.pieceBytes < input.sizeBytes; position += 1) {
    const [piece] = await db<{ bytes: Uint8Array }[]>`
      select bytes from platform.website_template_pieces
      where template_id = ${input.id} and position = ${position}
    `;
    if (piece === undefined) {
      return null;
    }
    file.set(piece.bytes, position * input.pieceBytes);
  }
  return file;
}

export async function markWebsiteTemplateChecking(
  db: PlatformDb,
  input: { id: string; providerTemplateId: string; now: Date },
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await tx`
      update platform.website_templates
      set state = 'checking', provider_template_id = ${input.providerTemplateId},
          problem = null, detail = null, updated_at = ${input.now}
      where id = ${input.id}
    `;
    await tx`delete from platform.website_template_pieces where template_id = ${input.id}`;
  });
}

export async function markWebsiteTemplateReady(
  db: PlatformDb,
  input: { id: string; now: Date },
): Promise<void> {
  await db`
    update platform.website_templates set state = 'ready', updated_at = ${input.now}
    where id = ${input.id} and state = 'checking'
  `;
}

export async function markWebsiteTemplateFailed(
  db: PlatformDb,
  input: { id: string; problem: WebsiteTemplateFault; detail: string | null; now: Date },
): Promise<void> {
  const detail = input.detail?.trim().slice(0, MAX_DETAIL) || null;
  await inTransaction(db, async (tx) => {
    await tx`
      update platform.website_templates
      set state = 'failed', problem = ${input.problem}, detail = ${detail},
          updated_at = ${input.now}
      where id = ${input.id} and state in ('sending', 'checking')
    `;
    await tx`delete from platform.website_template_pieces where template_id = ${input.id}`;
  });
}

/** Removes uploads nobody finished, and fails the one that was being sent when the service stopped. */
export async function sweepWebsiteTemplates(db: PlatformDb, now: Date): Promise<void> {
  await db`
    delete from platform.website_templates
    where state = 'receiving' and updated_at < ${new Date(now.getTime() - ABANDONED_AFTER_MS)}
  `;
  const stopped = await db<{ id: string }[]>`
    select id from platform.website_templates
    where state = 'sending' and updated_at < ${new Date(now.getTime() - INTERRUPTED_AFTER_MS)}
  `;
  for (const { id } of stopped) {
    await markWebsiteTemplateFailed(db, { id, problem: "interrupted", detail: null, now });
  }
}

/** The library, newest first. An upload that is still open is not in it. */
export async function listWebsiteTemplates(db: PlatformDb): Promise<WebsiteTemplateRow[]> {
  return db<WebsiteTemplateRow[]>`
    select id, name, file_name as "fileName", state, problem, detail,
           provider_template_id as "providerTemplateId", cover is not null as "hasCover",
           created_at as "createdAt", updated_at as "updatedAt"
    from platform.website_templates
    where state <> 'receiving'
    order by created_at desc, id desc
  `;
}

/** One template of the library. An upload that is still open is not in it. */
export async function findWebsiteTemplate(
  db: PlatformDb,
  id: string,
): Promise<Pick<WebsiteTemplateRow, "name" | "state" | "providerTemplateId"> | null> {
  const [row] = await db<Pick<WebsiteTemplateRow, "name" | "state" | "providerTemplateId">[]>`
    select name, state, provider_template_id as "providerTemplateId"
    from platform.website_templates where id = ${id} and state <> 'receiving'
  `;
  return row ?? null;
}

/** Changes the name, and the cover when one is given: null takes it away. */
export async function updateWebsiteTemplate(
  db: PlatformDb,
  input: { id: string; name: string; cover?: Uint8Array | null | undefined; now: Date },
): Promise<void> {
  await db`
    update platform.website_templates
    set name = ${input.name}, updated_at = ${input.now},
        cover = ${input.cover === undefined ? db`cover` : db`${input.cover}`}
    where id = ${input.id}
  `;
}

export async function deleteWebsiteTemplate(db: PlatformDb, id: string): Promise<void> {
  await db`delete from platform.website_templates where id = ${id}`;
}

export async function readWebsiteTemplateCover(
  db: PlatformDb,
  id: string,
): Promise<Uint8Array | null> {
  if (!isUuid(id)) {
    return null;
  }
  const [row] = await db<{ cover: Uint8Array | null }[]>`
    select cover from platform.website_templates where id = ${id}
  `;
  return row?.cover ?? null;
}

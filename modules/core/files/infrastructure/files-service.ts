import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import { FileRejected, FilesError, type FileRejectedReason } from "../domain/error.js";
import {
  dispositionFor,
  downloadExtensionFor,
  extensionFor,
  fileKey,
  isPublicKey,
  publicKey,
  uploadKey,
  type KeyScope,
} from "../domain/keys.js";
import { jpegLocation } from "../domain/jpeg-location.js";
import {
  allowsPublicCopy,
  purposeRule,
  requiredPermissions,
  type FilePurpose,
} from "../domain/purposes.js";
import { checkContent, readPlan, TEXT_WINDOW_BYTES } from "../domain/signature.js";
import type {
  FilesLogEvent,
  FilesLogger,
  ObjectStore,
  PresignedPost,
  PublicFileCdn,
} from "../ports.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POST_EXPIRES_SECONDS = 600;
const OPEN_EXPIRES_SECONDS = 300;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
/** How long a drain leaves a public copy alone while the save that made it may still commit. */
const INTENT_GRACE_MS = 15 * 60 * 1000;
export const DOWNLOAD_FILENAME = "bulletin.pdf";
export const PUBLIC_CACHE_CONTROL = "public, max-age=3600";

/** The name a browser saves a file under: fixed, and never the uploader's. */
function downloadName(purpose: string, contentType: string): string {
  if (purpose === "record_document" || purpose === "volunteer_document") {
    // Several types, each saved with its own ending.
    return `document.${downloadExtensionFor(contentType) ?? "pdf"}`;
  }
  const fixed = purposeRule(purpose)?.downloadName;
  if (fixed !== undefined) {
    return fixed;
  }
  const extension = extensionFor(contentType);
  return extension === null || extension === "pdf" ? DOWNLOAD_FILENAME : `logo.${extension}`;
}

/** A signed-in staff user, with the permissions the route resolved for that user. */
export interface UserFileActor {
  readonly userId: string;
  readonly permissions: readonly string[];
}

/** A signed-out visitor (the public form upload). It holds no user id and no permission. */
export interface VisitorFileActor {
  readonly kind: "visitor";
}

export type FileActor = UserFileActor | VisitorFileActor;

function isVisitor(actor: FileActor): actor is VisitorFileActor {
  return "kind" in actor && actor.kind === "visitor";
}

export interface FilesServiceDeps {
  readonly sql: Sql;
  readonly store: ObjectStore;
  readonly cdn: PublicFileCdn;
  readonly logger?: FilesLogger;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Source of the unguessable id in a public copy's key. */
  readonly randomId?: () => string;
}

export interface CreateUploadInput {
  readonly purpose: string;
  readonly contentType: string;
  readonly size: number;
  /**
   * `false` runs no sweep first, for a caller that runs its own bounded release. `{ limit }` sweeps
   * at most that many rows. Left out, the sweep is unbounded, as it always was.
   */
  readonly sweep?: false | { readonly limit: number };
}

/** The options of `sweepStale`: a limit (left out, unbounded) and the instant (left out, the clock). */
export interface SweepOptions {
  readonly limit?: number;
  readonly now?: Date;
}

interface Removal {
  readonly id: string;
  /** The status before the removal marked the row. */
  readonly status: string;
}

export interface CreatedUpload {
  readonly uploadId: string;
  readonly post: PresignedPost;
}

/**
 * The facts of a checked file, read from its `files` row (A20): the content type that the signature
 * check matched and the size of the object that was checked. Never the values a request declared.
 */
export interface VerifiedFile {
  readonly fileId: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/** The outcome of removing an upload's source object. It never throws: a failure is its class. */
export type UploadSourceOutcome =
  { readonly ok: true } | { readonly ok: false; readonly errorClass: string };

export type Scope = KeyScope;

/**
 * The options of `openUrl`. `purpose` must equal the row's purpose when given, and is required for
 * a restricted purpose, whose cache header is always `no-store`. `filename` applies to a form
 * attachment only: its name is the caller's fixed name, which must end in the verified type's
 * extension.
 */
export interface OpenOptions {
  readonly purpose?: FilePurpose;
  readonly expiresSeconds?: number;
  readonly filename?: string;
  readonly cacheControl?: string;
}

const FORM_ATTACHMENT = "form_attachment";
const FIXED_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * The download name of a form attachment: the caller's fixed name, which must be a plain name that
 * ends in the extension of the verified content type. The visitor's own name is never used.
 */
function fixedFormName(name: string | undefined, contentType: string): string {
  const extension = downloadExtensionFor(contentType);
  if (
    name === undefined ||
    extension === null ||
    !FIXED_NAME_RE.test(name) ||
    !name.endsWith(`.${extension}`)
  ) {
    throw new FilesError("invalid_input");
  }
  return name;
}

/** A restricted file is never cached; any other purpose's link takes the caller's header, if any. */
function cacheHeader(
  restricted: boolean,
  cacheControl: string | undefined,
): { cacheControl?: string } {
  if (restricted) {
    return { cacheControl: "no-store" };
  }
  return cacheControl === undefined ? {} : { cacheControl };
}

interface FileRow {
  id: string;
  purpose: string;
  content_type: string;
  size_bytes: string | number;
  status: "pending" | "checked" | "ready" | "discarded";
  etag: string | null;
  created_by: string | null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function createFilesService(deps: FilesServiceDeps) {
  const { sql, store, cdn } = deps;
  const now = deps.now ?? (() => new Date());
  const makeId = deps.newId ?? newId;
  const randomId = deps.randomId ?? randomUUID;

  function log(event: FilesLogEvent): void {
    try {
      deps.logger?.log(event);
    } catch {
      // Logging never breaks a file operation.
    }
  }

  function assertScope(scope: Scope): void {
    if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
      throw new FilesError("invalid_input");
    }
  }

  /**
   * The visitor actor may create and complete a purpose that allows a visitor upload, and nothing
   * else. A user actor needs the purpose's permission, and holds none for a null permission.
   */
  function requirePermission(actor: FileActor, purpose: string): void {
    const rule = purposeRule(purpose);
    if (rule === null) {
      throw new FilesError("invalid_input");
    }
    if (isVisitor(actor)) {
      if (rule.visitorUpload === true) {
        return;
      }
      throw new FilesError("forbidden");
    }
    const needed = requiredPermissions(rule);
    if (!isUuid(actor.userId) || needed === null) {
      throw new FilesError("forbidden");
    }
    if (!needed.every((permission) => actor.permissions.includes(permission))) {
      throw new FilesError("forbidden");
    }
  }

  async function loadRow(
    tx: AppTransaction,
    scope: Scope,
    fileId: string,
    lock: boolean,
  ): Promise<FileRow | null> {
    if (!isUuid(fileId)) {
      return null;
    }
    // Row level security is the enforcement; the predicates are defence in depth.
    const rows = lock
      ? await tx<FileRow[]>`
          select id, purpose, content_type, size_bytes, status, etag, created_by
          from app.files
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${fileId}::uuid
          for update
        `
      : await tx<FileRow[]>`
          select id, purpose, content_type, size_bytes, status, etag, created_by
          from app.files
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${fileId}::uuid
        `;
    return rows[0] ?? null;
  }

  /**
   * Refuses a row that is still pending by deleting it. A checked row may already have a files/ copy
   * (an earlier attach made it), so it is marked discarded instead, and the sweep removes both keys
   * and the row (A27 L1). Returns whether the row was deleted or marked; a ready row is neither (A26).
   */
  async function deleteRow(scope: Scope, fileId: string): Promise<boolean> {
    const changed = await withAppTransaction(sql, scope, async (tx) => {
      const deleted = await tx<{ id: string }[]>`
        delete from app.files
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${fileId}::uuid
          and status = 'pending'
        returning id
      `;
      if (deleted.length > 0) {
        return deleted.length;
      }
      const marked = await tx<{ id: string }[]>`
        update app.files
        set status = 'discarded', updated_at = ${now()}
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${fileId}::uuid
          and status = 'checked'
        returning id
      `;
      return marked.length;
    });
    return changed > 0;
  }

  /**
   * Refuses a file whose upload or attach failed. A row that a saved attach has made ready is kept,
   * with its object, and its verified facts are returned, so a late duplicate replays its answer
   * (A26). Otherwise the row is deleted (pending) or marked discarded (checked, A27 L1), and, when
   * asked, its uploads/ source is removed, and the refusal is thrown.
   */
  async function reject(
    scope: Scope,
    row: FileRow,
    reason: FileRejectedReason,
    removeObject: boolean,
  ): Promise<FileRow> {
    if (!(await deleteRow(scope, row.id))) {
      const current = await withAppTransaction(sql, scope, (tx) =>
        loadRow(tx, scope, row.id, false),
      );
      if (current?.status === "ready") {
        return current;
      }
    }
    if (removeObject) {
      try {
        await store.delete(uploadKey(scope, row.id));
      } catch {
        // The one-day lifecycle rule removes what is left in uploads/.
      }
    }
    log({
      event: "files.upload.rejected",
      fileId: row.id,
      purpose: row.purpose,
      outcome: `rejected:${reason}`,
    });
    throw new FileRejected(reason);
  }

  async function createUpload(
    scope: Scope,
    actor: FileActor,
    input: CreateUploadInput,
  ): Promise<CreatedUpload> {
    assertScope(scope);
    requirePermission(actor, input.purpose);
    const rule = purposeRule(input.purpose);
    if (
      rule === null ||
      !rule.contentTypes.includes(input.contentType) ||
      !Number.isInteger(input.size) ||
      input.size < 1 ||
      input.size > rule.maxBytes
    ) {
      throw new FilesError("invalid_input");
    }

    if (input.sweep !== false) {
      try {
        await sweepStale(scope, input.sweep === undefined ? {} : { limit: input.sweep.limit });
      } catch (error) {
        log({ event: "files.sweep.failed", outcome: "error", errorClass: errorClass(error) });
      }
    }

    const uploadId = makeId();
    const key = uploadKey(scope, uploadId);
    const at = now();
    // A visitor's upload has no user, so created_by is null.
    const createdBy = isVisitor(actor) ? null : actor.userId;
    await withAppTransaction(sql, scope, async (tx) => {
      await tx`
        insert into app.files (
          org_id, community_id, id, purpose, content_type, size_bytes,
          status, etag, object_key, created_by, created_at, updated_at
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${uploadId}::uuid,
          ${input.purpose}, ${input.contentType}, ${input.size},
          'pending', null, ${key}, ${createdBy}::uuid, ${at}, ${at}
        )
      `;
    });

    const post = await store.presignPost({
      key,
      contentType: input.contentType,
      minBytes: 1,
      maxBytes: rule.maxBytes,
      expiresSeconds: POST_EXPIRES_SECONDS,
    });
    log({
      event: "files.upload.created",
      fileId: uploadId,
      purpose: input.purpose,
      size: input.size,
      outcome: "ok",
    });
    return { uploadId, post };
  }

  /**
   * The stored purpose of an upload of this community, or null. It checks no permission: a route
   * asks it which module's rules apply, and `completeUpload` still checks the caller.
   */
  async function uploadPurpose(scope: Scope, uploadId: string): Promise<string | null> {
    assertScope(scope);
    const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, uploadId, false));
    return row?.purpose ?? null;
  }

  async function completeUpload(scope: Scope, actor: FileActor, uploadId: string): Promise<string> {
    assertScope(scope);
    const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, uploadId, false));
    if (row === null || row.status === "discarded") {
      throw new FilesError("not_found");
    }
    requirePermission(actor, row.purpose);
    if (row.status === "checked" || row.status === "ready") {
      return row.id;
    }

    const rule = purposeRule(row.purpose);
    if (rule === null) {
      throw new FilesError("invalid_input");
    }
    const key = uploadKey(scope, row.id);
    const refuse = async (reason: FileRejectedReason, removeObject: boolean): Promise<string> =>
      (await reject(scope, row, reason, removeObject)).id;

    const head = await store.head(key);
    if (head.status === "missing") {
      return refuse("missing", false);
    }
    if (head.size < 1 || head.size > rule.maxBytes) {
      return refuse("too_large", true);
    }
    if (head.etag === "") {
      // No copy is ever made without IfMatch, so an object with no ETag is refused.
      throw new FilesError("store_failed");
    }
    // Every read is pinned to the ETag recorded below: the bytes checked are the bytes that are
    // recorded. What is read depends on the declared type (spec, C. Uploads), never on the name.
    const plan = readPlan(row.content_type);
    if (plan === null) {
      return refuse("wrong_type", true);
    }
    const window = rule.noLocation === true ? TEXT_WINDOW_BYTES : plan.head;
    const prefix = await store.readPrefix(key, window, head.etag);
    if (prefix.status === "changed") {
      return refuse("changed", true);
    }
    let tail: Uint8Array = new Uint8Array(0);
    if (plan.tail > 0) {
      const range = await store.readRange(
        key,
        { suffix: Math.min(head.size, plan.tail) },
        { ifMatchEtag: head.etag },
      );
      if (range.status === "changed") {
        return refuse("changed", true);
      }
      tail = range.bytes;
    }
    const signature = prefix.bytes.subarray(0, plan.head);
    if (
      !checkContent(row.content_type, { size: head.size, head: signature, tail }) ||
      (rule.noLocation === true && jpegLocation(prefix.bytes) !== "none")
    ) {
      return refuse("wrong_type", true);
    }

    const at = now();
    const updated = await withAppTransaction(sql, scope, async (tx) => {
      const rows = await tx<{ id: string }[]>`
        update app.files
        set status = 'checked', etag = ${head.etag}, size_bytes = ${head.size}, updated_at = ${at}
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${row.id}::uuid
          and status = 'pending'
        returning id
      `;
      return rows.length;
    });
    if (updated === 0) {
      // A concurrent complete won. The row is checked, ready or gone.
      const again = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, row.id, false));
      if (again === null || again.status === "discarded") {
        throw new FilesError("not_found");
      }
    }
    log({
      event: "files.upload.checked",
      fileId: row.id,
      purpose: row.purpose,
      size: head.size,
      outcome: "ok",
    });
    return row.id;
  }

  /** The verified facts of a row: the type its signature matched and the size of the checked object. */
  function verifiedOf(row: FileRow): VerifiedFile {
    return { fileId: row.id, contentType: row.content_type, sizeBytes: Number(row.size_bytes) };
  }

  /**
   * Runs before the save transaction. The only S3 work of an attach lives here. Returns the verified
   * facts of the row it checked (A20), so a caller seals what was verified, never what was declared.
   */
  async function prepareAttach(
    scope: Scope,
    fileId: string,
    purpose: FilePurpose,
  ): Promise<VerifiedFile> {
    assertScope(scope);
    const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, fileId, false));
    if (row === null) {
      throw new FilesError("not_found");
    }
    if (row.purpose !== purpose) {
      throw new FilesError("invalid_input");
    }
    if (row.status !== "checked" && row.status !== "ready") {
      throw new FilesError("not_ready");
    }
    if (row.status === "ready") {
      return verifiedOf(row);
    }

    if (row.etag === null || row.etag === "") {
      // A checked file always has an ETag. Without one there is nothing to pin the copy to.
      throw new FilesError("store_failed");
    }
    const target = fileKey(scope, row.id);
    const present = await store.head(target);
    if (present.status === "found") {
      return verifiedOf(row);
    }

    const source = uploadKey(scope, row.id);
    try {
      await store.copy({
        fromKey: source,
        toKey: target,
        ifMatchEtag: row.etag,
      });
    } catch (error) {
      // Tell a changed or vanished source apart from a transient failure.
      let sourceState: Awaited<ReturnType<ObjectStore["head"]>> | null = null;
      try {
        sourceState = await store.head(source);
      } catch {
        sourceState = null;
      }
      if (sourceState?.status === "found" && sourceState.etag !== row.etag) {
        return verifiedOf(await reject(scope, row, "changed", true));
      }
      if (sourceState?.status === "missing") {
        return verifiedOf(await reject(scope, row, "missing", false));
      }
      log({
        event: "files.attach.failed",
        fileId: row.id,
        purpose: row.purpose,
        outcome: "error",
        errorClass: errorClass(error),
      });
      throw new FilesError("store_failed");
    }
    return verifiedOf(row);
  }

  /**
   * Removes the `uploads/<id>` source of a file of this scope, after its save has copied it (A20).
   * Only that object: never `files/<id>`. The file is looked up by id in a short read, which is the
   * scope check (another community's id finds nothing and deletes nothing). The store delete runs
   * with no transaction open. It never throws: a failure is answered as its class and logged by class.
   */
  async function deleteUploadSource(scope: Scope, fileId: string): Promise<UploadSourceOutcome> {
    try {
      assertScope(scope);
      const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, fileId, false));
      if (row === null) {
        return { ok: false, errorClass: "not_found" };
      }
      await store.delete(uploadKey(scope, row.id));
      return { ok: true };
    } catch (error) {
      log({
        event: "files.upload.source_failed",
        fileId,
        outcome: "error",
        errorClass: errorClass(error),
      });
      return { ok: false, errorClass: errorClass(error) };
    }
  }

  /** Runs inside the save transaction. Makes no S3 call. */
  async function claimForAttach(
    tx: AppTransaction,
    scope: Scope,
    fileId: string,
    purpose: FilePurpose,
  ): Promise<void> {
    assertScope(scope);
    const row = await loadRow(tx, scope, fileId, true);
    if (row === null) {
      throw new FilesError("not_found");
    }
    if (row.purpose !== purpose) {
      throw new FilesError("invalid_input");
    }
    if (row.status !== "checked" && row.status !== "ready") {
      throw new FilesError("not_ready");
    }
    await tx`
      update app.files
      set status = 'ready', updated_at = ${now()}
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${fileId}::uuid
    `;
  }

  /** Marks a file for removal, in the transaction that replaces or deletes its bulletin's PDF. */
  async function discard(tx: AppTransaction, scope: Scope, fileId: string): Promise<void> {
    assertScope(scope);
    if (!isUuid(fileId)) {
      throw new FilesError("not_found");
    }
    const rows = await tx<{ id: string }[]>`
      update app.files
      set status = 'discarded', updated_at = ${now()}
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${fileId}::uuid
      returning id
    `;
    if (rows.length === 0) {
      throw new FilesError("not_found");
    }
  }

  /**
   * Removes the files that `select` returns, in three steps. No store call is made inside a
   * transaction, and no claim can take a file once its row is marked.
   *
   * 1. In a transaction: lock the selected rows and mark them `discarded`, then commit. A claim
   *    and a prepare refuse a discarded row, so from here nothing can take the file.
   * 2. Outside any transaction: delete the object under `uploads/`, and under `files/` unless the
   *    file was never copied (status `pending`). A failed delete keeps the row `discarded`, and the
   *    next call tries again.
   * 3. In a second transaction: delete the rows that are still `discarded` and whose objects went.
   */
  async function removeFiles(
    scope: Scope,
    select: (tx: AppTransaction) => Promise<Removal[]>,
  ): Promise<number> {
    const marked = await withAppTransaction(sql, scope, async (tx) => {
      const rows = await select(tx);
      if (rows.length > 0) {
        await tx`
          update app.files
          set status = 'discarded', updated_at = ${now()}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = any(${rows.map((row) => row.id)}::uuid[])
            and status in ('pending', 'checked', 'discarded')
        `;
      }
      return rows;
    });

    const deletable: string[] = [];
    for (const row of marked) {
      try {
        await store.delete(uploadKey(scope, row.id));
        if (row.status !== "pending") {
          await store.delete(fileKey(scope, row.id));
        }
        deletable.push(row.id);
      } catch (error) {
        log({
          event: "files.sweep.object_failed",
          fileId: row.id,
          outcome: "kept",
          errorClass: errorClass(error),
        });
      }
    }
    if (deletable.length === 0) {
      return 0;
    }
    await withAppTransaction(sql, scope, async (tx) => {
      await tx`
        delete from app.files
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and status = 'discarded'
          and id = any(${deletable}::uuid[])
      `;
    });
    log({ event: "files.sweep", outcome: "ok", count: deletable.length });
    return deletable.length;
  }

  /**
   * Removes discarded files, checked files older than 24 hours and pending rows older than 24
   * hours (strictly older), never a ready file. Without a limit it is unbounded; with one, the
   * oldest rows go first. `now` defaults to the clock.
   */
  async function sweepStale(scope: Scope, options: SweepOptions = {}): Promise<number> {
    assertScope(scope);
    const cutoff = new Date((options.now ?? now()).getTime() - STALE_AFTER_MS);
    const limit = options.limit ?? null;
    return removeFiles(
      scope,
      (tx) => tx<Removal[]>`
      select id, status
      from app.files
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and (
          status = 'discarded'
          or (status in ('checked', 'pending') and created_at < ${cutoff})
        )
      order by created_at, id
      limit ${limit}
      for update skip locked
    `,
    );
  }

  /**
   * Removes exactly the given files, unbounded, with the same steps as `sweepStale`. A staff
   * delete calls it after it has marked the files, so every file it collected is gone before it
   * answers. A ready file is left alone.
   */
  async function purgeDiscarded(scope: Scope, fileIds: readonly string[]): Promise<number> {
    assertScope(scope);
    if (!fileIds.every((id) => UUID_RE.test(id))) {
      throw new FilesError("invalid_input");
    }
    if (fileIds.length === 0) {
      return 0;
    }
    const ids = [...fileIds];
    return removeFiles(
      scope,
      (tx) => tx<Removal[]>`
      select id, status
      from app.files
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = any(${ids}::uuid[])
        and status in ('pending', 'checked', 'discarded')
      for update skip locked
    `,
    );
  }

  /** Makes a new, checked file from an existing one, for duplicating a bulletin. */
  async function copyFile(scope: Scope, fileId: string): Promise<string> {
    assertScope(scope);
    const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, fileId, false));
    if (row === null) {
      throw new FilesError("not_found");
    }
    // A visitor's upload is never duplicated: the copy would be a file with no link row.
    if (purposeRule(row.purpose)?.visitorUpload === true) {
      throw new FilesError("invalid_input");
    }
    if (row.status !== "checked" && row.status !== "ready") {
      throw new FilesError("not_ready");
    }
    const newFileId = makeId();
    const target = uploadKey(scope, newFileId);
    // A checked file that was never attached has no files/ copy yet.
    const attached = await store.head(fileKey(scope, row.id));
    let source: string;
    let sourceEtag: string;
    if (attached.status === "found") {
      source = fileKey(scope, row.id);
      sourceEtag = attached.etag;
    } else {
      if (row.etag === null || row.etag === "") {
        throw new FilesError("store_failed");
      }
      source = uploadKey(scope, row.id);
      sourceEtag = row.etag;
    }
    await store.copy({ fromKey: source, toKey: target, ifMatchEtag: sourceEtag });
    const copied = await store.head(target);
    if (copied.status === "missing") {
      throw new FilesError("store_failed");
    }
    const at = now();
    await withAppTransaction(sql, scope, async (tx) => {
      await tx`
        insert into app.files (
          org_id, community_id, id, purpose, content_type, size_bytes,
          status, etag, object_key, created_by, created_at, updated_at
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newFileId}::uuid,
          ${row.purpose}, ${row.content_type}, ${copied.size},
          'checked', ${copied.etag}, ${target}, ${row.created_by}::uuid, ${at}, ${at}
        )
      `;
    });
    log({ event: "files.copied", fileId: newFileId, purpose: row.purpose, outcome: "ok" });
    return newFileId;
  }

  async function readyRow(scope: Scope, fileId: string): Promise<FileRow> {
    assertScope(scope);
    const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, fileId, false));
    if (row === null) {
      throw new FilesError("not_found");
    }
    if (row.status !== "ready") {
      throw new FilesError("not_ready");
    }
    return row;
  }

  /**
   * A short-lived link, shown in the browser or saved. The filename is always fixed. The link lasts
   * five minutes unless the caller names a different lifetime (the parishioner's certificate link
   * lasts fifteen).
   *
   * A form attachment (a visitor's file, restricted) is opened only when the caller names its
   * purpose. Its link is always `no-store`, its name is the caller's fixed name with the extension
   * of the verified type, and it is inline only for the inline list (`dispositionFor`).
   */
  async function openUrl(
    scope: Scope,
    fileId: string,
    disposition: "inline" | "attachment",
    options: OpenOptions = {},
  ): Promise<string> {
    const row = await readyRow(scope, fileId);
    if (options.purpose !== undefined && options.purpose !== row.purpose) {
      throw new FilesError("invalid_input");
    }
    const restricted = purposeRule(row.purpose)?.restricted === true;
    if (restricted && options.purpose !== row.purpose) {
      throw new FilesError("invalid_input");
    }
    let filename = downloadName(row.purpose, row.content_type);
    if (row.purpose === FORM_ATTACHMENT) {
      filename = fixedFormName(options.filename, row.content_type);
    }
    return store.presignGet({
      key: fileKey(scope, row.id),
      expiresSeconds: options.expiresSeconds ?? OPEN_EXPIRES_SECONDS,
      filename,
      contentType: row.content_type,
      disposition: dispositionFor(row.content_type, disposition),
      ...cacheHeader(restricted, options.cacheControl),
    });
  }

  /**
   * Copies a file to the public bucket under a random key. Returns the key. A save publishes
   * before its transaction commits, so a `checked` file qualifies once prepareAttach has put its
   * copy under files/.
   */
  async function publishCopy(scope: Scope, fileId: string): Promise<string> {
    assertScope(scope);
    const row = await withAppTransaction(sql, scope, (tx) => loadRow(tx, scope, fileId, false));
    if (row === null) {
      throw new FilesError("not_found");
    }
    // A purpose with no public copy (a certificate) is refused before anything else, and before any
    // call to the store, whatever the file's status.
    if (!allowsPublicCopy(row.purpose)) {
      throw new FilesError("invalid_input");
    }
    if (row.status !== "checked" && row.status !== "ready") {
      throw new FilesError("not_ready");
    }
    const attached = await store.head(fileKey(scope, row.id));
    if (attached.status === "missing") {
      throw new FilesError("not_ready");
    }
    const extension = extensionFor(row.content_type);
    if (extension === null) {
      throw new FilesError("invalid_input");
    }
    const key = publicKey(randomId(), extension);
    // Write ahead: record the key before the object exists, in its own committed transaction. If
    // the save then fails, or the process dies, a drain removes the copy once the grace passes.
    const intendedAt = now();
    await withAppTransaction(sql, scope, async (tx) => {
      await tx`
        insert into app.public_file_removals (org_id, community_id, object_key, created_at, not_before)
        values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${key}, ${intendedAt},
          ${new Date(intendedAt.getTime() + INTENT_GRACE_MS)}
        )
        on conflict (community_id, object_key) do nothing
      `;
    });
    await store.putPublicCopy({
      ifMatchEtag: attached.etag,
      fromKey: fileKey(scope, row.id),
      toKey: key,
      contentType: row.content_type,
      cacheControl: PUBLIC_CACHE_CONTROL,
    });
    log({ event: "files.public_copy.created", fileId: row.id, outcome: "ok" });
    return key;
  }

  /** Removes a public copy at once, when a commit fails or a promotion race is lost. */
  async function deletePublicCopy(key: string): Promise<void> {
    if (!isPublicKey(key)) {
      throw new FilesError("invalid_input");
    }
    await store.deletePublic(key);
  }

  /**
   * Called in the transaction that records a public copy's key on a bulletin. Deletes the
   * write-ahead record, so the copy is no longer a candidate for removal.
   */
  async function confirmPublicCopy(tx: AppTransaction, scope: Scope, key: string): Promise<void> {
    assertScope(scope);
    if (!isPublicKey(key)) {
      throw new FilesError("invalid_input");
    }
    await tx`
      delete from app.public_file_removals
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and object_key = ${key}
    `;
  }

  /** Queues a public copy for removal, in the caller's transaction. */
  async function queueRemoval(tx: AppTransaction, scope: Scope, key: string): Promise<void> {
    assertScope(scope);
    if (!isPublicKey(key)) {
      throw new FilesError("invalid_input");
    }
    await tx`
      insert into app.public_file_removals (org_id, community_id, object_key, created_at)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${key}, ${now()})
      on conflict (community_id, object_key) do nothing
    `;
  }

  /**
   * Deletes each queued public object, sends one invalidation for all their paths, and deletes
   * the rows. A row whose step failed stays for the next call.
   */
  async function drainRemovals(scope: Scope): Promise<number> {
    assertScope(scope);
    return withAppTransaction(sql, scope, async (tx) => {
      const rows = await tx<{ object_key: string }[]>`
        select object_key
        from app.public_file_removals
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and (not_before is null or not_before <= ${now()})
        order by created_at, object_key
        for update skip locked
      `;
      if (rows.length === 0) {
        return 0;
      }
      const deleted: string[] = [];
      for (const row of rows) {
        try {
          await store.deletePublic(row.object_key);
          deleted.push(row.object_key);
        } catch (error) {
          log({
            event: "files.removal.object_failed",
            outcome: "kept",
            errorClass: errorClass(error),
          });
        }
      }
      if (deleted.length === 0) {
        return 0;
      }
      try {
        await cdn.invalidate(deleted.map((key) => `/${key}`));
      } catch (error) {
        log({
          event: "files.removal.invalidate_failed",
          outcome: "kept",
          errorClass: errorClass(error),
        });
        return 0;
      }
      await tx`
        delete from app.public_file_removals
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and object_key = any(${deleted}::text[])
      `;
      log({ event: "files.removal.drained", outcome: "ok", count: deleted.length });
      return deleted.length;
    });
  }

  return {
    createUpload,
    completeUpload,
    uploadPurpose,
    prepareAttach,
    deleteUploadSource,
    claimForAttach,
    discard,
    sweepStale,
    purgeDiscarded,
    copyFile,
    openUrl,
    publishCopy,
    deletePublicCopy,
    confirmPublicCopy,
    queueRemoval,
    drainRemovals,
  };
}

export type FilesService = ReturnType<typeof createFilesService>;

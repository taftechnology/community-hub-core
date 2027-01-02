import { publicFormSchemaQuery, formSubmitBody } from "@community-hub/contracts/forms";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  claimTokenIn,
  findActiveFormIn,
  FormsError,
  FORMS_LIMITS,
  projectPublicSchema,
  STEP11_TIMEOUT_SQL,
  strippedPhone,
  validateSubmission,
  type ActiveForm,
  type FormContactPort,
  type FormFileToken,
  type FormScope,
  type FormSealer,
  type FormsRateLimiter,
  sealFileEntries,
  type SubmissionsRepository,
  type ValidatedUpload,
  type VerifiedFormFile,
} from "@community-hub/forms";
import { FileRejected, FilesError, type FilesService } from "@community-hub/files";
import { getRequestContext } from "@community-hub/kernel";

import type { Checkout } from "./checkout.js";
import { DeadlineExceeded, withDeadline, type DeadlineRunner } from "./deadline.js";
import type { DeferredTracker } from "./deferred.js";
import { createFormFilesFor } from "./forms-files-port.js";
import type { EntitlementGuardDeps } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import { PUBLIC_FORMS_SCHEMA, PUBLIC_FORMS_SUBMIT } from "./gate.js";
import {
  CLIENT_IP_HEADER,
  bare,
  checkConfig,
  isJsonRequest,
  jsonAnswer,
  limiterHash,
  notFound,
  onApiHostname,
  publicCors,
  rateLimited,
  readJsonBody,
  readOrigin,
  resolvePublicTarget,
  turnstileRefusal,
  unavailable,
  type PublicConfig,
  type TargetTracer,
} from "./public-submit-kit.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "./env.js";
import type { TurnstileVerifier } from "./turnstile.js";

export const FORMS_ENTITLEMENT = "module.forms" as const;

/** What the deferred mail work is told. Personal values stay in memory and are never logged. */
export type FormMailJob = {
  readonly scope: FormScope;
  readonly submissionId: string;
  readonly formId: string;
  readonly formTitle: string;
  readonly isChild: boolean;
  /** The typed address of the form's chosen confirmation field. Adults only; null otherwise. */
  readonly confirmationTo: string | null;
};

export type FormsPublicPorts = {
  readonly submissions: SubmissionsRepository;
  readonly limiter: FormsRateLimiter;
};

export type FormsPublicDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
  readonly deferred: DeferredTracker;
  readonly sealer: FormSealer;
  readonly ports: (sql: unknown) => FormsPublicPorts;
  /** Saves a contact after the answer. The route only hands it the request. */
  readonly contact: FormContactPort;
  /** Sends the staff notice and the confirmation after the answer. */
  readonly mail: (job: FormMailJob) => Promise<void>;
  readonly tracer?: TargetTracer;
  /** The answer check. A test hands in one that throws, to show a failed decision is closed. */
  readonly validate?: typeof validateSubmission;
  /**
   * The files service over one connection, for step 10a. Absent: a submission with a file answer
   * answers 503 and saves nothing (fail closed).
   */
  readonly files?: ((sql: unknown) => FilesService) | undefined;
  /** The time budget of step 10a. Production uses the timer; a test injects a fake. */
  readonly withDeadline?: DeadlineRunner | undefined;
  /** Named hooks for the tests: told after the replay check, and after step 10a, before step 11. */
  readonly afterReplayCheck?: (() => void | Promise<void>) | undefined;
  readonly afterFilesChecked?: (() => void | Promise<void>) | undefined;
  /** Told inside step 11's transaction, after every claim and before the commit. */
  readonly afterClaimed?: (() => void | Promise<void>) | undefined;
};

/** A file that step 11 could not claim: the whole submission is refused with its field key. */
class FileClaimRefused extends Error {
  readonly fieldKey: string;

  constructor(fieldKey: string) {
    super("file_claim_refused");
    this.name = "FileClaimRefused";
    this.fieldKey = fieldKey;
  }
}

/** The time budget of step 10a (spec: the 20 seconds apply to 10a only). Step 11 has 5 seconds of its own. */
export const FILES_BUDGET_MS = 20_000;

/** Postgres SQLSTATE 57014: the statement was cancelled (query_canceled, here by statement_timeout). */
const QUERY_CANCELED = "57014";

function isStatementTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === QUERY_CANCELED
  );
}

/** The file errors that are a refusal of the visitor's file, not a failure of ours. */
const REFUSED_FILE_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "not_ready",
  "invalid_input",
]);

function errorClassOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "constructor" in error) {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }
  return typeof error;
}

/**
 * A missing or non-boolean `under_18` is a 422 `invalid_answers`, not a 400: the rest of the body is
 * checked as the contract says, and the question's own value is judged by `validateSubmission`.
 */
function splitUnder18(value: unknown): { candidate: unknown; under18: unknown } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { candidate: value, under18: undefined };
  }
  const under18 = (value as Record<string, unknown>)["under_18"];
  return typeof under18 === "boolean"
    ? { candidate: value, under18 }
    : { candidate: { ...(value as object), under_18: false }, under18 };
}

export function formsPublicRoutes(deps: FormsPublicDeps): GateRoute[] {
  const targetDeps = {
    checkout: deps.checkout,
    now: deps.now,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };

  function finish(pattern: string, response: Response): Response {
    // The pattern, never the path or the query: a community id and a form slug stay out of logs.
    deps.log("request", {
      path: pattern,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  const schema: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_FORMS_SCHEMA, response);
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    const query = publicFormSchemaQuery.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!query.success) {
      return done(bare(400));
    }
    const key = deps.config.limiterKey;
    const address = request.headers.get(CLIENT_IP_HEADER)?.trim();
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return done(unavailable());
    }
    const origin = readOrigin(request);
    if (origin.kind === "malformed") {
      return done(notFound());
    }
    const originValue = origin.kind === "present" ? origin.origin : undefined;
    try {
      const target = await resolvePublicTarget<ActiveForm>(targetDeps, {
        communityId: query.data.community,
        origin: originValue,
        entitlement: FORMS_ENTITLEMENT,
        find: (tx) => findActiveFormIn(tx, query.data.form),
      });
      if (target.scope !== null) {
        const within = await deps.checkout("app", (sql) =>
          deps
            .ports(sql)
            .limiter.hit(
              target.scope as FormScope,
              FORMS_LIMITS.read,
              limiterHash(key, query.data.community, address),
            ),
        );
        if (!within) {
          return done(rateLimited());
        }
      }
      if (!target.ok) {
        return done(notFound());
      }
      const projected = projectPublicSchema(
        {
          slug: target.target.slug,
          title: target.target.title,
          description: target.target.description,
        },
        { number: target.target.version.number, definition: target.target.version.definition },
      );
      return done(jsonAnswer(200, projected, publicCors(originValue)));
    } catch {
      return done(bare(500));
    }
  };

  const submit: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_FORMS_SUBMIT, response);
    // 1 to 3: hostname, media type, body.
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    if (!isJsonRequest(request)) {
      return done(bare(415));
    }
    const raw = await readJsonBody(request);
    if (!raw.ok) {
      return done(bare(400));
    }
    const { candidate, under18 } = splitUnder18(raw.value);
    const parsed = formSubmitBody.safeParse(candidate);
    if (!parsed.success) {
      return done(bare(400));
    }
    const body = parsed.data;
    // 4: the secrets and the client address, before anything is counted or called.
    const config = checkConfig(deps.config, request);
    if (!config.ok) {
      return done(config.response);
    }
    // 5: the origin's syntax.
    const origin = readOrigin(request);
    if (origin.kind === "malformed") {
      return done(notFound());
    }
    const originValue = origin.kind === "present" ? origin.origin : undefined;
    try {
      // 6: Turnstile. Nothing is read from the database for a caller who has not solved it.
      const refusal = turnstileRefusal(await deps.verifyTurnstile(body.turnstile_token));
      if (refusal !== null) {
        return done(refusal);
      }
      // 7 to 13: the shared submit, which owns the target, the limiter, the answers and the save.
      const result = await submitPublicForm(deps, {
        communityId: body.community,
        formSlug: body.form,
        origin: originValue,
        limiterKey: config.key,
        address: config.address,
        version: body.version,
        token: body.token,
        under18,
        answers: body.answers,
      });
      const cors = publicCors(originValue);
      switch (result.kind) {
        case "rate_limited":
          return done(rateLimited());
        case "not_found":
          return done(notFound());
        case "form_changed":
          return done(jsonAnswer(409, { error: "form_changed" }, cors));
        case "invalid_answers":
          return done(
            jsonAnswer(422, { error: "invalid_answers", fields: [...result.fields] }, cors),
          );
        default:
          return done(jsonAnswer(201, { reference: result.reference }, cors));
      }
    } catch (error) {
      if (error instanceof FormsError && error.code === "unavailable") {
        return done(unavailable());
      }
      return done(bare(500));
    }
  };

  return [
    {
      method: "GET",
      pattern: PUBLIC_FORMS_SCHEMA,
      surface: "tenant",
      billing: "exempt",
      handle: schema,
    },
    {
      method: "POST",
      pattern: PUBLIC_FORMS_SUBMIT,
      surface: "tenant",
      billing: "exempt",
      largeBody: "forms",
      handle: submit,
    },
  ];
}

/** What the shared submit decided. The web route and the compatibility router each answer in their own words. */
export type PublicSubmitResult =
  | { readonly kind: "created"; readonly reference: string }
  | { readonly kind: "not_found" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "form_changed" }
  | { readonly kind: "invalid_answers"; readonly fields: readonly string[] };

export type PublicSubmitInput = {
  readonly communityId: string;
  readonly formSlug: string;
  /** The page's origin, or undefined when the caller sent none (the app). */
  readonly origin: string | undefined;
  readonly limiterKey: Uint8Array;
  readonly address: string;
  readonly version: number;
  readonly token: string;
  /** What the caller says about `under_18`: a boolean, or anything else (judged by the answer check). */
  readonly under18: unknown;
  readonly answers: Record<string, unknown>;
  /** A further limit, counted after the forms submission limit (the app's own). */
  readonly extraLimit?: {
    readonly name: string;
    readonly windowSeconds: number;
    readonly limit: number;
  };
};

/**
 * Steps 7 to 13 of the public submit, after the caller has done what only it can (the body, the
 * secrets, the origin's syntax, and Turnstile for a web page). One function, so the web form and the
 * app go through the same target check, limiter, version check, answer check, child branch (ADR
 * 0035), sealing, contact save and mails. A failure that is not one of the results is thrown.
 */
export async function submitPublicForm(
  deps: Pick<
    FormsPublicDeps,
    | "checkout"
    | "now"
    | "guardLog"
    | "tracer"
    | "ports"
    | "sealer"
    | "contact"
    | "mail"
    | "deferred"
    | "log"
    | "validate"
    | "files"
    | "withDeadline"
    | "afterReplayCheck"
    | "afterFilesChecked"
    | "afterClaimed"
  >,
  input: PublicSubmitInput,
): Promise<PublicSubmitResult> {
  const targetDeps = {
    checkout: deps.checkout,
    now: deps.now,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };
  // 7: the target, with the same steps whatever is wrong.
  const target = await resolvePublicTarget<ActiveForm>(targetDeps, {
    communityId: input.communityId,
    origin: input.origin,
    entitlement: FORMS_ENTITLEMENT,
    find: (tx) => findActiveFormIn(tx, input.formSlug),
  });
  // 8: the limiter, only when a community was found, whatever else was wrong.
  if (target.scope !== null) {
    const scope = target.scope;
    const hash = limiterHash(input.limiterKey, input.communityId, input.address);
    const within = await deps.checkout("app", (sql) =>
      deps.ports(sql).limiter.hit(scope, FORMS_LIMITS.submit, hash),
    );
    if (!within) {
      return { kind: "rate_limited" };
    }
    if (input.extraLimit !== undefined) {
      const extra = input.extraLimit;
      const withinExtra = await deps.checkout("app", (sql) =>
        deps.ports(sql).limiter.hit(scope, extra, hash),
      );
      if (!withinExtra) {
        return { kind: "rate_limited" };
      }
    }
  }
  if (!target.ok) {
    return { kind: "not_found" };
  }
  const { scope } = target;
  const form = target.target;
  // 9: the version the visitor saw.
  if (input.version !== form.version.number) {
    return { kind: "form_changed" };
  }
  // 10: the answers, against that version.
  let checked;
  try {
    checked = (deps.validate ?? validateSubmission)(
      form.version.definition,
      { under18: input.under18, answers: input.answers },
      deps.now(),
    );
  } catch (error) {
    if (error instanceof FormsError && error.code === "invalid_answers") {
      return { kind: "invalid_answers", fields: error.fields };
    }
    throw error;
  }
  // 10a: the files, before any connection is held for the save. A replay is answered first.
  let claims: readonly FileClaim[] = [];
  if (checked.uploads.length > 0) {
    const files = await checkSubmissionFiles(deps, {
      scope,
      form,
      token: input.token,
      uploads: checked.uploads,
    });
    if (files.kind === "replay") {
      return { kind: "created", reference: files.reference };
    }
    if (files.kind === "refused") {
      return { kind: "invalid_answers", fields: files.fields };
    }
    claims = files.claims;
    // The sealed entries are made from the verified facts of each file, before the save.
    checked = sealFileEntries(checked, form.version.definition, files.claims);
    await deps.afterFilesChecked?.();
  }
  // 11: one transaction, one open of the community keys.
  const phone =
    checked.mapped.phone === undefined ? undefined : strippedPhone(checked.mapped.phone);
  const outcome = await deps.checkout("app", (sql) =>
    withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, async (tx) => {
      // The first statement of step 11's own code: the bound statement timeout (5 seconds).
      await tx.unsafe(STEP11_TIMEOUT_SQL);
      const session = await deps.sealer.openOrCreate(tx);
      // The contact indexes are made for an adult only, from the same session: no extra KMS call.
      const contactIndexes = checked.isChild
        ? { emailBidx: null, phoneBidx: null }
        : await session.contactIndexes({
            email: checked.mapped.email ?? null,
            phone: phone ?? null,
          });
      const inserted = await deps.ports(sql).submissions.insertIn(tx, session, {
        formId: form.formId,
        versionId: form.version.id,
        token: input.token,
        isChild: checked.isChild,
        confidential: checked.confidential,
        restricted: checked.restricted,
        childAnswers: checked.childAnswers,
        uploads: checked.uploads,
        email: checked.mapped.email,
        phone,
      });
      // A replay wrote nothing and holds no claims: its first reference is the answer.
      if (!inserted.replay && claims.length > 0) {
        await claimFilesIn(deps, tx, sql, {
          scope,
          form,
          submissionId: inserted.id,
          claims,
        });
      }
      if (!inserted.replay) {
        await deps.afterClaimed?.();
      }
      return { inserted, contactIndexes };
    }).then(
      (value) => ({ refused: false as const, value }),
      (error: unknown) => {
        // A file that could not be claimed rolls the whole transaction back: nothing is saved.
        if (error instanceof FileClaimRefused) {
          return { refused: true as const, fieldKey: error.fieldKey };
        }
        // A statement cancelled by the 5-second statement timeout (SQLSTATE 57014) is a failure we
        // can retry, not a bug: nothing was saved, so it answers 503 unavailable.
        if (isStatementTimeout(error)) {
          throw new FormsError("unavailable");
        }
        // The form was deleted after step 8 read it: the answer for a form that is not there.
        if (error instanceof FormsError && error.code === "not_found") {
          return { gone: true as const };
        }
        throw error;
      },
    ),
  );
  if ("gone" in outcome) {
    return { kind: "not_found" };
  }
  if (outcome.refused) {
    return { kind: "invalid_answers", fields: [outcome.fieldKey] };
  }
  const stored = outcome.value;
  // 12 and 13: contact saving, then mail, after the answer and only for a new submission.
  if (!stored.inserted.replay) {
    // After the commit, best effort: a failure is logged by class and never fails the answer.
    await removeUploadSources(deps, scope, claims);
    const job = {
      scope,
      submissionId: stored.inserted.id,
      formId: form.formId,
      formTitle: form.title,
      isChild: checked.isChild,
      confirmationTo: confirmationAddress(form, checked),
    } satisfies FormMailJob;
    deps.deferred.run(async () => {
      if (!checked.isChild && form.version.settings.saveContacts) {
        try {
          await deps.contact.saveContact({
            orgId: scope.orgId,
            communityId: scope.communityId,
            submissionId: stored.inserted.id,
            mapped: { ...checked.mapped, ...(phone === undefined ? {} : { phone }) },
            emailBidx: stored.contactIndexes.emailBidx,
            phoneBidx: stored.contactIndexes.phoneBidx,
          });
        } catch (error) {
          // A failed contact save changes neither the submission nor the mail that follows.
          deps.log("forms_contact_failed", { errorClass: errorClassOf(error) });
        }
      }
      await deps.mail(job);
    });
  }
  return { kind: "created", reference: stored.inserted.reference };
}

/** One checked file of a submission: its token, its field and the files row it names. */
type FileClaim = {
  readonly token: string;
  readonly fieldKey: string;
  readonly fileId: string;
  /** The name the visitor typed: sealed, and logged nowhere. */
  readonly name: string;
  /** The type and size of the verified object (step 10a), never the request's. */
  readonly contentType: string;
  readonly sizeBytes: number;
};

type FilesStep =
  | { readonly kind: "ok"; readonly claims: readonly FileClaim[] }
  | { readonly kind: "replay"; readonly reference: string }
  | { readonly kind: "refused"; readonly fields: readonly string[] };

/**
 * Step 11's claims, inside the submission's transaction and after its row exists. Each file is marked
 * ready by the files service, then its token is taken by one conditional update. Files are taken in
 * id order, so two submits never lock the same files in opposite orders. No S3 call runs here.
 */
async function claimFilesIn(
  deps: Pick<FormsPublicDeps, "files" | "now">,
  tx: AppTransaction,
  sql: unknown,
  input: {
    readonly scope: FormScope;
    readonly form: ActiveForm;
    readonly submissionId: string;
    readonly claims: readonly FileClaim[];
  },
): Promise<void> {
  const files = deps.files;
  const ordered = [...input.claims].sort((a, b) => a.fileId.localeCompare(b.fileId));
  for (const claim of ordered) {
    if (files === undefined) {
      throw new FormsError("unavailable");
    }
    try {
      await files(sql).claimForAttach(tx, input.scope, claim.fileId, "form_attachment");
    } catch (error) {
      if (error instanceof FilesError) {
        throw new FileClaimRefused(claim.fieldKey);
      }
      throw error;
    }
    const claimed = await claimTokenIn(tx, {
      submissionId: input.submissionId,
      now: deps.now(),
      token: claim.token,
      formId: input.form.formId,
      versionId: input.form.version.id,
      fieldKey: claim.fieldKey,
    });
    // The token must name the file that was checked at 10a. A file that changed since is refused.
    if (claimed === null || claimed !== claim.fileId) {
      throw new FileClaimRefused(claim.fieldKey);
    }
  }
}

/**
 * Whether a token row is one this submit may use: this form, this version, this field, not claimed,
 * not used by a submission, and not expired at `now`.
 */
function tokenFits(
  row: FormFileToken | null,
  upload: ValidatedUpload,
  form: ActiveForm,
  now: Date,
): row is FormFileToken {
  return (
    row !== null &&
    row.formId === form.formId &&
    row.versionId === form.version.id &&
    row.fieldKey === upload.fieldKey &&
    row.claimedAt === null &&
    row.submissionId === null &&
    row.expiresAt.getTime() > now.getTime()
  );
}

/**
 * The class of a 10a failure, for the log: the deadline, a files error code, a forms error code, or
 * `unknown`. Never the message, the stack, a file name or a key.
 */
function failureClass(error: unknown): string {
  if (error instanceof DeadlineExceeded) {
    return "deadline";
  }
  if (error instanceof FilesError || error instanceof FormsError) {
    return error.code;
  }
  return "unknown";
}

/** Discards one refused file, in its own short transaction. A file already gone is nothing to discard. */
async function discardRefused(
  deps: Pick<FormsPublicDeps, "checkout">,
  scope: FormScope,
  service: (sql: unknown) => FilesService,
  fileId: string,
): Promise<void> {
  try {
    await deps.checkout("app", (sql) =>
      withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, (tx) =>
        service(sql).discard(tx, scope, fileId),
      ),
    );
  } catch {
    // Nothing to discard: the 24-hour sweep removes what is left.
  }
}

/**
 * After the commit, best effort (spec, step 11): the `uploads/` source of each claimed file is deleted,
 * through the files port in its own short call. A failure is logged by its class only, and the
 * one-day lifecycle rule is the backstop. Nothing here can fail the answer.
 */
async function removeUploadSources(
  deps: Pick<FormsPublicDeps, "checkout" | "files" | "now" | "log">,
  scope: FormScope,
  claims: readonly FileClaim[],
): Promise<void> {
  const files = deps.files;
  if (files === undefined) {
    return;
  }
  for (const claim of claims) {
    try {
      const outcome = await deps.checkout("app", (sql) =>
        createFormFilesFor(sql as Parameters<typeof createFormFilesFor>[0], files(sql), {
          now: deps.now,
        }).deleteUploadSource(scope, claim.fileId),
      );
      if (!outcome.ok) {
        deps.log("forms_upload_source_failed", { errorClass: outcome.errorClass });
      }
    } catch (error) {
      deps.log("forms_upload_source_failed", { errorClass: errorClassOf(error) });
    }
  }
}

/**
 * Step 10a (spec): a replay is answered first, before any file is looked at; then each token row is
 * read in one short transaction and must fit this form, version and field; then each object is
 * checked, in parallel, with no connection held across an S3 call. A refused file answers 422 with
 * its field key and its own file is discarded. Any other failure, and an overrun of the budget,
 * answers 503 and saves nothing: every step is idempotent, so a retry is safe.
 */
async function checkSubmissionFiles(
  deps: Pick<
    FormsPublicDeps,
    "checkout" | "now" | "ports" | "files" | "withDeadline" | "afterReplayCheck" | "log"
  >,
  input: {
    readonly scope: FormScope;
    readonly form: ActiveForm;
    readonly token: string;
    readonly uploads: readonly ValidatedUpload[];
  },
): Promise<FilesStep> {
  const budget: DeadlineRunner = deps.withDeadline ?? withDeadline;
  const filesOf = deps.files;
  const run = async (): Promise<FilesStep> => {
    const first = await deps.checkout("app", (sql) =>
      deps.ports(sql).submissions.findReplay(input.scope, input.form.formId, input.token),
    );
    if (first !== null) {
      return { kind: "replay", reference: first.reference };
    }
    await deps.afterReplayCheck?.();
    if (filesOf === undefined) {
      throw new FormsError("unavailable");
    }
    const files: (sql: unknown) => FilesService = filesOf;
    const checked: { upload: ValidatedUpload; row: FormFileToken }[] = [];
    for (const upload of input.uploads) {
      const row = await deps.checkout("app", (sql) =>
        createFormFilesFor(sql as Parameters<typeof createFormFilesFor>[0], files(sql), {
          now: deps.now,
        }).readToken(input.scope, upload.token),
      );
      if (!tokenFits(row, upload, input.form, deps.now())) {
        return { kind: "refused", fields: [upload.fieldKey] };
      }
      checked.push({ upload, row });
    }
    // The verified facts of each file that passed, by file id: the sealed entry is made from them.
    const verified = new Map<string, VerifiedFormFile>();
    const settled = await Promise.allSettled(
      checked.map(async ({ row }): Promise<"ok" | "refused"> => {
        try {
          const facts = await deps.checkout("app", async (sql) => {
            const service = files(sql);
            await service.completeUpload(input.scope, { kind: "visitor" }, row.fileId);
            return createFormFilesFor(sql as Parameters<typeof createFormFilesFor>[0], service, {
              now: deps.now,
            }).prepareAttach(input.scope, row.fileId);
          });
          verified.set(row.fileId, facts);
          return "ok";
        } catch (error) {
          if (error instanceof FileRejected) {
            // The upload and its row are already gone (core/files).
            return "refused";
          }
          if (error instanceof FilesError && REFUSED_FILE_CODES.has(error.code)) {
            await discardRefused(deps, input.scope, files, row.fileId);
            return "refused";
          }
          throw error;
        }
      }),
    );
    const refused = checked.flatMap(({ upload }, index) => {
      const outcome = settled[index];
      return outcome?.status === "fulfilled" && outcome.value === "refused"
        ? [upload.fieldKey]
        : [];
    });
    if (refused.length > 0) {
      return { kind: "refused", fields: refused };
    }
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
    }
    return {
      kind: "ok",
      claims: checked.map(({ upload, row }) => {
        const facts = verified.get(row.fileId);
        if (facts === undefined) {
          throw new FormsError("unavailable");
        }
        return {
          token: upload.token,
          fieldKey: upload.fieldKey,
          fileId: row.fileId,
          name: upload.name,
          contentType: facts.contentType,
          sizeBytes: facts.sizeBytes,
        };
      }),
    };
  };
  try {
    return await budget(FILES_BUDGET_MS, run);
  } catch (error) {
    // The class only: a code or a fixed word. Never the message, the stack, a file name or a key.
    deps.log("forms_files_failed", { errorClass: failureClass(error) });
    throw new FormsError("unavailable");
  }
}

/** The address typed in the form's chosen confirmation field, for an adult; otherwise nothing. */
function confirmationAddress(
  form: ActiveForm,
  checked: { readonly isChild: boolean; readonly confidential: Record<string, unknown> },
): string | null {
  const key = form.version.settings.confirmationFieldKey;
  if (checked.isChild || key === null) {
    return null;
  }
  const value = checked.confidential[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

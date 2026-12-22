import {
  EVENT_FULL_MESSAGE,
  PUBLIC_RSVP_FIELD_NAMES,
  publicEventRsvpRequest,
  type PublicEventRsvpRequest,
  type PublicRsvpFieldName,
} from "@community-hub/contracts/events-public";
import type { KmsPort } from "@community-hub/crypto";
import {
  appendAuditEvent,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  RSVP_LIMIT,
  addPublicRsvpIn,
  publicRsvpHasRoomIn,
  readOpenEventIn,
  type EventRsvpPeoplePort,
  type OpenEvent,
  type PublicRsvpContact,
} from "@community-hub/engagement";
import {
  DEFAULT_TIME_ZONE,
  EVENT_RSVP_DEFINITION,
  EVENT_RSVP_FIELD_KEYS,
  FormsError,
  countSystemSubmissionsIn,
  ensureSystemFormIn,
  linkContactIn,
  splitFullName,
  strippedPhone,
  validateSubmission,
  type FormSealer,
  type FormsRateLimiter,
  type RateLimitRule,
  type SubmissionsRepository,
} from "@community-hub/forms";
import { getRequestContext } from "@community-hub/kernel";
import { PeopleError } from "@community-hub/people";

import type { Checkout } from "./checkout.js";
import { checkEntitlement, type EntitlementGuardDeps } from "./entitlement-guard.js";
import { DIRECTORY_ENTITLEMENT, resolveContactIn } from "./forms-contact-port.js";
import type { GateRoute } from "./gate.js";
import { PUBLIC_EVENT_RSVP } from "./gate.js";
import {
  bare,
  checkConfig,
  entitledIn,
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
import { KmsUnavailable } from "./kms/aws-kms-adapter.js";
import type { TurnstileVerifier } from "./turnstile.js";

const RSVP_ADDED = "engagement.event.rsvp_added";
const RSVP_UNLINKED = "engagement.event.rsvp_unlinked";

export const EVENTS_PUBLIC_ENTITLEMENT = "module.engagement" as const;
/** The route also needs Forms: the enquiry and the website addresses live there. */
export const EVENTS_PUBLIC_FORMS_ENTITLEMENT = "module.forms" as const;

/** Ten requests a minute per address and community, counted whenever a community was found. */
export const RSVP_RATE_RULE: RateLimitRule = {
  name: "engagement.rsvp",
  windowSeconds: 60,
  limit: 10,
};

/** Public RSVPs and RSVP enquiries a community may take in 24 hours, whatever the contact. */
export const PUBLIC_RSVP_DAILY_CEILING = 1_000;
const DAY_MS = 86_400_000;

export type EventsPublicPorts = {
  readonly limiter: FormsRateLimiter;
  readonly submissions: SubmissionsRepository;
};

/** Test hooks that stop the write at an exact point. Production passes none. */
export type EventsPublicHooks = {
  /** Between the target step and the write transaction. */
  readonly afterTarget?: (scope: { orgId: string; communityId: string }) => Promise<void>;
  /** Before the system form's insert attempt (a rival can win it here). */
  readonly beforeSystemFormInsert?: (tx: AppTransaction) => Promise<void>;
  /** After the contact was decided and before its visibility is checked under the share lock. */
  readonly afterContactLookup?: (tx: AppTransaction) => Promise<void>;
  /** Between the contact lookup and the create (two first visitors meet here). */
  readonly beforeContactCreate?: (submissionId: string) => Promise<void>;
  /** Between the duplicate check and the RSVP insert. */
  readonly afterDuplicateCheck?: (tx: AppTransaction) => Promise<void>;
};

export type EventsPublicDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
  readonly ports: (sql: unknown) => EventsPublicPorts;
  /** Opens the community keys once per request, inside the write transaction. */
  readonly sealer: FormSealer;
  /** The people port the RSVP write uses for the activity line and the visibility check. */
  readonly people: EventRsvpPeoplePort;
  /** For a new contact. */
  readonly kms: () => KmsPort;
  readonly keyArn: string;
  /** Limits with production defaults; a test passes small ones. */
  readonly limits?: { readonly rsvpLimit?: number; readonly dailyCeiling?: number };
  /** The answer check. A test hands in one that refuses or throws. */
  readonly validateAnswers?: typeof validateSubmission;
  readonly hooks?: EventsPublicHooks;
  readonly tracer?: TargetTracer;
};

/**
 * The names of the fields a body failed on, in the contract's order. Only names the contract knows
 * are ever returned: what a caller typed, as a key or as a value, is never echoed.
 */
function failedFields(issues: readonly { readonly path: readonly PropertyKey[] }[]): string[] {
  const failed = new Set<PropertyKey>();
  for (const issue of issues) {
    const first = issue.path[0];
    if (first !== undefined) {
      failed.add(first);
    }
  }
  return PUBLIC_RSVP_FIELD_NAMES.filter((name) => failed.has(name));
}

/** The request field a system-form field key stands for. Server-filled fields have none. */
const REQUEST_FIELD_OF_KEY = new Map<string, PublicRsvpFieldName>([
  [EVENT_RSVP_FIELD_KEYS.name, "name"],
  [EVENT_RSVP_FIELD_KEYS.email, "email"],
  [EVENT_RSVP_FIELD_KEYS.phone, "phone"],
  [EVENT_RSVP_FIELD_KEYS.status, "status"],
  ["under_18", "under_18"],
]);

export function invalidFieldsOf(error: FormsError): PublicRsvpFieldName[] {
  const named = new Set<PublicRsvpFieldName>();
  for (const key of error.fields) {
    const field = REQUEST_FIELD_OF_KEY.get(key);
    if (field !== undefined) {
      named.add(field);
    }
  }
  return PUBLIC_RSVP_FIELD_NAMES.filter((name) => named.has(name));
}

/**
 * Controls, format characters (zero-width, bidi), separators, unpaired surrogates, the characters
 * Unicode marks as ignorable when displayed (the Hangul filler, the grapheme joiner, variation
 * selectors) and the Braille blank, which draws nothing.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * The forms rule for a typed full name (`splitFullName`), and in addition both parts must still
 * hold something once invisible characters are taken away. A name without usable parts creates no
 * contact; an existing contact is still found by its email.
 */
function usableNames(fullName: string | undefined): { given: string; family: string } | null {
  if (fullName === undefined) {
    return null;
  }
  const split = splitFullName(fullName);
  if (split === null) {
    return null;
  }
  const seen = (part: string) => part.replace(UNSEEN, "").length > 0;
  return seen(split.first) && seen(split.last) ? { given: split.first, family: split.last } : null;
}

/** The event's title as the enquiry stores it: staff text, made to fit the form's text field. */
function titleSnapshot(title: string): string {
  const cleaned = Array.from(title, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f ? " " : character;
  })
    .join("")
    .trim();
  const fitted = Array.from(cleaned).slice(0, 500).join("").trim();
  return fitted.length === 0 ? "Event" : fitted;
}

/** Why the write stopped before anything was kept. The whole transaction rolls back. */
class Refusal extends Error {
  readonly kind: "not_found" | "full" | "ceiling";
  constructor(kind: "not_found" | "full" | "ceiling") {
    super(kind);
    this.name = "Refusal";
    this.kind = kind;
  }
}

/** A repeat: the savepoint that holds the system form and the enquiry is rolled back. */
class Repeated extends Error {
  constructor() {
    super("repeat");
    this.name = "Repeated";
  }
}

export function errorClassOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "constructor" in error) {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }
  return typeof error;
}

/** What the shared write needs. Both the website route and the app's guest RSVP build it. */
export type PublicRsvpWriterDeps = Pick<
  EventsPublicDeps,
  | "checkout"
  | "ports"
  | "sealer"
  | "people"
  | "kms"
  | "keyArn"
  | "limits"
  | "validateAnswers"
  | "log"
> & {
  readonly hooks?: Omit<EventsPublicHooks, "afterTarget">;
};

/** What a caller gives the write: names and values, never the website's body or an answer. */
export type PublicRsvpInput = {
  readonly scope: { readonly orgId: string; readonly communityId: string };
  readonly eventId: string;
  readonly name: string;
  readonly email: string;
  readonly phone?: string | undefined;
  readonly status: PublicEventRsvpRequest["status"];
  readonly under18: boolean;
  /** Where the RSVP came from: the website, or a guest in the app. */
  readonly source: "public" | "app_guest";
  readonly at: Date;
  readonly directory: boolean;
};

/**
 * How the write ended. It never carries an HTTP answer: each route turns an outcome into its own.
 * `done` is the same for a new RSVP, a repeat, a child's enquiry and a visitor with no link.
 */
export type PublicRsvpOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "full" }
  | { readonly kind: "ceiling" }
  | { readonly kind: "not_found" };

/**
 * The public RSVP write, shared by the website route and the app's guest RSVP. It opens the
 * community's transaction itself and returns an outcome. A failure of the key service or the
 * database, and a refused answer check, are thrown for the caller to answer in its own words.
 */
export function createPublicRsvpWriter(
  deps: PublicRsvpWriterDeps,
): (input: PublicRsvpInput) => Promise<PublicRsvpOutcome> {
  /**
   * The write, in one transaction with the event row locked. The order is the same for every
   * caller: key session (before the lock), the event under the lock, room, the daily ceiling, then
   * the child's enquiry or the adult's. Anything that stops it throws and rolls everything back.
   */
  async function write(
    tx: AppTransaction,
    ports: EventsPublicPorts,
    input: PublicRsvpInput,
  ): Promise<void> {
    const { scope, at, directory } = input;
    const hooks = deps.hooks;
    const rsvpLimit = deps.limits?.rsvpLimit ?? RSVP_LIMIT;
    const dailyCeiling = deps.limits?.dailyCeiling ?? PUBLIC_RSVP_DAILY_CEILING;
    // The key session opens before the event lock, so the community key is opened with no lock held.
    // A new contact still makes one more key service call under the lock (the person's own field
    // keys are derived in `createPerson`); a known contact makes none.
    const session = await deps.sealer.openOrCreate(tx);
    const event = await readOpenEventIn(tx, scope, {
      eventId: input.eventId,
      now: at,
      timeZone: DEFAULT_TIME_ZONE,
      forUpdate: true,
    });
    if (event === null) {
      throw new Refusal("not_found");
    }
    // Room first, for every caller, before anything personal is looked at.
    if (!(await publicRsvpHasRoomIn(tx, scope, { event, status: input.status, rsvpLimit }))) {
      throw new Refusal("full");
    }
    const since = new Date(at.getTime() - DAY_MS);
    if ((await countSystemSubmissionsIn(tx, scope, "event_rsvp", since)) >= dailyCeiling) {
      deps.log("engagement.rsvp.ceiling_reached", { communityId: scope.communityId });
      throw new Refusal("ceiling");
    }
    const answers: Record<string, unknown> = {
      [EVENT_RSVP_FIELD_KEYS.name]: input.name,
      [EVENT_RSVP_FIELD_KEYS.email]: input.email,
      ...(input.phone === undefined ? {} : { [EVENT_RSVP_FIELD_KEYS.phone]: input.phone }),
      [EVENT_RSVP_FIELD_KEYS.status]: input.status,
      [EVENT_RSVP_FIELD_KEYS.eventId]: event.id,
      [EVENT_RSVP_FIELD_KEYS.eventTitle]: titleSnapshot(event.title),
      [EVENT_RSVP_FIELD_KEYS.eventDate]: event.startDate,
    };
    const checked = (deps.validateAnswers ?? validateSubmission)(
      EVENT_RSVP_DEFINITION,
      { under18: input.under18, answers },
      at,
    );
    const phone =
      checked.mapped.phone === undefined ? undefined : strippedPhone(checked.mapped.phone);
    // The contact indexes are made for an adult only, from the same session: no extra KMS call.
    const indexes = checked.isChild
      ? { emailBidx: null, phoneBidx: null }
      : await session.contactIndexes({
          email: checked.mapped.email ?? null,
          phone: phone ?? null,
        });

    try {
      // The system form, the enquiry and (for an adult) the RSVP share one savepoint: a repeat
      // rolls it back, so a repeat writes nothing, not even the community's first system form.
      await tx.savepoint(async (inner) => {
        const sp = inner as unknown as AppTransaction;
        const form = await ensureSystemFormIn(sp, scope, "event_rsvp", {
          now: at,
          ...(hooks?.beforeSystemFormInsert === undefined
            ? {}
            : { beforeInsert: hooks.beforeSystemFormInsert }),
        });
        const inserted = await ports.submissions.insertIn(sp, session, {
          formId: form.formId,
          versionId: form.version.id,
          token: newId(),
          isChild: checked.isChild,
          confidential: checked.confidential,
          restricted: checked.restricted,
          childAnswers: checked.childAnswers,
          email: checked.mapped.email,
          phone,
          exemptFromCap: true,
        });
        if (checked.isChild) {
          // A child's enquiry only: no contact, no RSVP, no activity line, no audit row.
          return;
        }
        const contact = async (txc: AppTransaction): Promise<PublicRsvpContact> => {
          // An email the people rules refuse has no index, and `decide` would then treat the visitor
          // as having typed none and link by phone alone. The email is required here, so it never links.
          if (!directory || indexes.emailBidx === null) {
            return { kind: "none" };
          }
          const email = indexes.emailBidx === null ? null : (checked.mapped.email ?? null);
          const phoneValue = indexes.phoneBidx === null ? null : (phone ?? null);
          let resolved;
          try {
            resolved = await resolveContactIn(
              {
                kms: deps.kms,
                keyArn: deps.keyArn,
                now: () => at,
                ...(hooks?.beforeContactCreate === undefined
                  ? {}
                  : { beforeCreate: hooks.beforeContactCreate }),
              },
              txc,
              {
                names: usableNames(checked.mapped.fullName),
                email,
                phone: phoneValue,
                address: null,
                emailBidx: indexes.emailBidx,
                phoneBidx: indexes.phoneBidx,
                source: "event_rsvp",
                submissionId: inserted.id,
              },
            );
          } catch (error) {
            // A name the people rules refuse (too long, a control character) is a name with no
            // usable parts, and a contact made and hidden since the lookup cannot be linked: an
            // enquiry without a contact, not an error.
            if (
              error instanceof PeopleError &&
              (error.code === "invalid_name" || error.code === "duplicate_deleted")
            ) {
              return { kind: "none" };
            }
            throw error;
          }
          if (resolved.kind === "none") {
            return { kind: "none" };
          }
          await hooks?.afterContactLookup?.(txc);
          // Under the share lock: a contact hidden since the lookup is not linked.
          if (!(await deps.people.isVisibleAdult(txc, resolved.personId))) {
            return { kind: "none" };
          }
          return resolved;
        };
        const added = await addPublicRsvpIn(sp, scope, {
          event,
          source: input.source,
          status: input.status,
          rsvpLimit,
          now: at,
          people: deps.people,
          contact,
          ...(hooks?.afterDuplicateCheck === undefined
            ? {}
            : { afterDuplicateCheck: hooks.afterDuplicateCheck }),
        });
        if (added.kind === "repeat") {
          throw new Repeated();
        }
        if (added.kind === "full") {
          throw new Refusal("full");
        }
        if (added.kind === "none") {
          await appendAuditEvent(sp, {
            actorKind: "system",
            actorId: null,
            action: RSVP_UNLINKED,
            purpose: RSVP_UNLINKED,
            targetIds: [event.id, inserted.id],
          });
          return;
        }
        if (!(await linkContactIn(sp, inserted.id, added.personId))) {
          throw new Error("enquiry could not be linked");
        }
        await appendAuditEvent(sp, {
          actorKind: "system",
          actorId: null,
          action: RSVP_ADDED,
          purpose: RSVP_ADDED,
          targetIds: [event.id, added.rsvpId],
        });
      });
    } catch (error) {
      if (!(error instanceof Repeated)) {
        throw error;
      }
    }
  }

  return async (input) => {
    try {
      await deps.checkout("app", (sql) =>
        withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], input.scope, (tx) =>
          write(tx, deps.ports(sql), input),
        ),
      );
      return { kind: "done" };
    } catch (error) {
      if (error instanceof Refusal) {
        return { kind: error.kind };
      }
      throw error;
    }
  };
}

export function eventsPublicRoutes(deps: EventsPublicDeps): GateRoute[] {
  const writeRsvp = createPublicRsvpWriter(deps);

  /** One clock read per request: the whole target step, `find` included, judges one instant. */
  const targetDepsAt = (at: Date) => ({
    checkout: deps.checkout,
    now: () => at,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  });

  function finish(response: Response): Response {
    // The pattern, never the path or the body: no id, name, address or token reaches a log.
    deps.log("request", {
      path: PUBLIC_EVENT_RSVP,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  const submit: GateRoute["handle"] = async (request) => {
    const done = finish;
    // 1 to 3: hostname, media type, body.
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    if (!isJsonRequest(request)) {
      return done(bare(415));
    }
    const raw = await readJsonBody(request);
    if (!raw.ok) {
      return done(jsonAnswer(400, { error: "invalid", fields: [] }));
    }
    const parsed = publicEventRsvpRequest.safeParse(raw.value);
    if (!parsed.success) {
      return done(jsonAnswer(400, { error: "invalid", fields: failedFields(parsed.error.issues) }));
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
      // 7: the target, with the same steps whatever is wrong. `module.forms` is checked inside the
      // target read, and the event is read even when it is missing, so a community without Forms
      // does the same work as an unknown event.
      const at = deps.now();
      const target = await resolvePublicTarget<OpenEvent>(targetDepsAt(at), {
        communityId: body.community,
        origin: originValue,
        entitlement: EVENTS_PUBLIC_ENTITLEMENT,
        find: async (tx, scope) => {
          const forms = await entitledIn(
            tx,
            scope,
            EVENTS_PUBLIC_FORMS_ENTITLEMENT,
            at,
            deps.guardLog,
          );
          const event = await readOpenEventIn(tx, scope, {
            eventId: body.event,
            now: at,
            timeZone: DEFAULT_TIME_ZONE,
            forUpdate: false,
          });
          return forms ? event : null;
        },
      });
      // 8: the limiter, only when a community was found, whatever else was wrong.
      if (target.scope !== null) {
        const scope = target.scope;
        const within = await deps.checkout("app", (sql) =>
          deps
            .ports(sql)
            .limiter.hit(
              scope,
              RSVP_RATE_RULE,
              limiterHash(config.key, body.community, config.address),
            ),
        );
        if (!within) {
          return done(rateLimited());
        }
      }
      // 9: the uniform 404.
      if (!target.ok) {
        return done(notFound());
      }
      // 10: the write. The origin is known to be allowed from here on, so every answer carries CORS.
      const cors = publicCors(originValue);
      const { scope } = target;
      try {
        await deps.hooks?.afterTarget?.(scope);
        const directory = await checkEntitlement(
          {
            checkout: deps.checkout,
            now: () => at,
            ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
          },
          scope,
          DIRECTORY_ENTITLEMENT,
        );
        const outcome = await writeRsvp({
          scope,
          eventId: body.event,
          name: body.name,
          email: body.email,
          phone: body.phone,
          status: body.status,
          under18: body.under_18,
          source: "public",
          at,
          directory,
        });
        switch (outcome.kind) {
          case "not_found":
            return done(notFound());
          case "full":
            return done(
              jsonAnswer(409, { error: "event_full", message: EVENT_FULL_MESSAGE }, cors),
            );
          case "ceiling":
            return done(jsonAnswer(503, { error: "unavailable" }, cors));
          default:
            // One constant body: a new RSVP, a repeat, a child's enquiry and a visitor with no link.
            return done(jsonAnswer(200, { ok: true }, cors));
        }
      } catch (error) {
        if (error instanceof FormsError && error.code === "invalid_answers") {
          return done(jsonAnswer(400, { error: "invalid", fields: invalidFieldsOf(error) }, cors));
        }
        // The key service failed (any call of the write): recognised by the adapter's class, not
        // its message. A database error is not this, and stays a 500.
        if (
          (error instanceof FormsError && error.code === "unavailable") ||
          error instanceof KmsUnavailable
        ) {
          return done(jsonAnswer(503, { error: "unavailable" }, cors));
        }
        deps.log("engagement.rsvp.failed", { errorClass: errorClassOf(error) });
        return done(jsonAnswer(500, { error: "server_error" }, cors));
      }
    } catch (error) {
      if (error instanceof FormsError && error.code === "unavailable") {
        return done(unavailable());
      }
      deps.log("engagement.rsvp.failed", { errorClass: errorClassOf(error) });
      return done(jsonAnswer(500, { error: "server_error" }));
    }
  };

  return [
    {
      method: "POST",
      pattern: PUBLIC_EVENT_RSVP,
      surface: "tenant",
      billing: "exempt",
      handle: submit,
    },
  ];
}

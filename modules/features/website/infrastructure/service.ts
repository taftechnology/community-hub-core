import { newId, type AppTransaction } from "@community-hub/db";

import { WebsiteError } from "../domain/error.js";
import { isWebsiteLabel } from "../domain/label.js";
import type { AddressCheck, ProviderRefusal, WebsiteProvider } from "../domain/provider.js";
import type { WebsiteState } from "../domain/states.js";
import {
  claimCheck,
  deleteWebsite,
  findWebsite,
  insertRequest,
  markBuilding,
  markFailed,
  markRemoving,
  replaceFailed,
  saveProgress,
  saveState,
  type WebsiteRecord,
  type WebsiteScope,
} from "./websites.js";

/** A screen that follows a build asks no more often than this. */
export const CHECK_EVERY_MS = 3_000;

const IN_PROGRESS: readonly WebsiteState[] = ["requested", "building", "removing"];
const FOLLOWED: readonly WebsiteState[] = [...IN_PROGRESS, "ready", "suspended"];

export interface WebsiteView {
  /** Null when the community has no website. */
  readonly website: WebsiteRecord | null;
  /** False when the provider was asked now and didn't answer. What is shown is the last known. */
  readonly reachable: boolean;
}

export interface WebsiteEvent {
  readonly userId: string;
  readonly siteRef: string;
}

export interface WebsiteServiceDeps {
  /** One short transaction in the community. Never held open while the provider is asked. */
  readonly transact: <T>(
    scope: WebsiteScope,
    work: (tx: AppTransaction) => Promise<T>,
  ) => Promise<T>;
  readonly provider: WebsiteProvider;
  readonly now: () => Date;
  /** Written in the transaction that makes the change. */
  readonly onCreated: (
    tx: AppTransaction,
    scope: WebsiteScope,
    event: WebsiteEvent,
  ) => Promise<void>;
  readonly onRemoved: (
    tx: AppTransaction,
    scope: WebsiteScope,
    event: WebsiteEvent,
  ) => Promise<void>;
  readonly log: (event: {
    readonly step: "create" | "read" | "remove" | "check";
    readonly refusal: ProviderRefusal;
    readonly errorCode?: string;
  }) => void;
}

export interface WebsiteService {
  /** What to show. Asks the provider only while something is in progress. */
  read(scope: WebsiteScope): Promise<WebsiteView>;
  checkAddress(scope: WebsiteScope, label: string): Promise<AddressCheck>;
  create(
    scope: WebsiteScope,
    input: { readonly label: string; readonly userId: string },
  ): Promise<WebsiteView>;
  /** Only a website that was never published. */
  remove(scope: WebsiteScope, input: { readonly userId: string }): Promise<WebsiteView>;
  /** The timer's work: finishes what was cut off, and reads a built website again. */
  refresh(scope: WebsiteScope): Promise<void>;
}

type Outcome =
  | { readonly kind: "done" }
  | { readonly kind: "unreachable" }
  | {
      readonly kind: "refused";
      readonly refusal: Exclude<ProviderRefusal, "pending" | "unreachable">;
      readonly suggestions: readonly string[];
    };

const DONE: Outcome = { kind: "done" };

function siteOf(scope: WebsiteScope, siteId: string) {
  return { communityId: scope.communityId, siteId };
}

export function createWebsiteService(deps: WebsiteServiceDeps): WebsiteService {
  const { provider, transact, now } = deps;

  function refusedOutcome(
    step: "create" | "read" | "remove",
    answer: {
      readonly refusal: ProviderRefusal;
      readonly suggestions: readonly string[];
      readonly errorCode?: string;
    },
  ): Outcome {
    const { refusal, suggestions, errorCode } = answer;
    deps.log({ step, refusal, ...(errorCode === undefined ? {} : { errorCode }) });
    if (refusal === "pending") {
      return DONE;
    }
    return refusal === "unreachable"
      ? { kind: "unreachable" }
      : { kind: "refused", refusal, suggestions };
  }

  async function sendRequest(scope: WebsiteScope, read: WebsiteRecord): Promise<Outcome> {
    const answer = await provider.create({
      communityId: scope.communityId,
      siteRef: read.siteRef,
      label: read.label,
    });
    if (!answer.ok) {
      return refusedOutcome("create", answer);
    }
    await transact(scope, async (tx) => {
      if (await markBuilding(tx, scope, read, { ...answer.value, now: now() })) {
        await deps.onCreated(tx, scope, { userId: read.requestedByUserId, siteRef: read.siteRef });
      }
    });
    return DONE;
  }

  async function readState(
    scope: WebsiteScope,
    read: WebsiteRecord,
    siteId: string,
  ): Promise<Outcome> {
    const answer = await provider.read(siteOf(scope, siteId));
    if (!answer.ok) {
      return refusedOutcome("read", answer);
    }
    const site = answer.value;
    await transact(scope, async (tx) => {
      if (site === null) {
        await deleteWebsite(tx, scope, read);
      } else {
        await saveState(tx, scope, read, { site, now: now() });
      }
    });
    return DONE;
  }

  async function followBuild(
    scope: WebsiteScope,
    read: WebsiteRecord,
    siteId: string,
  ): Promise<Outcome> {
    const answer = await provider.progress(siteOf(scope, siteId));
    if (!answer.ok) {
      return refusedOutcome("read", answer);
    }
    const progress = answer.value;
    if (progress?.state !== "building") {
      return readState(scope, read, siteId);
    }
    await transact(scope, (tx) => saveProgress(tx, scope, read, progress));
    return DONE;
  }

  async function finishRemoval(
    scope: WebsiteScope,
    read: WebsiteRecord,
    siteId: string,
  ): Promise<Outcome> {
    const answer = await provider.remove(siteOf(scope, siteId));
    if (!answer.ok) {
      return refusedOutcome("remove", answer);
    }
    await transact(scope, (tx) => deleteWebsite(tx, scope, read));
    return DONE;
  }

  /** The next step for a website, by the state it was read in. */
  async function advance(scope: WebsiteScope, read: WebsiteRecord): Promise<Outcome> {
    if (read.siteId === null) {
      return read.state === "requested" ? sendRequest(scope, read) : DONE;
    }
    switch (read.state) {
      case "building":
        return followBuild(scope, read, read.siteId);
      case "removing":
        return finishRemoval(scope, read, read.siteId);
      case "ready":
      case "suspended":
        return readState(scope, read, read.siteId);
      default:
        return DONE;
    }
  }

  /** As `advance`, for work nobody waits for: a request refused now is shown as failed. */
  async function advanceAndKeep(scope: WebsiteScope, read: WebsiteRecord): Promise<Outcome> {
    const outcome = await advance(scope, read);
    if (outcome.kind === "refused" && read.state === "requested") {
      await transact(scope, (tx) =>
        markFailed(tx, scope, read, { problem: outcome.refusal, now: now() }),
      );
    }
    return outcome;
  }

  async function claim(
    scope: WebsiteScope,
    states: readonly WebsiteState[],
  ): Promise<WebsiteRecord | null> {
    const at = now();
    return transact(scope, (tx) =>
      claimCheck(tx, scope, {
        states,
        before: new Date(at.getTime() - CHECK_EVERY_MS),
        now: at,
      }),
    );
  }

  async function view(scope: WebsiteScope, outcome: Outcome): Promise<WebsiteView> {
    return {
      website: await transact(scope, (tx) => findWebsite(tx, scope)),
      reachable: outcome.kind !== "unreachable",
    };
  }

  /** The saved request to send: a first one, or one in place of a failed website. */
  async function saveRequest(
    scope: WebsiteScope,
    input: { readonly label: string; readonly userId: string },
  ): Promise<WebsiteRecord> {
    const request = { ...input, siteRef: newId(), now: now() };
    const { made, existing } = await transact(scope, async (tx) => {
      const inserted = await insertRequest(tx, scope, request);
      return {
        made: inserted,
        existing: inserted === null ? await findWebsite(tx, scope) : null,
      };
    });
    if (made !== null) {
      return made;
    }
    if (existing?.state !== "failed") {
      throw new WebsiteError("already_exists");
    }
    if (existing.siteId !== null) {
      // The failed one goes first, because it holds the address.
      const removed = await provider.remove(siteOf(scope, existing.siteId));
      if (!removed.ok) {
        refusedOutcome("remove", removed);
        throw new WebsiteError("unreachable");
      }
    }
    const replaced = await transact(scope, (tx) =>
      replaceFailed(tx, scope, existing.siteRef, request),
    );
    if (replaced === null) {
      throw new WebsiteError("already_exists");
    }
    return replaced;
  }

  return {
    async read(scope) {
      const claimed = await claim(scope, IN_PROGRESS);
      return view(scope, claimed === null ? DONE : await advanceAndKeep(scope, claimed));
    },

    async checkAddress(scope, label) {
      if (!isWebsiteLabel(label)) {
        return { available: false, reason: "invalid", suggestions: [] };
      }
      const own = await transact(scope, (tx) => findWebsite(tx, scope));
      if (own?.state === "failed" && own.siteId !== null && own.label === label) {
        // Held by this community's own failed website, which goes before the next one is made.
        return { available: true, suggestions: [] };
      }
      const answer = await provider.checkAddress({ communityId: scope.communityId, label });
      if (!answer.ok) {
        const { refusal, errorCode } = answer;
        deps.log({ step: "check", refusal, ...(errorCode === undefined ? {} : { errorCode }) });
        throw new WebsiteError("unreachable");
      }
      return answer.value;
    },

    async create(scope, input) {
      if (!isWebsiteLabel(input.label)) {
        throw new WebsiteError("address_invalid");
      }
      const request = await saveRequest(scope, input);
      const outcome = await sendRequest(scope, request);
      if (outcome.kind === "refused") {
        // The person is still here, so they choose again instead of finding a failed website.
        await transact(scope, (tx) => deleteWebsite(tx, scope, request));
        throw new WebsiteError(outcome.refusal, outcome.suggestions);
      }
      return view(scope, outcome);
    },

    async remove(scope, { userId }) {
      const read = await transact(scope, (tx) => findWebsite(tx, scope));
      if (read === null) {
        throw new WebsiteError("not_found");
      }
      if (read.firstPublishedAt !== null) {
        throw new WebsiteError("published");
      }
      if (read.state !== "ready" && read.state !== "failed") {
        throw new WebsiteError("busy");
      }
      const event = { userId, siteRef: read.siteRef };
      if (read.siteId === null) {
        await transact(scope, async (tx) => {
          if (await deleteWebsite(tx, scope, read)) {
            await deps.onRemoved(tx, scope, event);
          }
        });
        return view(scope, DONE);
      }
      // Someone may have published it since it was last read.
      const current = await provider.read(siteOf(scope, read.siteId));
      if (!current.ok) {
        refusedOutcome("read", current);
        throw new WebsiteError("unreachable");
      }
      const site = current.value;
      if (site !== null && site.publishedAt !== null) {
        await transact(scope, (tx) => saveState(tx, scope, read, { site, now: now() }));
        throw new WebsiteError("published");
      }
      await transact(scope, async (tx) => {
        if (!(await markRemoving(tx, scope, read, now()))) {
          throw new WebsiteError("busy");
        }
        await deps.onRemoved(tx, scope, event);
      });
      return view(scope, await advance(scope, { ...read, state: "removing" }));
    },

    async refresh(scope) {
      const claimed = await claim(scope, FOLLOWED);
      if (claimed !== null) {
        await advanceAndKeep(scope, claimed);
      }
    },
  };
}

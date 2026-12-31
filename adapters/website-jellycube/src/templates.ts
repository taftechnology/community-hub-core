import { createJellycube, JellycubeError, type Jellycube } from "@jellycube/server";

import { sdkOptions, type JellycubeKeys } from "./handler.js";

export type TemplateAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: "refused" | "unreachable";
      /** What Jellycube said is wrong with the file. */
      readonly detail: string | null;
      /** Jellycube's own code, safe to log. */
      readonly errorCode?: string;
    };

export interface TemplateState {
  readonly state: "checking" | "ready" | "failed";
  /** Why it failed, in Jellycube's words. */
  readonly detail: string | null;
}

/** Every call answers. None throws. */
export interface WebsiteTemplates {
  /** Jellycube then builds the template once, to check it. */
  upload(input: {
    readonly name: string;
    readonly archive: Uint8Array;
  }): Promise<TemplateAnswer<{ readonly templateId: string }>>;
  /** The value is null when Jellycube doesn't hold the template any more. */
  read(templateId: string): Promise<TemplateAnswer<TemplateState | null>>;
  /** Also fine when Jellycube doesn't hold the template any more, as is `remove`. */
  rename(templateId: string, name: string): Promise<TemplateAnswer<null>>;
  /** Websites made from it keep their own copy. */
  remove(templateId: string): Promise<TemplateAnswer<null>>;
}

export interface WebsiteTemplatesOptions {
  readonly keys: JellycubeKeys;
  readonly publicUrl: string;
  readonly fetch?: typeof fetch;
}

/** Templates belong to the whole platform, but every signed call has to name someone. */
const PLATFORM_REF = "community-hub";

function refusalOf(error: unknown): TemplateAnswer<never> {
  if (!(error instanceof JellycubeError)) {
    return { ok: false, refusal: "unreachable", detail: null };
  }
  const { status, code, detail } = error;
  const errorCode = code.toUpperCase();
  // A refused signature or a suspended integration is ours to mend, and says nothing about the file.
  const ours = status === 0 || status === 401 || status === 403 || status >= 500;
  return ours || code === "unexpected_response"
    ? { ok: false, refusal: "unreachable", detail: null, errorCode }
    : { ok: false, refusal: "refused", detail: detail ?? null, errorCode };
}

function reasonOf(error: string | null, failedRoutes: readonly string[]): string | null {
  return (
    error ?? (failedRoutes.length === 0 ? null : `Pages that failed: ${failedRoutes.join(", ")}`)
  );
}

/** Sends templates to Jellycube and reads what its check found. */
export function createWebsiteTemplates(options: WebsiteTemplatesOptions): WebsiteTemplates {
  const { templates }: Jellycube = createJellycube({
    ...sdkOptions(options.keys, options.publicUrl),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });

  /** A change to a template that is already gone has nothing left to do. */
  async function change(run: () => Promise<unknown>): Promise<TemplateAnswer<null>> {
    try {
      await run();
      return { ok: true, value: null };
    } catch (error) {
      return error instanceof JellycubeError && error.status === 404
        ? { ok: true, value: null }
        : refusalOf(error);
    }
  }

  return {
    rename: (templateId, name) =>
      change(() => templates.rename({ tenantRef: PLATFORM_REF, templateId, name })),
    remove: (templateId) => change(() => templates.delete({ tenantRef: PLATFORM_REF, templateId })),

    async upload({ name, archive }) {
      try {
        const { templateId } = await templates.upload({ tenantRef: PLATFORM_REF, name, archive });
        return { ok: true, value: { templateId } };
      } catch (error) {
        return refusalOf(error);
      }
    },

    async read(templateId) {
      try {
        const now = await templates.get({ tenantRef: PLATFORM_REF, templateId });
        const detail = now.status === "failed" ? reasonOf(now.error, now.failedRoutes) : null;
        return { ok: true, value: { state: now.status, detail } };
      } catch (error) {
        return error instanceof JellycubeError && error.status === 404
          ? { ok: true, value: null }
          : refusalOf(error);
      }
    },
  };
}

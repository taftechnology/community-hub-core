import { randomUUID } from "node:crypto";

import { findActiveFormByKeyIn, projectPublicSchema, type ActiveForm } from "@community-hub/forms";

import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "../env.js";
import { submitPublicForm, type FormsPublicDeps } from "../forms-public-routes.js";
import type { GateRoute } from "../gate.js";
import { servePublicRead, type MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { FORMS_BODY_MAX_BYTES } from "../server.js";
import { APP_KEY_PREFIX, dataFromFlatEntries, mapAppAnswers } from "./answer-keys.js";
import { readRefusal } from "./home-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  serviceUnavailable,
  tooMany,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The form schema and the form submit the app makes (spec 2026-12-17-mobile-compat-router, "Form
// submissions from the app"). The submit is the web submit's own function, `submitPublicForm`, with
// no origin, `under_18` from the app's own consent box only, and the app's own limit on top.

export const FILE_MESSAGE = "Files can't be sent from the app. Please use the parish website.";
export const CHECK_ANSWERS_MESSAGE = "Please check your answers.";
export const FORM_CHANGED_MESSAGE = "This form has changed. Please open it again.";
const NOT_FOUND = "Form not found";

/**
 * The web form's under-18 question (ADR 0035, "Is this about someone under 18?"), sent to the app as
 * the last field, a `consent` the app already renders as an unticked checkbox. The key is not a UUID,
 * so no core field key can ever equal it, and it has no dot (the app turns dots in `field_<id>`).
 */
export const UNDER_18_KEY = "under_18";
export const UNDER_18_QUESTION = "Is this about someone under 18?";

/** The app's own limit, on top of the forms submission limit: per address and community. */
export const APP_SUBMIT_LIMIT = { name: "forms.app_submit", windowSeconds: 60, limit: 6 } as const;

type LegacyColumn = { id: string; label: string; type: string; options?: string[] };
type LegacyField = {
  id: string;
  type: string;
  label: string;
  required: boolean;
  placeholder?: string;
  description?: string;
  titleText?: string;
  options?: string[];
  columns?: LegacyColumn[];
  fields?: LegacyField[];
};

type PublicField = ReturnType<typeof projectPublicSchema>["fields"][number];

/** The app shows an option by its label and sends the label back; the submit maps it to the value. */
function legacyField(field: PublicField): LegacyField {
  const out: LegacyField = {
    id: field.key,
    type: field.type,
    label: field.label,
    required: field.required,
  };
  if (field.placeholder !== undefined) out.placeholder = field.placeholder;
  if (field.help !== undefined) out.description = field.help;
  if (field.type === "title") out.titleText = field.label;
  if (field.options !== undefined) out.options = field.options.map((o) => o.label);
  if (field.columns !== undefined) {
    out.columns = field.columns.map((column) => ({
      id: column.key,
      label: column.label,
      type: column.type,
      ...(column.options === undefined ? {} : { options: column.options.map((o) => o.label) }),
    }));
  }
  if (field.fields !== undefined) out.fields = field.fields.map(legacyField);
  return out;
}

type NestedField = { readonly type: string; readonly fields?: readonly NestedField[] };

/** A file field anywhere in the fields, a section's own fields included. */
export function hasFileField(fields: readonly NestedField[]): boolean {
  return fields.some(
    (field) => field.type === "file" || (field.fields !== undefined && hasFileField(field.fields)),
  );
}

/** The app cannot upload, so a form with a file field is not served to it (spec, "Mobile app (M9)"). */
function servedToApp(form: ActiveForm): boolean {
  return !hasFileField(form.version.definition.fields);
}

export function mapForm(form: ActiveForm) {
  const projected = projectPublicSchema(
    { slug: form.slug, title: form.title, description: form.description },
    { number: form.version.number, definition: form.version.definition },
  );
  return {
    id: form.formId,
    title: form.title,
    slug: form.slug,
    description: form.description,
    fields: [
      ...projected.fields.map(legacyField),
      { id: UNDER_18_KEY, type: "consent", label: UNDER_18_QUESTION, required: false },
    ],
  };
}

/** Only a ticked box counts; anything else, or nothing, is the unticked box of the web form. */
function ticked(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

/** `data` of the app's body: JSON `{data:{...}}`, or the same fields flat as multipart. */
async function readData(
  request: Request,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.toLowerCase().startsWith("multipart/form-data")) {
      const form = await request.formData();
      const { data, hasFile } = dataFromFlatEntries(form.entries());
      return hasFile ? { ok: false, response: legacyError(422, FILE_MESSAGE) } : { ok: true, data };
    }
    const parsed: unknown = JSON.parse(await request.text());
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const body = parsed as Record<string, unknown>;
      const data = body["data"];
      if (typeof data === "object" && data !== null && !Array.isArray(data)) {
        return { ok: true, data: data as Record<string, unknown> };
      }
      return { ok: true, data: body };
    }
  } catch {
    // Falls through to the 422.
  }
  return { ok: false, response: legacyError(422, CHECK_ANSWERS_MESSAGE) };
}

export function formSpecs(home: MobileHomePublicDeps, forms: FormsPublicDeps): CompatSpec[] {
  const read = (communityId: string, address: string | undefined, key: string) =>
    servePublicRead<{ form: ActiveForm | null }>(home, {
      communityId,
      address,
      work: async (tx) => ({ form: await findActiveFormByKeyIn(tx, key) }),
    });

  const schema: CompatSpec["run"] = async ({ community, address, params }) => {
    const result = await read(community.id, address, params["id"] ?? "");
    if (result.kind !== "ok") {
      return result.kind === "not_found" ? legacyError(404, NOT_FOUND) : readRefusal(result);
    }
    const form = result.body.form;
    return form === null || !servedToApp(form)
      ? legacyError(404, NOT_FOUND)
      : legacyJson(200, { success: true, data: mapForm(form) });
  };

  const submit: CompatSpec["run"] = async ({ request, community, address, params }) => {
    const key = forms.config.limiterKey;
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return serviceUnavailable();
    }
    const body = await readData(request);
    if (!body.ok) {
      return body.response;
    }
    const found = await read(community.id, address, params["slug"] ?? "");
    if (found.kind !== "ok") {
      return found.kind === "not_found" ? legacyError(404, NOT_FOUND) : readRefusal(found);
    }
    const form = found.body.form;
    if (form === null || !servedToApp(form)) {
      return legacyError(404, NOT_FOUND);
    }
    // The box is read here and taken out of the answers, so it is never a form answer.
    const { [`${APP_KEY_PREFIX}${UNDER_18_KEY}`]: box, ...rest } = body.data;
    const result = await submitPublicForm(forms, {
      communityId: community.id,
      formSlug: form.slug,
      origin: undefined,
      limiterKey: key,
      address,
      version: form.version.number,
      token: randomUUID(),
      // Only the app's own box sets it. A date of birth under 18 in the answers still makes a child
      // submission (ADR 0035), exactly as on the web.
      under18: ticked(box),
      answers: mapAppAnswers(form.version.definition.fields, rest),
      extraLimit: APP_SUBMIT_LIMIT,
    });
    switch (result.kind) {
      case "created":
        return legacyJson(200, { success: true });
      case "rate_limited":
        return tooMany();
      case "not_found":
        return legacyError(404, NOT_FOUND);
      case "form_changed":
        return legacyError(422, FORM_CHANGED_MESSAGE);
      default:
        return legacyError(422, CHECK_ANSWERS_MESSAGE);
    }
  };

  return [
    { method: "GET", path: "/mobile-app/form/{id}", run: schema },
    {
      method: "POST",
      path: "/forms/{slug}/submit",
      bodyMaxBytes: FORMS_BODY_MAX_BYTES,
      run: submit,
    },
  ];
}

export function compatFormRoutes(
  deps: CompatDeps,
  home: MobileHomePublicDeps,
  forms: FormsPublicDeps,
): GateRoute[] {
  return compatRoutes(deps, formSpecs(home, forms));
}

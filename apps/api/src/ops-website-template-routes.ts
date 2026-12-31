import {
  TEMPLATE_COVER_MAX_BYTES,
  TEMPLATE_PIECE_BYTES,
} from "@community-hub/contracts/website-template-limits";
import {
  opsWebsiteTemplateCoverResponse,
  opsWebsiteTemplateIdBody,
  opsWebsiteTemplatePieceBody,
  opsWebsiteTemplatesListBody,
  opsWebsiteTemplatesListResponse,
  opsWebsiteTemplateStartBody,
  opsWebsiteTemplateStartResponse,
  opsWebsiteTemplateUpdateBody,
  type WebsiteTemplateErrorCode,
} from "@community-hub/contracts/website-templates";
import { newId } from "@community-hub/db";
import {
  recordPlatformOperatorEvent,
  type RecordPlatformOperatorEventInput,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  addWebsiteTemplate,
  claimWebsiteTemplate,
  deleteWebsiteTemplate,
  findWebsiteTemplate,
  isWebsiteTemplateBusy,
  listWebsiteTemplates,
  markWebsiteTemplateChecking,
  markWebsiteTemplateFailed,
  markWebsiteTemplateReady,
  readWebsiteTemplateCover,
  readWebsiteTemplateFile,
  saveWebsiteTemplatePiece,
  sweepWebsiteTemplates,
  updateWebsiteTemplate,
} from "@community-hub/tenancy";
import type { WebsiteTemplates } from "@community-hub/website-jellycube";

import type { Checkout } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
import {
  OPS_WEBSITE_TEMPLATE_PIECE,
  OPS_WEBSITE_TEMPLATE_START,
  OPS_WEBSITE_TEMPLATE_UPDATE,
  type GateRoute,
} from "./gate.js";
import { APPS_MANAGE, APPS_VIEW } from "./ops-app-routes.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  jsonResponse,
  requireOperator,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type PlatformSql = Parameters<typeof listWebsiteTemplates>[0];

export type OpsWebsiteTemplateDeps = {
  checkout: Checkout<OpsSql>;
  now: () => Date;
  log: (message: string) => void;
  /** Unset where Jellycube's settings are unset. */
  provider: WebsiteTemplates | undefined;
  /** Sending 64 MB takes longer than a request may, so it runs after the answer. */
  background: Pick<DeferredTracker, "run">;
};

// Templates have the App Registry's rule: `platform_admin` changes them, `platform_support` reads.
const viewRule: OpsRule = { permission: APPS_VIEW };
const manageRule: OpsRule = { permission: APPS_MANAGE };

const STATUS: Readonly<Record<WebsiteTemplateErrorCode, number>> = {
  not_set_up: 503,
  busy: 409,
  not_found: 404,
  unreachable: 503,
  file_invalid: 400,
  cover_invalid: 400,
};

function failure(code: WebsiteTemplateErrorCode): Response {
  return jsonResponse(STATUS[code], { error: code });
}

const startsWith = (bytes: Uint8Array, signature: readonly number[]) =>
  signature.every((byte, index) => bytes[index] === byte);
const isJpeg = (bytes: Uint8Array) => startsWith(bytes, [0xff, 0xd8, 0xff]);
const isCover = (bytes: Uint8Array) =>
  isJpeg(bytes) && bytes.byteLength <= TEMPLATE_COVER_MAX_BYTES;
const isZip = (bytes: Uint8Array) => startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]);

// Routes for the website template library in the ops console (spec
// 2026-12-31-jellycube-host-adapter, "Website templates"). An upload is three calls: start, one for
// each piece, and finish. An upload, a change and a deletion each record their operator event BEFORE
// anything else; the row keeps the id of its upload's event. Only a change takes a ticket. No fresh
// passkey: nothing here changes a community's website. A failure is logged by stage only.
export function opsWebsiteTemplateRoutes(
  deps: OpsWebsiteTemplateDeps,
  guard: OpsGuardDeps,
): GateRoute[] {
  const platform = <T>(run: (sql: PlatformSql) => Promise<T>): Promise<T> =>
    deps.checkout("platform", (sql) => run(sql as PlatformSql));

  const record = (
    event: Pick<RecordPlatformOperatorEventInput, "operatorUserId" | "action" | "ticketReference">,
  ): Promise<string> =>
    deps.checkout("identity", (sql) =>
      recordPlatformOperatorEvent(sql, {
        ...event,
        requestId: getRequestContext().requestId,
        now: deps.now(),
      }),
    );

  /** A template that may be changed: Jellycube deletes none while it is checking it. */
  async function settled(id: string) {
    await platform((sql) => sweepWebsiteTemplates(sql, deps.now()));
    const template = await platform((sql) => findWebsiteTemplate(sql, id));
    if (template === null) return failure("not_found");
    return template.state === "sending" || template.state === "checking"
      ? failure("busy")
      : template;
  }

  function route(
    pattern: string,
    rule: OpsRule,
    work: (request: Request, operatorUserId: string) => Promise<Response>,
    largeBody?: "website-template",
  ): GateRoute {
    return {
      method: "POST",
      pattern,
      surface: "ops",
      billing: "exempt",
      ...(largeBody === undefined ? {} : { largeBody }),
      handle: async (request) => {
        const operator = await requireOperator(guard, request, rule);
        if (operator instanceof Response) {
          return operator;
        }
        try {
          return await work(request, operator.userId);
        } catch {
          deps.log(`ops_website_template_failed:${pattern}`);
          return jsonResponse(503, { error: "unavailable" });
        }
      },
    };
  }

  /** Asks Jellycube about the templates it is still checking. A lost answer is asked for again. */
  async function refresh(provider: WebsiteTemplates): Promise<void> {
    const rows = await platform((sql) => listWebsiteTemplates(sql));
    for (const { id, state, providerTemplateId } of rows) {
      if (state !== "checking" || providerTemplateId === null) {
        continue;
      }
      const answer = await provider.read(providerTemplateId);
      if (!answer.ok) {
        deps.log("ops_website_template_read_failed");
        continue;
      }
      const now = deps.now();
      const found = answer.value;
      if (found === null) {
        await platform((sql) =>
          markWebsiteTemplateFailed(sql, { id, problem: "refused", detail: null, now }),
        );
      } else if (found.state === "ready") {
        await platform((sql) => markWebsiteTemplateReady(sql, { id, now }));
      } else if (found.state === "failed") {
        const { detail } = found;
        await platform((sql) =>
          markWebsiteTemplateFailed(sql, { id, problem: "check_failed", detail, now }),
        );
      }
    }
  }

  async function send(
    provider: WebsiteTemplates,
    { id, name, sizeBytes }: { id: string; name: string; sizeBytes: number },
  ): Promise<void> {
    const archive = await platform((sql) =>
      readWebsiteTemplateFile(sql, { id, sizeBytes, pieceBytes: TEMPLATE_PIECE_BYTES }),
    );
    if (archive === null) {
      return;
    }
    const answer = await provider.upload({ name, archive });
    const now = deps.now();
    if (answer.ok) {
      const providerTemplateId = answer.value.templateId;
      await platform((sql) => markWebsiteTemplateChecking(sql, { id, providerTemplateId, now }));
      return;
    }
    deps.log(`ops_website_template_send_failed:${answer.errorCode ?? "NO_ANSWER"}`);
    const { refusal: problem, detail } = answer;
    await platform((sql) => markWebsiteTemplateFailed(sql, { id, problem, detail, now }));
  }

  return [
    route("/v1/ops/website-templates/list", viewRule, async (request) => {
      if ((await readJson(request, opsWebsiteTemplatesListBody)) === undefined) return empty(400);
      await platform((sql) => sweepWebsiteTemplates(sql, deps.now()));
      if (deps.provider !== undefined) {
        await refresh(deps.provider);
      }
      const rows = await platform((sql) => listWebsiteTemplates(sql));
      return jsonResponse(
        200,
        opsWebsiteTemplatesListResponse.parse({
          setUp: deps.provider !== undefined,
          templates: rows.map((row) => ({
            id: row.id,
            name: row.name,
            fileName: row.fileName,
            state: row.state,
            problem: row.problem,
            detail: row.detail,
            hasCover: row.hasCover,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          })),
        }),
      );
    }),

    route("/v1/ops/website-templates/cover", viewRule, async (request) => {
      const body = await readJson(request, opsWebsiteTemplateIdBody);
      if (body === undefined) return empty(400);
      const cover = await platform((sql) => readWebsiteTemplateCover(sql, body.id));
      return cover === null
        ? failure("not_found")
        : jsonResponse(
            200,
            opsWebsiteTemplateCoverResponse.parse({ cover: Buffer.from(cover).toString("base64") }),
          );
    }),

    route(
      OPS_WEBSITE_TEMPLATE_START,
      manageRule,
      async (request, operatorUserId) => {
        const body = await readJson(request, opsWebsiteTemplateStartBody);
        if (body === undefined) return empty(400);
        if (deps.provider === undefined) return failure("not_set_up");
        const cover = body.cover === null ? null : Buffer.from(body.cover, "base64");
        if (cover !== null && !isCover(cover)) return failure("cover_invalid");
        await platform((sql) => sweepWebsiteTemplates(sql, deps.now()));
        if (await platform((sql) => isWebsiteTemplateBusy(sql))) return failure("busy");
        const operatorEventId = await record({ operatorUserId, action: "website_template_upload" });
        const id = newId();
        await platform((sql) =>
          addWebsiteTemplate(sql, {
            id,
            name: body.name,
            fileName: body.fileName,
            sizeBytes: body.sizeBytes,
            cover,
            operatorEventId,
            now: deps.now(),
          }),
        );
        return jsonResponse(201, opsWebsiteTemplateStartResponse.parse({ id }));
      },
      "website-template",
    ),

    route(
      OPS_WEBSITE_TEMPLATE_PIECE,
      manageRule,
      async (request) => {
        const body = await readJson(request, opsWebsiteTemplatePieceBody);
        if (body === undefined) return empty(400);
        const { id, position } = body;
        const bytes = Buffer.from(body.bytes, "base64");
        if (position === 0 && !isZip(bytes)) return failure("file_invalid");
        const saved = await platform((sql) =>
          saveWebsiteTemplatePiece(sql, {
            id,
            position,
            bytes,
            pieceBytes: TEMPLATE_PIECE_BYTES,
            now: deps.now(),
          }),
        );
        return saved === "saved"
          ? empty(204)
          : failure(saved === "not_found" ? "not_found" : "file_invalid");
      },
      "website-template",
    ),

    route("/v1/ops/website-templates/finish", manageRule, async (request) => {
      const body = await readJson(request, opsWebsiteTemplateIdBody);
      if (body === undefined) return empty(400);
      const { provider } = deps;
      if (provider === undefined) return failure("not_set_up");
      const { id } = body;
      const claim = await platform((sql) => claimWebsiteTemplate(sql, { id, now: deps.now() }));
      if (claim.result === "claimed") {
        const { name, sizeBytes } = claim;
        deps.background.run(() => send(provider, { id, name, sizeBytes }));
        return empty(204);
      }
      if (claim.result === "already") return empty(204);
      return failure(claim.result === "incomplete" ? "file_invalid" : claim.result);
    }),

    route(
      OPS_WEBSITE_TEMPLATE_UPDATE,
      manageRule,
      async (request, operatorUserId) => {
        const body = await readJson(request, opsWebsiteTemplateUpdateBody);
        if (body === undefined) return empty(400);
        const { provider } = deps;
        if (provider === undefined) return failure("not_set_up");
        const { id, name, ticketReference } = body;
        const cover =
          typeof body.cover === "string" ? Buffer.from(body.cover, "base64") : body.cover;
        if (cover && !isCover(cover)) return failure("cover_invalid");
        const template = await settled(id);
        if (template instanceof Response) return template;
        await record({ operatorUserId, action: "website_template_update", ticketReference });
        const { providerTemplateId } = template;
        if (providerTemplateId !== null && name !== template.name) {
          const answer = await provider.rename(providerTemplateId, name);
          if (!answer.ok) {
            deps.log(`ops_website_template_rename_failed:${answer.errorCode ?? "NO_ANSWER"}`);
            return failure("unreachable");
          }
        }
        await platform((sql) => updateWebsiteTemplate(sql, { id, name, cover, now: deps.now() }));
        return empty(204);
      },
      "website-template",
    ),

    route("/v1/ops/website-templates/delete", manageRule, async (request, operatorUserId) => {
      const body = await readJson(request, opsWebsiteTemplateIdBody);
      if (body === undefined) return empty(400);
      const { provider } = deps;
      if (provider === undefined) return failure("not_set_up");
      const template = await settled(body.id);
      if (template instanceof Response) return template;
      await record({ operatorUserId, action: "website_template_delete" });
      const { providerTemplateId } = template;
      if (providerTemplateId !== null) {
        const answer = await provider.remove(providerTemplateId);
        if (!answer.ok) {
          deps.log(`ops_website_template_delete_failed:${answer.errorCode ?? "NO_ANSWER"}`);
          return failure("unreachable");
        }
      }
      await platform((sql) => deleteWebsiteTemplate(sql, body.id));
      return empty(204);
    }),
  ];
}

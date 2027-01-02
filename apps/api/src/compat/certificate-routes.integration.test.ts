import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createGate } from "../gate.js";
import { runRetention } from "../retention-timer.js";
import { ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { TOO_MANY_MESSAGE } from "./router.js";
import { compatAuthRoutes } from "./auth-routes.js";
import {
  CERTIFICATES_UNAVAILABLE_MESSAGE,
  NOT_CANCELLABLE_MESSAGE,
  compatCertificateRoutes,
} from "./certificate-routes.js";

// Task 3 of the certifications plan: the three legacy certificate calls through the real routes,
// over a real database and an in-memory file store. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;
const UNAUTHENTICATED = { message: "Unauthenticated." };
const UNAUTHORIZED = { success: false, message: "Unauthorized" };
const NOT_FOUND = { success: false, message: "Request not found" };
const CANARY_PERSON = "Zelda Canary-Nobody";
const CANARY_PURPOSE = "Canary purpose text 7731";

describe("compat certificate routes, real database", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes([
      ...compatAuthRoutes(h.compatDeps, h.handlers),
      ...compatCertificateRoutes(h.compatDeps, h.handlers),
    ]);
  });
  afterAll(async () => {
    await h.stop();
  });

  async function member(w: W, name: [string, string] = ["Pat", "Parishioner"]) {
    const email = h.address();
    const personId = await h.contact(w, { email, name });
    const { token, userId } = await h.signIn(w, email);
    return { email, personId, token, userId, auth: { authorization: `Bearer ${token}` } };
  }

  const request = (w: W, body: unknown, headers: Record<string, string> = {}) =>
    h.call(w, "POST", "/api/mobile-app/certificate-request", { json: body, headers });
  const history = (w: W, headers: Record<string, string> = {}, base = "/api") =>
    h.call(w, "GET", `${base}/mobile-app/certificate-history`, { headers });
  const cancel = (w: W, id: string, headers: Record<string, string> = {}) =>
    h.call(w, "DELETE", `/api/mobile-app/certificate-requests/${id}`, { headers });

  const adultBody = {
    documentType: "Baptismal Certificate",
    person: "Pat Parishioner",
    purpose: "For a school enrolment",
    delivery: "EMAIL",
  };

  async function rows(w: W) {
    return h.direct<
      {
        id: string;
        contact_id: string;
        is_child: boolean;
        status: string;
        reference_no: string;
        file_id: string | null;
        document_type_set: boolean;
        details_set: boolean;
        child_details_set: boolean;
      }[]
    >`
      select id::text, contact_id::text, is_child, status, reference_no, file_id::text,
        document_type is not null as document_type_set, details is not null as details_set,
        child_details is not null as child_details_set
      from app.certificate_requests
      where org_id = ${w.orgId}::uuid order by created_at, id
    `;
  }

  async function readyFile(w: W): Promise<string> {
    const id = newId();
    await h.direct`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key, created_by, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, 'certificate_pdf', 'application/pdf', 10, 'ready', 'etag', ${`k/${id}`}, ${newId()}::uuid, now(), now())
    `;
    return id;
  }

  async function fileStatus(id: string): Promise<string | undefined> {
    const found = await h.direct<{ status: string }[]>`
      select status from app.files where id = ${id}::uuid
    `;
    return found[0]?.status;
  }

  it("requests, lists and cancels, in Laravel's shapes, on /api and /api/v1", async () => {
    const w = await h.world("ce-flow");
    const m = await member(w);
    const made = await request(w, adultBody, m.auth);
    expect(made.status).toBe(200);
    expect(made.headers.get("cache-control")).toBe("no-store");
    const data = (made.json as { success: boolean; data: Record<string, unknown> }).data;
    expect(Object.keys(data).sort()).toEqual(["estimated_days", "id", "reference_no", "status"]);
    expect(data).toMatchObject({ status: "PENDING", estimated_days: 5 });
    expect(String(data.reference_no)).toMatch(/^REQ-[A-Z0-9]{6}$/);
    expect(String(data.id)).toMatch(/^[0-9a-f-]{36}$/);

    const listed = await history(w, m.auth);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    const items = (listed.json as { success: boolean; data: Record<string, unknown>[] }).data;
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0] ?? {}).sort()).toEqual(
      [
        "download_url",
        "estimated_days",
        "for",
        "id",
        "reference_no",
        "requested_at",
        "status",
        "type",
      ].sort(),
    );
    expect(items[0]).toMatchObject({
      id: data.id,
      type: "Baptismal Certificate",
      status: "PENDING",
      for: "Pat Parishioner",
      reference_no: data.reference_no,
      estimated_days: 5,
      download_url: null,
    });
    expect(String(items[0]?.requested_at)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await history(w, m.auth, "/api/v1")).status).toBe(200);

    // An adult's request is sealed under the community key: no child column is set.
    const stored = await rows(w);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      contact_id: m.personId,
      is_child: false,
      document_type_set: true,
      details_set: true,
      child_details_set: false,
    });

    const gone = await cancel(w, String(data.id), m.auth);
    expect(gone.status).toBe(200);
    expect(gone.headers.get("cache-control")).toBe("no-store");
    expect(gone.json).toEqual({ success: true, message: "Request canceled successfully" });
    expect(await rows(w)).toEqual([]);
    const again = await cancel(w, String(data.id), m.auth);
    expect(again.status).toBe(404);
    expect(again.json).toEqual(NOT_FOUND);
  });

  it("seals a name nobody recognises as a child's request, which only its writer reads back", async () => {
    const w = await h.world("ce-child");
    const m = await member(w);
    const other = await member(w, ["Robin", "Other"]);
    const made = await request(
      w,
      { ...adultBody, person: CANARY_PERSON, purpose: CANARY_PURPOSE },
      m.auth,
    );
    expect(made.status).toBe(200);
    const stored = await rows(w);
    expect(stored[0]).toMatchObject({
      is_child: true,
      document_type_set: false,
      details_set: false,
      child_details_set: true,
    });
    const mine = (await history(w, m.auth)).json as { data: Record<string, unknown>[] };
    expect(mine.data[0]).toMatchObject({ for: CANARY_PERSON, type: "Baptismal Certificate" });
    const theirs = (await history(w, other.auth)).json as { data: unknown[] };
    expect(theirs.data).toEqual([]);
    // The canary values are in no log line, audit row or clear column.
    const audit = await h.direct<{ t: string }[]>`
      select row_to_json(a)::text as t from app.audit_events a where org_id = ${w.orgId}::uuid
    `;
    const everything = JSON.stringify([h.logs, audit, stored]);
    expect(everything).not.toContain(CANARY_PERSON);
    expect(everything).not.toContain(CANARY_PURPOSE);
    expect(everything).not.toContain("Canary");
    expect(audit.some((r) => r.t.includes("certifications.request.created"))).toBe(true);
  });

  it("answers 422 with Laravel's messages, and writes nothing", async () => {
    const w = await h.world("ce-422");
    const m = await member(w);
    const cases: [unknown, Record<string, string[]>][] = [
      [
        {},
        {
          documentType: ["The document type field is required."],
          person: ["The person field is required."],
          delivery: ["The delivery field is required."],
        },
      ],
      [
        { ...adultBody, documentType: "Birth Certificate" },
        { documentType: ["The selected document type is invalid."] },
      ],
      [{ ...adultBody, delivery: "POST" }, { delivery: ["The selected delivery is invalid."] }],
    ];
    for (const [body, errors] of cases) {
      const answer = await request(w, body, m.auth);
      expect(answer.status, JSON.stringify(body)).toBe(422);
      expect(answer.json).toEqual({ success: false, message: "Validation error", errors });
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    const raw = await h.call(w, "POST", "/api/mobile-app/certificate-request", {
      raw: "not json",
      headers: m.auth,
    });
    expect(raw.status).toBe(422);
    expect(await rows(w)).toEqual([]);
    // The auth answer comes before validation.
    expect((await request(w, {})).status).toBe(401);
  });

  it("answers 401 {message} for no token, a dead token and a token for another community", async () => {
    const a = await h.world("ce-auth-a");
    const b = await h.world("ce-auth-b");
    const email = h.address();
    await h.contact(a, { email });
    await h.contact(b, { email });
    const inA = await h.signIn(a, email);
    await h.signIn(b, email);
    const tokens: (Record<string, string> | undefined)[] = [
      undefined,
      { authorization: "Bearer not-a-token" },
      { authorization: `Bearer ${inA.token}` },
    ];
    for (const headers of tokens) {
      for (const answer of [
        await request(b, adultBody, headers),
        await history(b, headers),
        await cancel(b, newId(), headers),
      ]) {
        expect(answer.status).toBe(401);
        expect(answer.json).toEqual(UNAUTHENTICATED);
        expect(answer.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(await rows(b)).toEqual([]);
  });

  it("answers 401 Unauthorized for a deactivated member", async () => {
    const w = await h.world("ce-block");
    const m = await member(w);
    await h.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${m.userId}::uuid
    `;
    for (const answer of [
      await request(w, adultBody, m.auth),
      await history(w, m.auth),
      await cancel(w, newId(), m.auth),
    ]) {
      expect(answer.status).toBe(401);
      expect(answer.json).toEqual(UNAUTHORIZED);
    }
    expect(await rows(w)).toEqual([]);
  });

  it("answers 404 for a community without mobile listing or without household records", async () => {
    const worlds = [
      await h.world("ce-noml", false, true, true),
      await h.world("ce-nohh", true, true, false),
    ];
    for (const w of worlds) {
      const m = await member(w).catch(() => null);
      const headers = m?.auth ?? {};
      for (const answer of [
        await request(w, adultBody, headers),
        await history(w, headers),
        await cancel(w, newId(), headers),
      ]) {
        // Without mobile listing nobody can sign in, so the token is missing: 401. With it, 404.
        if (m === null) {
          expect(answer.status).toBe(401);
        } else {
          expect(answer.status).toBe(404);
          expect(answer.json).toEqual({
            success: false,
            message: CERTIFICATES_UNAVAILABLE_MESSAGE,
          });
        }
      }
    }
  });

  it(
    "limits requests and cancels to 10 a minute per member, not per community",
    {
      timeout: 60_000,
    },
    async () => {
      const w = await h.world("ce-rate");
      const m = await member(w);
      const other = await member(w, ["Robin", "Other"]);
      // The limiter counts in whole clock minutes. If the calls crossed into the next minute, the
      // count would start again and the last one would pass, so start them early in a minute.
      const leftInMinute = 60_000 - (Date.now() % 60_000);
      if (leftInMinute < 20_000) {
        await new Promise((resolve) => setTimeout(resolve, leftInMinute + 50));
      }
      for (let n = 0; n < 10; n += 1) {
        expect((await request(w, adultBody, m.auth)).status).toBe(200);
      }
      const over = await request(w, adultBody, m.auth);
      expect(over.status).toBe(429);
      expect(over.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
      expect((await cancel(w, newId(), m.auth)).status).toBe(429);
      // A second member in the same community is not limited, and a read never is.
      expect((await request(w, { ...adultBody, person: "Robin Other" }, other.auth)).status).toBe(
        200,
      );
      expect((await history(w, m.auth)).status).toBe(200);
    },
  );

  it("cancels only the requester's own PENDING or PROCESSING request, and discards its PDF", async () => {
    const w = await h.world("ce-cancel");
    const m = await member(w);
    const other = await member(w, ["Robin", "Other"]);
    const ids: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      const made = await request(w, adultBody, m.auth);
      ids.push(String((made.json as { data: { id: string } }).data.id));
    }
    const [pending, processing, completed, withPdf] = ids as [string, string, string, string];
    const file = await readyFile(w);
    const doneFile = await readyFile(w);
    await h.direct`update app.certificate_requests set status = 'PROCESSING' where id = ${processing}::uuid`;
    await h.direct`update app.certificate_requests set status = 'COMPLETED', file_id = ${doneFile}::uuid where id = ${completed}::uuid`;
    await h.direct`update app.certificate_requests set file_id = ${file}::uuid where id = ${withPdf}::uuid`;

    // Not found before any read: a non-UUID answers without a token, and another contact's id answers 404.
    const noToken = await cancel(w, "not-a-uuid");
    expect(noToken.status).toBe(404);
    expect(noToken.json).toEqual(NOT_FOUND);
    const foreign = await cancel(w, pending, other.auth);
    expect(foreign.status).toBe(404);
    expect(foreign.json).toEqual(NOT_FOUND);
    expect((await rows(w)).length).toBe(4);

    const closed = await cancel(w, completed, m.auth);
    expect(closed.status).toBe(400);
    expect(closed.json).toEqual({ success: false, message: NOT_CANCELLABLE_MESSAGE });
    expect((await cancel(w, pending, m.auth)).status).toBe(200);
    expect((await cancel(w, processing, m.auth)).status).toBe(200);
    expect(await fileStatus(file)).toBe("ready");
    expect((await cancel(w, withPdf, m.auth)).status).toBe(200);
    // The route swept after commit: the object is deleted and the row removed.
    expect(await fileStatus(file)).toBeUndefined();
    expect(h.store.callsOf("delete").length).toBeGreaterThan(0);
    expect((await rows(w)).map((r) => r.id)).toEqual([completed]);
    // The refused request kept its PDF.
    expect(await fileStatus(doneFile)).toBe("ready");
  });

  it("gives a fifteen-minute attachment link for a request with a PDF, and none without", async () => {
    const w = await h.world("ce-link");
    const m = await member(w);
    const made = await request(w, adultBody, m.auth);
    const id = String((made.json as { data: { id: string } }).data.id);
    const file = await readyFile(w);
    await h.direct`update app.certificate_requests set file_id = ${file}::uuid, status = 'COMPLETED' where id = ${id}::uuid`;
    const second = await request(w, adultBody, m.auth);
    const secondId = String((second.json as { data: { id: string } }).data.id);
    const before = h.store.callsOf("presignGet").length;
    const answer = await history(w, m.auth);
    const data = (answer.json as { data: { id: string; download_url: string | null }[] }).data;
    expect(data.find((r) => r.id === id)?.download_url).toEqual(expect.stringMatching(/^https?:/));
    expect(data.find((r) => r.id === secondId)?.download_url).toBeNull();
    const calls = h.store.callsOf("presignGet").slice(before);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toMatchObject({
      expiresSeconds: 900,
      disposition: "attachment",
      filename: "certificate.pdf",
    });
    // The link names ids only.
    expect(JSON.stringify(calls[0]?.args)).not.toContain("Pat");
  });

  it("deleting the member's own account sweeps the discarded PDF", async () => {
    const w = await h.world("ce-self");
    const m = await member(w);
    const made = await request(w, adultBody, m.auth);
    const id = String((made.json as { data: { id: string } }).data.id);
    const file = await readyFile(w);
    await h.direct`update app.certificate_requests set file_id = ${file}::uuid, status = 'COMPLETED' where id = ${id}::uuid`;
    const removed = await h.call(w, "DELETE", "/api/mobile/account", { headers: m.auth });
    expect(removed.status, removed.text).toBe(200);
    expect(await rows(w)).toEqual([]);
    expect(await fileStatus(file)).toBeUndefined();
    expect(h.store.callsOf("delete").length).toBeGreaterThan(0);
  });

  it("the retention pass deletes the PDF of a purged contact", async () => {
    const w = await h.world("ce-purge");
    const m = await member(w);
    const made = await request(w, adultBody, m.auth);
    const id = String((made.json as { data: { id: string } }).data.id);
    const file = await readyFile(w);
    await h.direct`update app.certificate_requests set file_id = ${file}::uuid, status = 'COMPLETED' where id = ${id}::uuid`;
    // A purged contact has no account link left. Hide it 800 hours ago (720 hours is the purge age).
    await h.direct`delete from app.user_links where person_id = ${m.personId}::uuid`;
    await h.direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`
        update app.persons
        set deleted_at = now() - interval '800 hours', deleted_by = ${newId()}::uuid
        where id = ${m.personId}::uuid
      `;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
    await runRetention({
      checkout: h.checkout as never,
      now: () => new Date(),
      log: (message, fields) => {
        h.logs.push({ message, fields });
      },
      files: (sql) => h.filesFor(sql),
      releaseFiles: undefined,
    });
    expect(await rows(w)).toEqual([]);
    expect(await fileStatus(file)).toBeUndefined();
    expect(h.store.callsOf("delete").length).toBeGreaterThan(0);
  });

  it("is served on community hosts only: the real gate answers 404 on the API hostname", async () => {
    const w = await h.world("ce-host");
    const m = await member(w);
    const gate = createGate({
      hostnames: {
        api: "au.api.example.test",
        auth: "auth.au.example.test",
        webhooks: "webhooks.au.example.test",
        ops: "ops.au.example.test",
      },
      routes: compatCertificateRoutes(h.compatDeps, h.handlers),
      communityHostZone: ZONE,
      info: () => undefined,
    });
    const call = async (host: string, method: string, path: string, body?: unknown) =>
      gate({
        request: new Request(`https://api.test${path}`, {
          method,
          headers: {
            "x-community-hub-hostname": host,
            "content-type": "application/json",
            ...m.auth,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        remoteAddress: "10.0.0.8",
      });
    const api = "au.api.example.test";
    expect((await call(api, "GET", "/api/mobile-app/certificate-history")).status).toBe(404);
    expect((await call(api, "POST", "/api/mobile-app/certificate-request", adultBody)).status).toBe(
      404,
    );
    expect(
      (await call(api, "DELETE", `/api/mobile-app/certificate-requests/${newId()}`)).status,
    ).toBe(404);
    expect(await rows(w)).toEqual([]);
    expect((await call(w.host, "GET", "/api/mobile-app/certificate-history")).status).toBe(200);
  });

  it("logs the route pattern only", async () => {
    const w = await h.world("ce-log");
    const m = await member(w);
    h.logs.length = 0;
    const made = await request(w, adultBody, m.auth);
    const id = String((made.json as { data: { id: string } }).data.id);
    await history(w, m.auth);
    await cancel(w, id, m.auth);
    const text = JSON.stringify(h.logs);
    expect(text).toContain("/api/mobile-app/certificate-request");
    expect(text).toContain("/api/mobile-app/certificate-history");
    expect(text).toContain("/api/mobile-app/certificate-requests/{id}");
    for (const secret of [m.email, id, w.slug, w.communityId, m.token, "Pat", "school"]) {
      expect(text).not.toContain(secret);
    }
  });
});

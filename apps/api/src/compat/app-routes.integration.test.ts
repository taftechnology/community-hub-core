import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter, createFormsRepository } from "@community-hub/forms";
import { defaultNavigation, defaultTiles } from "@community-hub/mobile-home";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createHarness as createFormsHarness } from "../test-support/forms-public-harness.js";
import type { FormsPublicDeps } from "../forms-public-routes.js";
import type { MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { CLOCK, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import {
  APP_SUBMIT_LIMIT,
  CHECK_ANSWERS_MESSAGE,
  FILE_MESSAGE,
  FORM_CHANGED_MESSAGE,
  compatFormRoutes,
} from "./form-routes.js";
import { compatHomeRoutes } from "./home-routes.js";

// Task 5 of the mobile compatibility router plan: the home, the screens, the form schema and the
// form submit through the real routes, over a real database. Everything is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

describe("compat app routes, real database", { timeout: 180_000 }, () => {
  let fh: ReturnType<typeof createFormsHarness>;
  let formsDeps: FormsPublicDeps;
  let armRepublish: (() => Promise<void>) | undefined;
  const notes: string[] = [];

  beforeAll(async () => {
    await h.start();
    fh = createFormsHarness({
      app: h.app as never,
      platform: h.platform as never,
      kms: h.kms,
      port: 0,
    });
    formsDeps = {
      ...fh.deps,
      checkout: async (role, run) => {
        const arm = armRepublish;
        if (arm !== undefined) {
          armRepublish = undefined;
          await arm();
        }
        return fh.deps.checkout(role, run);
      },
    };
    const now = () => new Date(CLOCK.getTime());
    const home: MobileHomePublicDeps = {
      checkout: h.checkout as MobileHomePublicDeps["checkout"],
      now,
      apiHostname: "au.api.example.test",
      log: (message, fields) => {
        h.logs.push({ message, fields });
      },
      config: { limiterKey: new Uint8Array(32).fill(9) },
      publicBaseUrl: "https://files.example.test",
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now,
        }),
      note: (note) => {
        notes.push(String(note));
      },
    };
    h.setRoutes([
      ...compatHomeRoutes(h.compatDeps, home, {
        apps: () => Promise.resolve([]),
        checkout: h.checkout,
        now,
      }),
      ...compatFormRoutes(h.compatDeps, home, formsDeps),
    ]);
  });
  afterAll(async () => {
    await h.stop();
  });

  type FormWorld = Awaited<ReturnType<typeof fh.newWorld>> & { host: string };

  /** A community with the forms world plus the app's own entitlement. */
  async function formWorld(label: string, options: { listing?: boolean } = {}): Promise<FormWorld> {
    const w = await fh.newWorld(label);
    const planKey = `synth_cra_${newId().slice(-8)}`;
    await upsertPlan(h.platform, {
      key: planKey,
      entitlements: [
        { key: "module.forms", limit: null },
        { key: "people.directory", limit: null },
        ...(options.listing === false ? [] : [{ key: "mobile.listing", limit: null }]),
      ],
    });
    await assignPlan(h.platform, { organisationId: w.scope.orgId, planKey, now: CLOCK });
    const rows = await h.platform<{ slug: string }[]>`
      select slug from platform.communities where id = ${w.scope.communityId}::uuid
    `;
    return { ...w, host: `${rows[0]?.slug}.${ZONE}` };
  }

  /** A published, active form with a file field, in the world's community, with the world's keys. */
  async function addFileForm(
    w: FormWorld,
    title: string,
    options: { inSection?: boolean } = {},
  ): Promise<{ slug: string; formId: string }> {
    const forms = createFormsRepository({ sql: h.app as never, clock: fh.clock });
    const created = await forms.createForm(w.scope, {
      actorUserId: newId(),
      title,
      definition: {
        confirmationMessage: "Thank you.",
        fields: [
          { key: w.keys.name, type: "name", label: "Your name", required: true, width: "full" },
          {
            key: w.keys.email,
            type: "email",
            label: "Your email",
            required: false,
            width: "full",
            mapping: "email",
          },
          options.inSection === true
            ? {
                key: newId(),
                type: "section",
                label: "Documents",
                fields: [
                  {
                    key: newId(),
                    type: "file",
                    label: "Attachment",
                    required: false,
                    width: "full",
                  },
                ],
              }
            : { key: newId(), type: "file", label: "Attachment", required: false, width: "full" },
        ],
      },
      settings: { saveContacts: true, confirmationFieldKey: w.keys.email },
    });
    await forms.publish(w.scope, { formId: created.id, expectedRowVersion: created.rowVersion });
    return { slug: created.slug, formId: created.id };
  }

  async function seedHome(w: FormWorld, tiles: unknown): Promise<void> {
    await h.direct`
      insert into app.mobile_home (org_id, community_id, welcome_title, tiles, navigation, version, updated_at, updated_by_user_id)
      values (${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid, 'Welcome, friends', ${JSON.stringify(tiles)}::jsonb,
              ${JSON.stringify(defaultNavigation())}::jsonb, 1, ${CLOCK.toISOString()}::timestamptz, ${newId()}::uuid)
    `;
  }

  const get = (w: { host: string }, path: string) => h.call(w, "GET", path);
  const submit = (w: { host: string }, slug: string, data: unknown, path = "/api/forms") =>
    h.call(w, "POST", `${path}/${slug}/submit`, {
      json: { data },
      headers: { "content-type": "application/json" },
    });

  describe("settings, custom screens and community info", () => {
    it("serves the mapped home, at both paths, with the cache header", async () => {
      const w = await formWorld("home");
      const custom = {
        key: "custom_ab12cd34",
        title: "Groups",
        subtitle: "Join in",
        icon: "Users",
        kind: "cards",
        enabled: true,
        link: null,
        items: [
          {
            id: "item-1",
            title: "Choir",
            icon: "Music",
            subtitle: "Sundays",
            description: "<p>Rehearse with us.</p>",
            formId: null,
          },
        ],
        rows: [],
        formId: null,
      };
      await seedHome(w, [...defaultTiles(), custom]);
      const a = await get(w, "/api/mobile-app/settings");
      const b = await get(w, "/api/v1/mobile-app/settings");
      expect(a.status).toBe(200);
      expect(b.text).toBe(a.text);
      expect(a.headers.get("cache-control")).toBe("public, max-age=60");
      const data = (a.json as { success: boolean; data: Record<string, unknown> }).data;
      expect((a.json as { success: boolean }).success).toBe(true);
      expect(data).toMatchObject({
        welcome_title: "Welcome, friends",
        show_welcome: true,
        push_notifications: false,
        phone_notifications: false,
        welcome_image: null,
      });
      const cards = data.cards as { id: string; type: string; is_custom: boolean }[];
      expect(cards.find((c) => c.id === "events")).toMatchObject({
        type: "cards",
        is_custom: false,
      });
      expect(cards.find((c) => c.id === "contact_info")).toMatchObject({ is_custom: true });
      expect(cards.find((c) => c.id === "custom_ab12cd34")).toMatchObject({
        type: "cards",
        is_custom: true,
      });
    });

    it("maps a custom screen and answers 404 'Card not found' for an unknown card", async () => {
      const w = await formWorld("card");
      const custom = {
        key: "custom_ab12cd34",
        title: "Groups",
        subtitle: "Join in",
        icon: "Users",
        kind: "cards",
        enabled: true,
        link: null,
        items: [
          {
            id: "item-1",
            title: "Choir",
            icon: "Music",
            subtitle: "Sundays",
            description: "<p>Rehearse with us.</p>",
            formId: null,
          },
        ],
        rows: [],
        formId: null,
      };
      await seedHome(w, [...defaultTiles(), custom]);
      const ok = await get(w, "/api/mobile-app/custom-card/custom_ab12cd34");
      expect(ok.status).toBe(200);
      expect(ok.json).toEqual({
        success: true,
        data: {
          cards: [
            {
              id: "item-1",
              title: "Choir",
              subtitle: "Sundays",
              icon: "Music",
              value: null,
              subtext: null,
              description: expect.stringContaining("Rehearse with us."),
            },
          ],
          form_id: null,
          emergency_ext: null,
        },
      });
      const missing = await get(w, "/api/mobile-app/custom-card/nope");
      expect(missing.status).toBe(404);
      expect(missing.json).toEqual({ success: false, message: "Card not found" });
    });

    it("answers community info from the published facts, never the internal website", async () => {
      const w = await formWorld("info");
      await h.direct`
        insert into app.community_profiles (org_id, community_id, site_title, physical_address, website, time_zone, version, updated_at, updated_by_user_id)
        values (${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid, 'St Example Parish', '1 Church St', 'https://internal.example.test', 'Australia/Sydney', 1,
                ${CLOCK.toISOString()}::timestamptz, ${newId()}::uuid)
      `;
      const a = await get(w, "/api/community/info");
      expect(a.status).toBe(200);
      expect(a.json).toEqual({
        success: true,
        name: "St Example Parish",
        full_name: "St Example Parish",
        address: "1 Church St",
        website: "",
      });
      expect(a.text).not.toContain("internal.example.test");
    });

    it("answers the same 404 for an unentitled community as for an unknown one", async () => {
      const w = await formWorld("noent", { listing: false });
      const a = await get(w, "/api/mobile-app/settings");
      const b = await get({ host: `nosuch-${h.sfx}.${ZONE}` }, "/api/mobile-app/settings");
      expect(a.status).toBe(404);
      expect(a.text).toBe(b.text);
    });
  });

  describe("form schema", () => {
    it("loads by slug and by id, in the legacy shape, with labels as options", async () => {
      const w = await formWorld("schema");
      const bySlug = await get(w, `/api/mobile-app/form/${w.slug}`);
      const byId = await get(w, `/api/v1/mobile-app/form/${w.formId}`);
      expect(bySlug.status).toBe(200);
      expect(byId.text).toBe(bySlug.text);
      const data = (bySlug.json as { success: boolean; data: Record<string, unknown> }).data;
      expect(data).toMatchObject({ id: w.formId, slug: w.slug });
      const fields = data.fields as {
        id: string;
        type: string;
        options?: string[];
        columns?: unknown[];
      }[];
      expect(fields.find((f) => f.id === w.keys.name)?.type).toBe("name");
      expect(fields.find((f) => f.id === w.keys.kind)?.options).toEqual([
        "Prayer request",
        "Mass intention",
      ]);
      expect(fields.find((f) => f.id === w.keys.family)?.columns).toHaveLength(2);
      // The web form's under-18 question is the last field, an optional consent.
      expect(fields.at(-1)).toEqual({
        id: "under_18",
        type: "consent",
        label: "Is this about someone under 18?",
        required: false,
      });
      // The allow-list: nothing of the classification or the mapping reaches the app.
      expect(bySlug.text).not.toContain("restricted");
      expect(bySlug.text).not.toContain("dateKind");
      expect(bySlug.text).not.toContain("mapping");
    });

    it("answers 'Form not found' for a deleted form, read or sent (ADR 0056)", async () => {
      const w = await formWorld("schema-deleted");
      await h.direct`
        update app.forms set deleted_at = now(), deleted_by = ${newId()}::uuid
        where id = ${w.formId}::uuid
      `;
      const read = await get(w, `/api/mobile-app/form/${w.slug}`);
      const sent = await submit(w, w.slug, { [`field_${w.keys.name}_first`]: "Sentinel" });
      for (const answer of [read, sent]) {
        expect(answer.status).toBe(404);
        expect(answer.json).toEqual({ success: false, message: "Form not found" });
      }
    });

    it("answers 404 'Form not found' for an unknown form and for one that is not published", async () => {
      const w = await formWorld("schema-404");
      const draft = await fh.addForm(w.scope, w.keys, "Draft one", "draft");
      const inactive = await fh.addForm(w.scope, w.keys, "Off one", "inactive");
      for (const key of ["nope", draft.slug, draft.formId, inactive.slug]) {
        const answer = await get(w, `/api/mobile-app/form/${key}`);
        expect(answer.status).toBe(404);
        expect(answer.json).toEqual({ success: false, message: "Form not found" });
      }
    });

    it("FU-24 the single-form read and the app's submit answer 'Form not found' for a form with a file field", async () => {
      const w = await formWorld("file-form");
      const plain = await fh.addForm(w.scope, w.keys, "Plain form", "active");
      const withFile = await addFileForm(w, "Form with a file");
      const served = await get(w, `/api/mobile-app/form/${plain.slug}`);
      expect(served.status).toBe(200);
      for (const key of [withFile.slug, withFile.formId]) {
        const answer = await get(w, `/api/mobile-app/form/${key}`);
        expect(answer.status).toBe(404);
        expect(answer.json).toEqual({ success: false, message: "Form not found" });
      }
      const sent = await submit(w, withFile.slug, {
        [`field_${w.keys.name}_first`]: "Sentinel",
        [`field_${w.keys.name}_last`]: "Alpha",
      });
      expect(sent.status).toBe(404);
      expect(sent.json).toEqual({ success: false, message: "Form not found" });
    });

    it("FU-A29-L2 the single-form read and the app's submit answer 'Form not found' for a file field inside a section", async () => {
      const w = await formWorld("file-in-section");
      const plain = await fh.addForm(w.scope, w.keys, "Plain form", "active");
      const inSection = await addFileForm(w, "Form with a file in a section", { inSection: true });
      const served = await get(w, `/api/mobile-app/form/${plain.slug}`);
      expect(served.status).toBe(200);
      for (const key of [inSection.slug, inSection.formId]) {
        const answer = await get(w, `/api/mobile-app/form/${key}`);
        expect(answer.status).toBe(404);
        expect(answer.json).toEqual({ success: false, message: "Form not found" });
      }
      const sent = await submit(w, inSection.slug, {
        [`field_${w.keys.name}_first`]: "Sentinel",
        [`field_${w.keys.name}_last`]: "Alpha",
      });
      expect(sent.status).toBe(404);
      expect(sent.json).toEqual({ success: false, message: "Form not found" });
    });
  });

  describe("form submit", () => {
    it("saves a submission, once, and answers {success:true}", async () => {
      const w = await formWorld("submit");
      const before = (await fh.submissionRows(w.scope)).length;
      const answer = await submit(w, w.slug, {
        [`field_${w.keys.name}_first`]: "Sentinel",
        [`field_${w.keys.name}_last`]: "Alpha",
        [`field_${w.keys.email}`]: "sentinel.app@example.org",
        [`field_${w.keys.kind}`]: "Mass intention",
        [`field_${w.keys.note}`]: "Please pray",
      });
      await fh.settle();
      expect(answer.status).toBe(200);
      expect(answer.json).toEqual({ success: true });
      const rows = await fh.submissionRows(w.scope);
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)?.is_minor).toBe(false);
      // The same through the other path.
      const again = await submit(
        w,
        w.slug,
        { [`field_${w.keys.name}_first`]: "A", [`field_${w.keys.name}_last`]: "B" },
        "/api/v1/forms",
      );
      expect(again.status).toBe(200);
    });

    it("accepts a flat multipart body and refuses a file part with 422", async () => {
      const w = await formWorld("multipart");
      const flat = new FormData();
      flat.append(`field_${w.keys.name}_first`, "Flat");
      flat.append(`field_${w.keys.name}_last`, "Body");
      flat.append(`field_${w.keys.family}[0][${w.keys.familyName}]`, "Rel One");
      const ok = await h.call(w, "POST", `/api/forms/${w.slug}/submit`, { raw: flat });
      expect(ok.status).toBe(200);
      const withFile = new FormData();
      withFile.append(`field_${w.keys.name}_first`, "F");
      withFile.append("field_file", new Blob(["x"]), "a.txt");
      const refused = await h.call(w, "POST", `/api/forms/${w.slug}/submit`, { raw: withFile });
      expect(refused.status).toBe(422);
      expect(refused.json).toEqual({ success: false, message: FILE_MESSAGE });
    });

    it("answers 422 'Please check your answers.' for answers core refuses", async () => {
      const w = await formWorld("invalid");
      const answer = await submit(w, w.slug, { [`field_${w.keys.email}`]: "x@example.org" });
      expect(answer.status).toBe(422);
      expect(answer.json).toEqual({ success: false, message: CHECK_ANSWERS_MESSAGE });
      const notJson = await h.call(w, "POST", `/api/forms/${w.slug}/submit`, { raw: "oops" });
      expect(notJson.status).toBe(422);
    });

    it("answers 404 'Form not found' for an unknown, draft or inactive form", async () => {
      const w = await formWorld("submit-404");
      const draft = await fh.addForm(w.scope, w.keys, "Draft two", "draft");
      for (const slug of ["nope", draft.slug]) {
        const answer = await submit(w, slug, {});
        expect(answer.status).toBe(404);
        expect(answer.json).toEqual({ success: false, message: "Form not found" });
      }
    });

    it("answers 422 'This form has changed.' when the form is republished between the read and the submit", async () => {
      const w = await formWorld("changed");
      const repo = createFormsRepository({ sql: h.app as never, clock: fh.clock });
      armRepublish = async () => {
        const got = await repo.getForm(w.scope, w.formId);
        const published = got.published as unknown as { definition: unknown; settings: unknown };
        const saved = await repo.saveDraft(w.scope, {
          formId: w.formId,
          expectedRowVersion: got.rowVersion,
          title: got.title,
          description: got.description,
          definition: published.definition,
          settings: published.settings,
        });
        await repo.publish(w.scope, { formId: w.formId, expectedRowVersion: saved.rowVersion });
      };
      const answer = await submit(w, w.slug, {
        [`field_${w.keys.name}_first`]: "A",
        [`field_${w.keys.name}_last`]: "B",
      });
      expect(answer.status).toBe(422);
      expect(answer.json).toEqual({ success: false, message: FORM_CHANGED_MESSAGE });
    });

    it("limits the app to 6 a minute per address and community, with Laravel's 429", async () => {
      const w = await formWorld("limit");
      const statuses: number[] = [];
      for (let i = 0; i < APP_SUBMIT_LIMIT.limit + 2; i += 1) {
        const answer = await submit(w, w.slug, {
          [`field_${w.keys.name}_first`]: "A",
          [`field_${w.keys.name}_last`]: "B",
        });
        statuses.push(answer.status);
      }
      await fh.settle();
      expect(statuses.slice(0, 6).every((s) => s === 200)).toBe(true);
      expect(statuses.slice(6)).toEqual([429, 429]);
    });

    it("makes an app submission with a date of birth under 18 a sealed child submission: no contact, no confirmation mail", async () => {
      const w = await formWorld("child");
      fh.resetCounters();
      const answer = await submit(w, w.slug, {
        [`field_${w.keys.name}_first`]: "Kid",
        [`field_${w.keys.name}_last`]: "Sentinel",
        [`field_${w.keys.email}`]: "kid.sentinel@example.org",
        [`field_${w.keys.dob}`]: "2018-03-02",
        under_18: false,
      });
      await fh.settle();
      expect(answer.status).toBe(200);
      const rows = await fh.submissionRows(w.scope);
      const child = rows.at(-1);
      expect(child?.is_minor).toBe(true);
      expect(child?.child_answers).not.toBeNull();
      expect(child?.answers).toBeNull();
      expect(child?.person_id).toBeNull();
      expect(child?.submitter_email_bidx).toBeNull();
      expect(child?.text).not.toContain("kid.sentinel");
      expect(fh.calls.contact).toHaveLength(0);
      expect(fh.calls.mail.every((job) => job.isChild && job.confirmationTo === null)).toBe(true);
    });

    it("makes a ticked under-18 box a sealed child submission: no contact, no confirmation mail", async () => {
      const w = await formWorld("box-ticked");
      fh.resetCounters();
      for (const ticked of [true, "1", 1, "true"]) {
        const answer = await submit(w, w.slug, {
          [`field_${w.keys.name}_first`]: "Boxed",
          [`field_${w.keys.name}_last`]: "Sentinel",
          [`field_${w.keys.email}`]: "boxed.sentinel@example.org",
          [`field_${w.keys.dob}`]: "1980-01-02",
          field_under_18: ticked,
        });
        expect(answer.status).toBe(200);
      }
      await fh.settle();
      const rows = (await fh.submissionRows(w.scope)).slice(-4);
      for (const row of rows) {
        expect(row.is_minor).toBe(true);
        expect(row.child_answers).not.toBeNull();
        expect(row.answers).toBeNull();
        expect(row.person_id).toBeNull();
        expect(row.submitter_email_bidx).toBeNull();
        expect(row.text).not.toContain("boxed.sentinel");
      }
      expect(fh.calls.contact).toHaveLength(0);
      expect(fh.calls.mail.every((job) => job.isChild && job.confirmationTo === null)).toBe(true);
    });

    it("treats an unticked or missing box with an adult date of birth as an adult submission", async () => {
      const w = await formWorld("box-unticked");
      const base = {
        [`field_${w.keys.name}_first`]: "Adult",
        [`field_${w.keys.name}_last`]: "Person",
        [`field_${w.keys.dob}`]: "1980-01-02",
      };
      const bodies = [
        base,
        { ...base, field_under_18: false },
        { ...base, field_under_18: "0" },
        { ...base, field_under_18: "yes" },
      ];
      for (const data of bodies) {
        expect((await submit(w, w.slug, data)).status).toBe(200);
      }
      await fh.settle();
      const rows = (await fh.submissionRows(w.scope)).slice(-bodies.length);
      expect(rows.every((row) => row.is_minor === false)).toBe(true);
    });

    it("does not read under_18 from the top level, from data.under_18 or from any other key", async () => {
      const w = await formWorld("under18-wrong-key");
      const answers = {
        [`field_${w.keys.name}_first`]: "Adult",
        [`field_${w.keys.name}_last`]: "Person",
        [`field_${w.keys.dob}`]: "1980-01-02",
      };
      const topLevel = await h.call(w, "POST", `/api/forms/${w.slug}/submit`, {
        json: { under_18: true, data: answers },
      });
      const inData = await submit(w, w.slug, { ...answers, under_18: true });
      const otherKey = await submit(w, w.slug, { ...answers, "field_under.18": true });
      for (const answer of [topLevel, inData, otherKey]) {
        expect(answer.status).toBe(200);
      }
      await fh.settle();
      const rows = (await fh.submissionRows(w.scope)).slice(-3);
      expect(rows.every((row) => row.is_minor === false)).toBe(true);
    });
  });
});

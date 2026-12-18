import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { createFilesService, type FileActor } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";

import { defaultNavigation, defaultTiles } from "../domain/defaults.js";
import { MobileHomeError } from "../domain/error.js";
import { FORM_ID, item, nav, tile } from "../test/fixtures/index.js";
import { getHome, saveHomeTab, type HomeScope } from "./home.js";
import { MAX_POSTS } from "./posts.js";
import { createMobileHomeService } from "./service.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;

let direct: Direct;
let appSql: AppSql;
const store = new FakeObjectStore();
const cdn = new FakePublicFileCdn();
const NOW = new Date("2026-12-17T01:00:00.000Z");
const STAMP = NOW.toISOString();
const ACTOR = "00000000-0000-4000-8000-0000000000aa";
const uploader: FileActor = { userId: ACTOR, permissions: ["settings.manage"] };

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  const password = encodeURIComponent(runtime.passwords.app);
  appSql = createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`);
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

function service() {
  const files = createFilesService({ sql: appSql, store, cdn, now: () => NOW });
  return { files, svc: createMobileHomeService({ sql: appSql, files, now: () => NOW }) };
}

async function makeScope(): Promise<HomeScope> {
  const orgId = newId();
  const communityId = newId();
  const t = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`mh-o-${t}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`mh-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

function pngBytes(): Uint8Array {
  const out = new Uint8Array(2048).fill(0);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return out;
}

/** A checked, unattached picture upload: what the browser has after "Choose picture". */
async function uploadedPicture(scope: HomeScope): Promise<string> {
  const { files } = service();
  const created = await files.createUpload(scope, uploader, {
    purpose: "mobile_home_picture",
    contentType: "image/png",
    size: 2048,
  });
  store.put(
    `uploads/${scope.orgId}/${scope.communityId}/${created.uploadId}`,
    pngBytes(),
    "image/png",
  );
  await files.completeUpload(scope, uploader, created.uploadId);
  return created.uploadId;
}

const welcome = {
  show: true,
  style: "text",
  title: "",
  description: "",
  showTag: true,
  pictureFileId: null as string | null,
};

function latestInput(over: Partial<typeof welcome> = {}, logoFileId: string | null = null) {
  return { logoFileId, welcome: { ...welcome, ...over } };
}

async function insertPublishedForm(scope: HomeScope, slug: string): Promise<string> {
  const id = randomUUID();
  await direct`
    insert into app.forms (org_id, community_id, id, slug, title, description, status, created_by, created_at, updated_at, row_version)
    values (${scope.orgId}, ${scope.communityId}, ${id}, ${slug}, ${`Form ${slug}`}, null, 'active', ${ACTOR}::uuid, ${STAMP}::timestamptz, ${STAMP}::timestamptz, 1)`;
  await direct`
    insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, published_at, created_at)
    values (${scope.orgId}, ${scope.communityId}, ${randomUUID()}, ${id}, 1, 'published',
      ${JSON.stringify({ fields: [], confirmationMessage: "Thanks" })}::text::jsonb,
      ${JSON.stringify({ saveContacts: false, confirmationFieldKey: null })}::text::jsonb, ${STAMP}::timestamptz, ${STAMP}::timestamptz)`;
  return id;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return error instanceof MobileHomeError ? error.code : `other:${String(error)}`;
  }
}

function readHome(scope: HomeScope) {
  return withAppTransaction(appSql, scope, (tx) => getHome(tx, scope));
}

describe("the home repository, one tab at a time", () => {
  it("is null before the first save, and a first save of any tab creates version 1 with the defaults", async () => {
    const scope = await makeScope();
    const { svc } = service();
    expect(await readHome(scope)).toBeNull();
    const first = await svc.saveNavigation(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      navigation: [nav()],
    });
    expect(first.version).toBe(1);
    expect(first.tiles).toEqual(defaultTiles());
    expect(first.welcomeStyle).toBe("text");
    expect(first.welcomeShow).toBe(true);
    expect(first.navigation).toEqual([nav()]);
  });

  it("changes only its own tab's columns, and each save moves the shared version", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const a = await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({ title: "Hello", show: false }),
    });
    expect(a.version).toBe(1);
    const tiles = defaultTiles().map((t) => (t.key === "gift_shop" ? { ...t, enabled: false } : t));
    const b = await svc.saveScreens(scope, { expectedVersion: 1, actorUserId: ACTOR, tiles });
    expect(b.version).toBe(2);
    expect(b.welcomeTitle).toBe("Hello");
    expect(b.welcomeShow).toBe(false);
    expect(b.navigation).toEqual(defaultNavigation());
    const c = await svc.saveNavigation(scope, {
      expectedVersion: 2,
      actorUserId: ACTOR,
      navigation: [nav({ key: "nav_x", label: "Only" })],
    });
    expect(c.version).toBe(3);
    expect(
      (c.tiles as { key: string; enabled: boolean }[]).find((t) => t.key === "gift_shop")?.enabled,
    ).toBe(false);
    expect(c.welcomeTitle).toBe("Hello");
  });

  it("refuses a stale save, a first save over an existing row, and writes nothing", async () => {
    const scope = await makeScope();
    const { svc } = service();
    await svc.saveNavigation(scope, { expectedVersion: null, actorUserId: ACTOR, navigation: [] });
    expect(
      await codeOf(
        svc.saveNavigation(scope, {
          expectedVersion: null,
          actorUserId: ACTOR,
          navigation: [nav()],
        }),
      ),
    ).toBe("version_conflict");
    expect(
      await codeOf(
        svc.saveNavigation(scope, { expectedVersion: 7, actorUserId: ACTOR, navigation: [nav()] }),
      ),
    ).toBe("version_conflict");
    const after = await readHome(scope);
    expect(after?.version).toBe(1);
    expect(after?.navigation).toEqual([]);
  });

  it("refuses a stale write at the repository itself", async () => {
    const scope = await makeScope();
    const { svc } = service();
    await svc.saveNavigation(scope, { expectedVersion: null, actorUserId: ACTOR, navigation: [] });
    await svc.saveNavigation(scope, {
      expectedVersion: 1,
      actorUserId: ACTOR,
      navigation: [nav()],
    });
    const stale = withAppTransaction(appSql, scope, (tx) =>
      saveHomeTab(tx, scope, {
        tab: "navigation",
        input: { expectedVersion: 1, actorUserId: ACTOR, now: NOW, navigation: [] },
      }),
    );
    expect(await codeOf(stale)).toBe("version_conflict");
    expect((await readHome(scope))?.navigation).toEqual([nav()]);
  });

  it("lets exactly one of two crossing first saves win", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const results = await Promise.all(
      [1, 2].map((n) =>
        codeOf(
          svc.saveNavigation(scope, {
            expectedVersion: null,
            actorUserId: ACTOR,
            navigation: [nav({ key: `nav_${n}`, label: `L${n}` })],
          }),
        ),
      ),
    );
    expect(results.sort()).toEqual(["ok", "version_conflict"]);
    expect((await readHome(scope))?.version).toBe(1);
  });

  it("refuses invalid fields with the paths and writes nothing", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const error = await svc
      .saveNavigation(scope, {
        expectedVersion: null,
        actorUserId: ACTOR,
        navigation: [nav({ action: "bogus" })],
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MobileHomeError);
    expect((error as MobileHomeError).code).toBe("invalid_fields");
    expect(Object.keys((error as MobileHomeError).fields)).toEqual(["navigation.0.action"]);
    expect(await readHome(scope)).toBeNull();
  });

  it("is isolated by community: another community sees nothing and cannot save into this one", async () => {
    const a = await makeScope();
    const b = await makeScope();
    const { svc } = service();
    await svc.saveNavigation(a, { expectedVersion: null, actorUserId: ACTOR, navigation: [nav()] });
    expect(await readHome(b)).toBeNull();
    const crossed = await withAppTransaction(appSql, b, async (tx) => {
      const rows = await tx`select count(*)::int as n from app.mobile_home`;
      return rows[0]?.n;
    });
    expect(crossed).toBe(0);
  });
});

describe("forms on a screen", () => {
  it("accepts a published form, refuses one that is not published, keeps one already chosen", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const formId = await insertPublishedForm(scope, "enquiry");
    const withForm = defaultTiles().map((t) => (t.key === "contact_info" ? { ...t, formId } : t));
    const saved = await svc.saveScreens(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      tiles: withForm,
    });
    expect(saved.version).toBe(1);

    const unknown = defaultTiles().map((t) =>
      t.key === "contact_info" ? { ...t, formId: FORM_ID } : t,
    );
    const refused = await svc
      .saveScreens(scope, { expectedVersion: 1, actorUserId: ACTOR, tiles: unknown })
      .catch((e: unknown) => e);
    expect((refused as MobileHomeError).code).toBe("form_not_found");
    expect(Object.keys((refused as MobileHomeError).fields)).toEqual(["tiles.11.formId"]);

    await direct`update app.forms set status = 'inactive' where org_id = ${scope.orgId} and id = ${formId}`;
    const kept = withForm.map((t) => (t.key === "gift_shop" ? { ...t, enabled: false } : t));
    expect(
      (await svc.saveScreens(scope, { expectedVersion: 1, actorUserId: ACTOR, tiles: kept }))
        .version,
    ).toBe(2);
    const admin = await svc.readAdmin(scope);
    expect(admin.forms).toEqual([]);
  });

  it("lists the published forms for the admin, and for the public screen only those", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const formId = await insertPublishedForm(scope, "join-us");
    const tiles = [
      ...defaultTiles(),
      tile({ key: "custom_cards001", title: "Groups", items: [item({ formId })] }),
    ];
    await svc.saveScreens(scope, { expectedVersion: null, actorUserId: ACTOR, tiles });
    const admin = await svc.readAdmin(scope);
    expect(admin.forms).toEqual([{ id: formId, slug: "join-us", title: "Form join-us" }]);
    const screen = await svc.readPublicScreen(scope, "custom_cards001");
    expect(screen?.items[0]?.form).toEqual({ id: formId, slug: "join-us" });
    expect(await svc.readPublicScreen(scope, "events")).toBeNull();
  });
});

describe("pictures", () => {
  it("publishes a picture on save, never on upload, and keeps nothing public for a refused save", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const logo = await uploadedPicture(scope);
    expect(store.publicObjects.size).toBe(0);
    const before = store.publicObjects.size;

    // A stale save and an invalid save leave no public copy behind.
    expect(
      await codeOf(
        svc.saveLatest(scope, {
          expectedVersion: 5,
          actorUserId: ACTOR,
          latest: latestInput({}, logo),
        }),
      ),
    ).toBe("version_conflict");
    expect(
      await codeOf(
        svc.saveLatest(scope, {
          expectedVersion: null,
          actorUserId: ACTOR,
          latest: latestInput({ style: "picture" }, logo),
        }),
      ),
    ).toBe("invalid_fields");
    expect(store.publicObjects.size).toBe(before);

    const saved = await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({}, logo),
    });
    expect(saved.logoFileId).toBe(logo);
    expect(saved.logoPublicKey).not.toBeNull();
    expect(store.publicObjects.has(saved.logoPublicKey as string)).toBe(true);
    expect(store.publicObjects.size).toBe(before + 1);
  });

  it("replaces and removes a picture, discarding the old file and removing its public copy", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const first = await uploadedPicture(scope);
    const a = await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({ style: "picture", pictureFileId: first }),
    });
    const oldKey = a.welcomePicturePublicKey as string;
    expect(store.publicObjects.has(oldKey)).toBe(true);

    const second = await uploadedPicture(scope);
    const b = await svc.saveLatest(scope, {
      expectedVersion: 1,
      actorUserId: ACTOR,
      latest: latestInput({ style: "picture", pictureFileId: second }),
    });
    expect(b.welcomePictureFileId).toBe(second);
    expect(b.welcomePicturePublicKey).not.toBe(oldKey);
    expect(store.publicObjects.has(oldKey)).toBe(false);
    const status =
      await direct`select status from app.files where org_id = ${scope.orgId} and id = ${first}`;
    expect(status[0]?.status).toBe("discarded");

    const c = await svc.saveLatest(scope, {
      expectedVersion: 2,
      actorUserId: ACTOR,
      latest: latestInput({ style: "text", pictureFileId: null }),
    });
    expect(c.welcomePictureFileId).toBeNull();
    expect(c.welcomePicturePublicKey).toBeNull();
    expect(store.publicObjects.has(b.welcomePicturePublicKey as string)).toBe(false);
  });

  it("keeps a picture when only the text changes, and refuses the same file as logo and picture", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const pic = await uploadedPicture(scope);
    const a = await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({ style: "picture", pictureFileId: pic }),
    });
    const b = await svc.saveLatest(scope, {
      expectedVersion: 1,
      actorUserId: ACTOR,
      latest: latestInput({ style: "picture", pictureFileId: pic, title: "New" }),
    });
    expect(b.welcomePicturePublicKey).toBe(a.welcomePicturePublicKey);
    expect(
      await codeOf(
        svc.saveLatest(scope, {
          expectedVersion: 2,
          actorUserId: ACTOR,
          latest: latestInput({ style: "picture", pictureFileId: pic }, pic),
        }),
      ),
    ).toBe("invalid_fields");
  });

  it("refuses another community's file", async () => {
    const mine = await makeScope();
    const theirs = await makeScope();
    const { svc } = service();
    const foreign = await uploadedPicture(theirs);
    const error = await svc
      .saveLatest(mine, {
        expectedVersion: null,
        actorUserId: ACTOR,
        latest: latestInput({}, foreign),
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(await readHome(mine)).toBeNull();
  });
});

describe("one picture file in one place", () => {
  const USED = "This picture is already used. Upload it again.";

  async function statusOf(fileId: string): Promise<string | undefined> {
    const rows = await direct<
      { status: string }[]
    >`select status from app.files where id = ${fileId}::uuid`;
    return rows[0]?.status;
  }

  async function refusal(promise: Promise<unknown>): Promise<MobileHomeError> {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MobileHomeError);
    expect((error as MobileHomeError).code).toBe("invalid_fields");
    return error as MobileHomeError;
  }

  it("refuses the logo's file as the welcome picture, and discards nothing", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f = await uploadedPicture(scope);
    const h = await uploadedPicture(scope);
    await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({}, f),
    });
    const error = await refusal(
      svc.saveLatest(scope, {
        expectedVersion: 1,
        actorUserId: ACTOR,
        latest: latestInput({ style: "picture", pictureFileId: f }, h),
      }),
    );
    expect(error.fields).toEqual({ "welcome.picture": USED });
    const home = await readHome(scope);
    expect(home?.version).toBe(1);
    expect(home?.logoFileId).toBe(f);
    expect(await statusOf(f)).toBe("ready");
    expect(await statusOf(h)).toBe("checked");
  });

  it("refuses the welcome picture's file as the logo", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f = await uploadedPicture(scope);
    const h = await uploadedPicture(scope);
    await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({ style: "picture", pictureFileId: f }),
    });
    const error = await refusal(
      svc.saveLatest(scope, {
        expectedVersion: 1,
        actorUserId: ACTOR,
        latest: latestInput({ style: "picture", pictureFileId: h }, f),
      }),
    );
    expect(error.fields).toEqual({ logo: USED });
    expect(await statusOf(f)).toBe("ready");
  });

  it("refuses the welcome picture's file on a post, and the logo's file too", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f = await uploadedPicture(scope);
    const g = await uploadedPicture(scope);
    await svc.saveLatest(scope, {
      expectedVersion: null,
      actorUserId: ACTOR,
      latest: latestInput({ style: "picture", pictureFileId: f }, g),
    });
    for (const used of [f, g]) {
      const error = await refusal(
        svc.createPost(scope, {
          actorUserId: ACTOR,
          title: "T",
          text: "X",
          pictureFileId: used,
        }),
      );
      expect(error.fields).toEqual({ picture: USED });
      expect(await statusOf(used)).toBe("ready");
    }
    expect(await svc.listPosts(scope)).toEqual([]);
  });

  it("refuses one post's file on another post, on create and on update", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f = await uploadedPicture(scope);
    const first = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "One",
      text: "X",
      pictureFileId: f,
    });
    const copies = store.publicObjects.size;
    const error = await refusal(
      svc.createPost(scope, { actorUserId: ACTOR, title: "Two", text: "X", pictureFileId: f }),
    );
    expect(error.fields).toEqual({ picture: USED });
    const second = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "Two",
      text: "X",
      pictureFileId: null,
    });
    const onUpdate = await refusal(
      svc.updatePost(scope, { id: second.id, title: "Two", text: "X", pictureFileId: f }),
    );
    expect(onUpdate.fields).toEqual({ picture: USED });
    expect(await statusOf(f)).toBe("ready");
    const posts = await svc.listPosts(scope);
    expect(posts.find((p) => p.id === first.id)?.pictureFileId).toBe(f);
    expect(posts.find((p) => p.id === second.id)?.pictureFileId).toBeNull();
    // A refused save leaves no stray public copy.
    expect(store.publicObjects.size).toBe(copies);
  });

  it("lets a post keep its own file when only its text changes", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f = await uploadedPicture(scope);
    const post = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "One",
      text: "X",
      pictureFileId: f,
    });
    const edited = await svc.updatePost(scope, {
      id: post.id,
      title: "One!",
      text: "X",
      pictureFileId: f,
    });
    expect(edited.pictureFileId).toBe(f);
    expect(edited.picturePublicKey).toBe(post.picturePublicKey);
  });

  it("refuses another community's file on the logo, a post's create and a post's update", async () => {
    const mine = await makeScope();
    const theirs = await makeScope();
    const { svc } = service();
    const foreign = await uploadedPicture(theirs);
    const mark = store.publicObjects.size;
    const own = await svc.createPost(mine, {
      actorUserId: ACTOR,
      title: "Mine",
      text: "X",
      pictureFileId: null,
    });
    const codes = await Promise.all(
      [
        svc.saveLatest(mine, {
          expectedVersion: null,
          actorUserId: ACTOR,
          latest: latestInput({}, foreign),
        }),
        svc.createPost(mine, { actorUserId: ACTOR, title: "T", text: "X", pictureFileId: foreign }),
        svc.updatePost(mine, { id: own.id, title: "T", text: "X", pictureFileId: foreign }),
      ].map(async (attempt) => {
        const error = await attempt.catch((e: unknown) => e);
        return (error as { code?: string }).code;
      }),
    );
    expect(codes).toEqual(["not_found", "not_found", "not_found"]);
    expect(await readHome(mine)).toBeNull();
    expect((await svc.listPosts(mine)).map((p) => p.id)).toEqual([own.id]);
    expect(await statusOf(foreign)).toBe("checked");
    expect(store.publicObjects.size).toBe(mark);
  });
});

describe("posts", () => {
  it("creates, lists newest first, updates and deletes, with its picture", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const pic = await uploadedPicture(scope);
    const first = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "One",
      text: "First",
      pictureFileId: pic,
    });
    expect(first.picturePublicKey).not.toBeNull();
    expect(store.publicObjects.has(first.picturePublicKey as string)).toBe(true);
    const second = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "Two",
      text: "Second",
      pictureFileId: null,
    });
    const list = await svc.listPosts(scope);
    expect(list.map((p) => p.title)).toEqual(["Two", "One"]);

    const edited = await svc.updatePost(scope, {
      id: second.id,
      title: "Two!",
      text: "Second!",
      pictureFileId: null,
    });
    expect(edited.title).toBe("Two!");
    const dropped = await svc.updatePost(scope, {
      id: first.id,
      title: "One",
      text: "First",
      pictureFileId: null,
    });
    expect(dropped.picturePublicKey).toBeNull();
    expect(store.publicObjects.has(first.picturePublicKey as string)).toBe(false);

    await svc.deletePost(scope, second.id);
    expect((await svc.listPosts(scope)).map((p) => p.id)).toEqual([first.id]);
    expect(await codeOf(svc.deletePost(scope, second.id))).toBe("not_found");
    expect(
      await codeOf(
        svc.updatePost(scope, { id: randomUUID(), title: "x", text: "y", pictureFileId: null }),
      ),
    ).toBe("not_found");
  });

  it("removes a deleted post's picture, and refuses invalid fields", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const pic = await uploadedPicture(scope);
    const post = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "T",
      text: "X",
      pictureFileId: pic,
    });
    await svc.deletePost(scope, post.id);
    expect(store.publicObjects.has(post.picturePublicKey as string)).toBe(false);
    expect(
      await codeOf(
        svc.createPost(scope, { actorUserId: ACTOR, title: "", text: "", pictureFileId: null }),
      ),
    ).toBe("invalid_fields");
  });

  it("keeps at most 200 posts, and only the newest 50 are public", async () => {
    const scope = await makeScope();
    const { svc } = service();
    await direct`
      insert into app.mobile_home_posts (org_id, community_id, id, title, text, created_at, updated_at, created_by_user_id)
      select ${scope.orgId}::uuid, ${scope.communityId}::uuid, gen_random_uuid(), 'Post ' || n, 'Body', ${STAMP}::timestamptz - (n || ' minutes')::interval,
             ${STAMP}::timestamptz, ${ACTOR}::uuid
      from generate_series(1, ${MAX_POSTS}) n`;
    expect(
      await codeOf(
        svc.createPost(scope, {
          actorUserId: ACTOR,
          title: "Over",
          text: "x",
          pictureFileId: null,
        }),
      ),
    ).toBe("too_many_posts");
    expect((await svc.listPosts(scope)).length).toBe(MAX_POSTS);
    const home = await svc.readPublicHome(scope, { publicBaseUrl: "https://files.example.test" });
    expect(home.posts.length).toBe(50);
    expect(home.posts[0]?.title).toBe("Post 1");
  });

  it("does not show one community's posts to another", async () => {
    const a = await makeScope();
    const b = await makeScope();
    const { svc } = service();
    const post = await svc.createPost(a, {
      actorUserId: ACTOR,
      title: "Mine",
      text: "x",
      pictureFileId: null,
    });
    expect(await svc.listPosts(b)).toEqual([]);
    expect(await codeOf(svc.deletePost(b, post.id))).toBe("not_found");
    expect(
      (await svc.readPublicHome(b, { publicBaseUrl: "https://files.example.test" })).posts,
    ).toEqual([]);
    expect((await svc.listPosts(a)).length).toBe(1);
  });
});

describe("a post update that crosses another update", () => {
  /** A service whose second transaction starts only after `between` has run: the unlocked read is stale by then. */
  function crossed(between: () => Promise<void>) {
    let begins = 0;
    const gated = new Proxy(appSql, {
      get(target, prop, receiver) {
        if (prop === "begin") {
          return async (...args: unknown[]) => {
            begins += 1;
            if (begins === 2) {
              await between();
            }
            return (target.begin as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const files = createFilesService({ sql: appSql, store, cdn, now: () => NOW });
    return createMobileHomeService({ sql: gated as AppSql, files, now: () => NOW });
  }

  async function statusOf(fileId: string): Promise<string | undefined> {
    const rows = await direct<
      { status: string }[]
    >`select status from app.files where id = ${fileId}::uuid`;
    return rows[0]?.status;
  }

  it("does not leave the post on a file the other update discarded", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f1 = await uploadedPicture(scope);
    const f3 = await uploadedPicture(scope);
    const post = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "T",
      text: "X",
      pictureFileId: f1,
    });
    // This update asks for f1, which it read as unchanged; before its lock another update moves the post to f3.
    const stale = crossed(async () => {
      await svc.updatePost(scope, { id: post.id, title: "T", text: "X", pictureFileId: f3 });
    });
    const code = await codeOf(
      stale.updatePost(scope, { id: post.id, title: "T2", text: "X", pictureFileId: f1 }),
    );
    expect(code).toBe("version_conflict");
    const kept = (await svc.listPosts(scope)).find((p) => p.id === post.id);
    expect(kept?.pictureFileId).toBe(f3);
    expect(kept?.title).toBe("T");
    expect(await statusOf(f3)).toBe("ready");
    expect(await statusOf(f1)).toBe("discarded");
  });

  it("removes the copy it made when the other update already set the same file", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const f1 = await uploadedPicture(scope);
    const f2 = await uploadedPicture(scope);
    const base = store.publicObjects.size;
    const post = await svc.createPost(scope, {
      actorUserId: ACTOR,
      title: "T",
      text: "X",
      pictureFileId: f1,
    });
    const stale = crossed(async () => {
      await svc.updatePost(scope, { id: post.id, title: "T", text: "X", pictureFileId: f2 });
    });
    const saved = await stale.updatePost(scope, {
      id: post.id,
      title: "T2",
      text: "X",
      pictureFileId: f2,
    });
    expect(saved.pictureFileId).toBe(f2);
    expect(saved.title).toBe("T2");
    expect(store.publicObjects.size).toBe(base + 1);
    expect(store.publicObjects.has(saved.picturePublicKey as string)).toBe(true);
  });
});

describe("the public reads", () => {
  it("sends the defaults for a community that never saved, with the Community Info logo", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const home = await svc.readPublicHome(scope, { publicBaseUrl: "https://files.example.test" });
    expect(home.tiles).toHaveLength(12);
    expect(home.welcome.title).toBe("Welcome Home");
    expect(home.logoUrl).toBeNull();
    const screen = await svc.readPublicScreen(scope, "contact_info");
    expect(screen?.kind).toBe("contact");
    expect(screen?.items).toEqual([]);
  });

  it("adds the Community Info rows and emergency phone to the contact screen", async () => {
    const scope = await makeScope();
    const { svc } = service();
    const logoFile = await uploadedPicture(scope);
    await direct`
      insert into app.community_profiles (org_id, community_id, site_title, physical_address, phone, emergency_phone, general_email,
        time_zone, version, updated_at, updated_by_user_id, logo_file_id, logo_public_key)
      values (${scope.orgId}, ${scope.communityId}, 'St Synthetic', '1 Example St', '02 9000 0000', '0400 000 000', 'office@example.org',
        'Australia/Sydney', 1, ${STAMP}::timestamptz, ${ACTOR}, ${logoFile}::uuid, 'public/logo.png')`;
    const screen = await svc.readPublicScreen(scope, "contact_info");
    expect(screen?.items.map((i) => i.id)).toEqual([
      "community_address",
      "community_phone",
      "community_email",
    ]);
    expect(screen?.emergencyPhone).toBe("0400 000 000");
    const home = await svc.readPublicHome(scope, { publicBaseUrl: "https://files.example.test/" });
    expect(home.logoUrl).toBe("https://files.example.test/public/logo.png");
  });
});

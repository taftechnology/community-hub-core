import { Button, Field, Input } from "@community-hub/ui";
import { useId, useState } from "react";

import type { EventDetail, EventPicture, EventPictureInput } from "./events-api";
import {
  ConfirmBox,
  FileChooser,
  LinkedPicture,
  moved,
  openChooser,
  type PrivateLinks,
  RetryButton,
  UploadCard,
  type UploadItem,
  UploadList,
  useFocusAfterRender,
  useUploads,
} from "./private-uploads";
import { isSupportSession } from "./support-session.js";

export { type PrivateLinks, usePrivateLinks } from "./private-uploads";

// The pictures of an event: the form's Media step and the "no children" box.

export const PICTURE_GALLERY_MAX = 12;
const ALT_MAX = 200;
const PURPOSE = "event_picture";

const TEXT = {
  bannerHint:
    "A wide picture works best. Without one, your website shows the event's title and date.",
  altHint: "Read aloud to people who can't see it. Do not name a child.",
  full: "You can add up to 12 pictures.",
  uploadFailed: "The picture could not be uploaded. Try again.",
  broken: "This picture can't be shown. Reload the page to see it again.",
  hidden: "Only the community can see this picture until it is confirmed.",
  community: "Someone at the community must confirm these pictures and publish the event.",
  box: "I confirm that no child can be seen in these pictures.",
  boxHint: "Pictures on your website can be seen by anyone.",
  boxError: "Confirm that no child can be seen in the pictures, or remove them.",
} as const;

interface Item extends UploadItem {
  readonly alt: string;
}

interface Held {
  readonly banner: Item | null;
  /** A banner on its way: the one there is stays until this one has arrived. */
  readonly next: Item | null;
  readonly gallery: readonly Item[];
}

const EMPTY: Held = { banner: null, next: null, gallery: [] };

const stored = (picture: EventPicture): Item => ({
  key: picture.fileId,
  fileId: picture.fileId,
  alt: picture.alt ?? "",
  url: picture.url,
  confirmed: picture.confirmed,
  upload: "done",
});

const itemsOf = (held: Held): Item[] =>
  [held.banner, held.next, ...held.gallery].filter((item): item is Item => item !== null);

const input = (item: { fileId: string; alt: string | null }): EventPictureInput => ({
  fileId: item.fileId,
  alt: item.alt === null || item.alt.trim() === "" ? null : item.alt.trim(),
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// A support session is given no link to a picture nobody at the community has confirmed.
const wordsFor = (confirmed: boolean) => ({
  broken: TEXT.broken,
  ...(!confirmed && isSupportSession() ? { hidden: TEXT.hidden } : {}),
});

export function PrivatePicture(props: {
  id: string;
  url: string | null;
  confirmed: boolean;
  alt: string;
  links: PrivateLinks;
  className: string;
}) {
  const { confirmed, ...rest } = props;
  return <LinkedPicture {...rest} words={wordsFor(confirmed)} />;
}

export function useEventPictures(communitySlug: string) {
  const [held, setHeld] = useState<Held>(EMPTY);
  const [ticked, setTicked] = useState(false);
  const [boxError, setBoxError] = useState(false);
  // The server asked for the box although the form thought every picture confirmed.
  const [asked, setAsked] = useState(false);
  const [status, setStatus] = useState("");

  function patch(key: string, change: Partial<Item>) {
    const one = (item: Item) => (item.key === key ? { ...item, ...change } : item);
    setHeld((current) => ({
      banner: current.banner === null ? null : one(current.banner),
      next: current.next === null ? null : one(current.next),
      gallery: current.gallery.map(one),
    }));
  }

  const uploads = useUploads({
    communitySlug,
    purpose: PURPOSE,
    failedMessage: TEXT.uploadFailed,
    setUpload: (key, upload) => {
      patch(key, { upload });
    },
    arrived: (key, fileId, url) => {
      setHeld((current) => {
        const arrived = (item: Item): Item => ({ ...item, fileId, url, upload: "done" });
        if (current.next?.key === key) {
          return { ...current, banner: arrived(current.next), next: null };
        }
        return {
          ...current,
          gallery: current.gallery.map((i) => (i.key === key ? arrived(i) : i)),
        };
      });
    },
  });

  function added(files: readonly File[], place: "banner" | "gallery") {
    const items = files.map((): Item => ({
      key: uploads.nextKey(),
      fileId: null,
      alt: "",
      url: null,
      confirmed: false,
      upload: "sending",
    }));
    // The banner on its way is replaced: it is not completed for nothing.
    if (place === "banner" && held.next !== null) {
      uploads.cancel(held.next.key);
    }
    // A new picture has not been looked at when the box was ticked.
    setTicked(false);
    setHeld((current) =>
      place === "banner"
        ? { ...current, next: items[0] ?? null }
        : { ...current, gallery: [...current.gallery, ...items] },
    );
    items.forEach((item, index) => {
      void uploads.send(item.key, files[index]!);
    });
  }

  function drop(key: string) {
    uploads.cancel(key);
    setStatus("Picture removed");
    setHeld((current) => ({
      banner: current.banner?.key === key ? null : current.banner,
      next: current.next?.key === key ? null : current.next,
      gallery: current.gallery.filter((item) => item.key !== key),
    }));
  }

  const all = itemsOf(held);
  return {
    held,
    status,
    uploading: all.some((item) => item.upload === "sending"),
    /** The first picture that did not upload, if any. */
    failed: all.find((item) => typeof item.upload !== "string")?.key ?? null,
    needsConfirm: all.length > 0 && (asked || all.some((item) => !item.confirmed)),
    ticked,
    boxError,
    load: (detail: EventDetail) => {
      setHeld({
        banner: detail.banner === null ? null : stored(detail.banner),
        next: null,
        gallery: detail.gallery.map(stored),
      });
    },
    /** New links for the pictures the event still has. Nothing else on the form changes. */
    relink: (detail: EventDetail) => {
      const urls = new Map(
        [...(detail.banner === null ? [] : [detail.banner]), ...detail.gallery].map((picture) => [
          picture.fileId,
          picture.url,
        ]),
      );
      const one = (item: Item) => ({ ...item, url: urls.get(item.fileId ?? "") ?? item.url });
      setHeld((current) => ({
        ...current,
        banner: current.banner === null ? null : one(current.banner),
        gallery: current.gallery.map(one),
      }));
    },
    add: added,
    retry: (key: string, source: File) => {
      void uploads.send(key, source);
    },
    drop,
    describe: (key: string, alt: string) => {
      patch(key, { alt });
    },
    move: (key: string, by: -1 | 1) => {
      const order = moved(held.gallery, key, by);
      if (order === null) {
        return;
      }
      setStatus(
        `Picture moved to position ${String(order.to + 1)} of ${String(order.list.length)}`,
      );
      setHeld((current) => ({ ...current, gallery: order.list }));
    },
    tick: (value: boolean) => {
      setTicked(value);
      setBoxError(false);
    },
    refuseBox: () => {
      setAsked(true);
      setBoxError(true);
    },
    /**
     * What a save sends about the pictures. A key is left out when nothing changed, and a
     * picture that did not arrive is never sent.
     */
    changes: (original: EventDetail | null) => {
      const banner = held.banner?.fileId
        ? input({ fileId: held.banner.fileId, alt: held.banner.alt })
        : null;
      const gallery = held.gallery.flatMap((item) =>
        item.fileId === null ? [] : [input({ fileId: item.fileId, alt: item.alt })],
      );
      const before = original?.banner ? input(original.banner) : null;
      const beforeGallery = (original?.gallery ?? []).map(input);
      return {
        ...(same(banner, before) ? {} : { banner }),
        ...(same(gallery, beforeGallery) ? {} : { gallery }),
      };
    },
  };
}

export type EventPictures = ReturnType<typeof useEventPictures>;

/**
 * The box, never ticked for the person. A support session can't give the confirmation, so it is
 * told who does.
 */
export function NoChildrenBox({ pictures, id }: { pictures: EventPictures; id: string }) {
  if (isSupportSession()) {
    return (
      <p
        id={id}
        tabIndex={-1}
        role={pictures.boxError ? "alert" : undefined}
        className={`m-0 text-sm leading-5 ${
          pictures.boxError ? "text-destructive-ink" : "text-muted-foreground"
        }`}
      >
        {TEXT.community}
      </p>
    );
  }
  return (
    <ConfirmBox
      id={id}
      label={TEXT.box}
      hint={TEXT.boxHint}
      errorText={TEXT.boxError}
      invalid={pictures.boxError}
      checked={pictures.ticked}
      onChange={pictures.tick}
    />
  );
}

export function PicturesStep(props: {
  pictures: EventPictures;
  links: PrivateLinks;
  /** Nothing can be changed now: the pictures and their words are shown, with no buttons. */
  locked: boolean;
}) {
  const { pictures, links, locked } = props;
  const { banner, next, gallery } = pictures.held;
  const prefix = useId();
  const { root, setFocus } = useFocusAfterRender();

  /** A picture, its description and the buttons `actions` adds. */
  function card(item: Item, name: string, actions: React.ReactNode) {
    return (
      <UploadCard
        item={item}
        name={name}
        alt={item.alt === "" ? name : item.alt}
        links={links}
        words={wordsFor(item.confirmed)}
        actions={actions}
      >
        <Field label="Describe this picture" help={TEXT.altHint}>
          <Input
            value={item.alt}
            maxLength={ALT_MAX}
            autoComplete="off"
            onChange={(event) => {
              pictures.describe(item.key, event.target.value);
            }}
          />
        </Field>
      </UploadCard>
    );
  }

  const bannerName = banner === null ? "Choose banner" : "Change";
  return (
    <div ref={root} className="grid gap-6">
      <p aria-live="polite" className="sr-only">
        {pictures.status}
      </p>
      <section className="grid gap-2" aria-labelledby={`${prefix}banner`}>
        <h3 id={`${prefix}banner`} className="m-0 text-[15px] font-semibold">
          Event banner
        </h3>
        <p className="m-0 text-[13px] text-muted-foreground">{TEXT.bannerHint}</p>
        {next !== null
          ? card(
              next,
              "New banner",
              locked ? null : (
                <>
                  <RetryButton
                    item={next}
                    label="Try again, new banner"
                    onRetry={(source) => {
                      setFocus(["banner"]);
                      pictures.retry(next.key, source);
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    data-focus={`${next.key}:remove`}
                    aria-label={next.upload === "sending" ? "Cancel new banner" : "Dismiss"}
                    onClick={() => {
                      setFocus(["banner"]);
                      pictures.drop(next.key);
                    }}
                  >
                    {next.upload === "sending" ? "Cancel" : "Dismiss"}
                  </Button>
                </>
              ),
            )
          : null}
        {banner !== null
          ? card(
              banner,
              "Banner",
              locked ? null : (
                <Button
                  type="button"
                  variant="outline"
                  aria-label="Remove banner"
                  onClick={() => {
                    setFocus(["banner"]);
                    pictures.drop(banner.key);
                  }}
                >
                  Remove
                </Button>
              ),
            )
          : null}
        {locked ? null : (
          <>
            <FileChooser
              label="Banner file"
              several={false}
              onFiles={(files) => {
                pictures.add(files.slice(0, 1), "banner");
              }}
            />
            <div>
              <Button
                type="button"
                variant="outline"
                data-focus="banner"
                {...(banner === null ? {} : { "aria-label": "Change banner" })}
                onClick={() => {
                  openChooser(root.current, "Banner file");
                }}
              >
                {bannerName}
              </Button>
            </div>
          </>
        )}
      </section>

      <section className="grid gap-2" aria-labelledby={`${prefix}gallery`}>
        <h3 id={`${prefix}gallery`} className="m-0 text-[15px] font-semibold">
          Gallery
        </h3>
        <UploadList
          items={gallery}
          noun="picture"
          max={PICTURE_GALLERY_MAX}
          fullText={TEXT.full}
          addLabel="Add pictures"
          chooserLabel="Gallery files"
          setFocus={setFocus}
          locked={locked}
          onFiles={(files) => {
            pictures.add(files, "gallery");
          }}
          onRetry={pictures.retry}
          onMove={pictures.move}
          onRemove={pictures.drop}
          card={card}
        />
      </section>
    </div>
  );
}

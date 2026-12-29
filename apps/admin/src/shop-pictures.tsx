import { Button, Field, Input } from "@community-hub/ui";
import { useId, useState } from "react";

import {
  ConfirmBox,
  FileChooser,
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
import type { PictureInput, ProductDetail, ProductPicture } from "./shop-api";

// The pictures of a product: the main one, up to 12 more, and the "no children" box.

export const GALLERY_MAX = 12;
const ALT_MAX = 200;
const PURPOSE = "product_picture";

const TEXT = {
  altHint: "Read aloud to people who can't see it. Do not name a child.",
  full: "You can add up to 12 more pictures.",
  uploadFailed: "The picture could not be uploaded. Try again.",
  broken: "This picture can't be shown. Reload the page to see it again.",
  box: "I confirm that no child can be seen in these pictures.",
  boxHint: "Pictures on your website can be seen by anyone.",
  boxError: "Confirm that no child can be seen in the pictures, or remove them.",
} as const;

const WORDS = { broken: TEXT.broken };

interface Item extends UploadItem {
  readonly alt: string;
}

interface Held {
  readonly main: Item | null;
  /** A main picture on its way: the one there is stays until this one has arrived. */
  readonly next: Item | null;
  readonly gallery: readonly Item[];
}

const EMPTY: Held = { main: null, next: null, gallery: [] };

const stored = (picture: ProductPicture): Item => ({
  key: picture.fileId,
  fileId: picture.fileId,
  alt: picture.alt ?? "",
  url: picture.url,
  confirmed: picture.confirmed,
  upload: "done",
});

const itemsOf = (held: Held): Item[] =>
  [held.main, held.next, ...held.gallery].filter((item): item is Item => item !== null);

const input = (item: { fileId: string; alt: string | null }): PictureInput => ({
  fileId: item.fileId,
  alt: item.alt === null || item.alt.trim() === "" ? null : item.alt.trim(),
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function useProductPictures(communitySlug: string) {
  const [held, setHeld] = useState<Held>(EMPTY);
  const [ticked, setTicked] = useState(false);
  const [boxError, setBoxError] = useState(false);
  // The service asked for the box although the form thought every picture confirmed.
  const [asked, setAsked] = useState(false);
  const [status, setStatus] = useState("");

  function patch(key: string, change: Partial<Item>) {
    const one = (item: Item) => (item.key === key ? { ...item, ...change } : item);
    setHeld((current) => ({
      main: current.main === null ? null : one(current.main),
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
          return { ...current, main: arrived(current.next), next: null };
        }
        return {
          ...current,
          gallery: current.gallery.map((i) => (i.key === key ? arrived(i) : i)),
        };
      });
    },
  });

  function add(files: readonly File[], place: "main" | "gallery") {
    const items = files.map((): Item => ({
      key: uploads.nextKey(),
      fileId: null,
      alt: "",
      url: null,
      confirmed: false,
      upload: "sending",
    }));
    if (place === "main" && held.next !== null) {
      uploads.cancel(held.next.key);
    }
    // A new picture has not been looked at when the box was ticked.
    setTicked(false);
    setHeld((current) =>
      place === "main"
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
      main: current.main?.key === key ? null : current.main,
      next: current.next?.key === key ? null : current.next,
      gallery: current.gallery.filter((item) => item.key !== key),
    }));
  }

  /** What a save sends about the pictures, against what was read. */
  function changes(original: ProductDetail | null) {
    const main = held.main?.fileId ? input({ fileId: held.main.fileId, alt: held.main.alt }) : null;
    const gallery = held.gallery.flatMap((item) =>
      item.fileId === null ? [] : [input({ fileId: item.fileId, alt: item.alt })],
    );
    const before = original?.main ? input(original.main) : null;
    const beforeGallery = (original?.gallery ?? []).map(input);
    return {
      ...(same(main, before) ? {} : { main }),
      ...(same(gallery, beforeGallery) ? {} : { gallery }),
    };
  }

  const all = itemsOf(held);
  return {
    held,
    status,
    uploading: all.some((item) => item.upload === "sending"),
    failed: all.some((item) => typeof item.upload !== "string"),
    /** A picture that nobody has confirmed, or the service asked. */
    unconfirmed: all.length > 0 && (asked || all.some((item) => !item.confirmed)),
    ticked,
    boxError,
    load: (detail: ProductDetail) => {
      setHeld({
        main: detail.main === null ? null : stored(detail.main),
        next: null,
        gallery: detail.gallery.map(stored),
      });
    },
    /** Takes a newer version's pictures, but keeps each part the person changed. */
    rebase: (old: ProductDetail, newer: ProductDetail) => {
      const changed = changes(old);
      setTicked(false);
      setHeld((current) => ({
        main: "main" in changed ? current.main : newer.main === null ? null : stored(newer.main),
        next: current.next,
        gallery: "gallery" in changed ? current.gallery : newer.gallery.map(stored),
      }));
    },
    /** New links for the pictures the product still has. Nothing else on the form changes. */
    relink: (detail: ProductDetail) => {
      const urls = new Map(
        [...(detail.main === null ? [] : [detail.main]), ...detail.gallery].map((picture) => [
          picture.fileId,
          picture.url,
        ]),
      );
      const one = (item: Item) => ({ ...item, url: urls.get(item.fileId ?? "") ?? item.url });
      setHeld((current) => ({
        ...current,
        main: current.main === null ? null : one(current.main),
        gallery: current.gallery.map(one),
      }));
    },
    add,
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
    changes,
  };
}

export type ProductPictures = ReturnType<typeof useProductPictures>;

/** The box, never ticked for the person. */
export function NoChildrenBox({ pictures, id }: { pictures: ProductPictures; id: string }) {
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

export function ProductPictureFields(props: { pictures: ProductPictures; links: PrivateLinks }) {
  const { pictures, links } = props;
  const { main, next, gallery } = pictures.held;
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
        words={WORDS}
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

  return (
    <div ref={root} className="grid gap-4">
      <p aria-live="polite" className="sr-only">
        {pictures.status}
      </p>
      <section className="grid gap-2" aria-labelledby={`${prefix}main`}>
        <h3 id={`${prefix}main`} className="m-0 text-[15px] font-semibold">
          Main picture (optional)
        </h3>
        {next !== null
          ? card(
              next,
              "New main picture",
              <>
                <RetryButton
                  item={next}
                  label="Try again, new main picture"
                  onRetry={(source) => {
                    setFocus(["main"]);
                    pictures.retry(next.key, source);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  aria-label={next.upload === "sending" ? "Cancel new main picture" : "Dismiss"}
                  onClick={() => {
                    setFocus(["main"]);
                    pictures.drop(next.key);
                  }}
                >
                  {next.upload === "sending" ? "Cancel" : "Dismiss"}
                </Button>
              </>,
            )
          : null}
        {main !== null
          ? card(
              main,
              "Main picture",
              <Button
                type="button"
                variant="outline"
                aria-label="Remove main picture"
                onClick={() => {
                  setFocus(["main"]);
                  pictures.drop(main.key);
                }}
              >
                Remove
              </Button>,
            )
          : null}
        <FileChooser
          label="Main picture file"
          several={false}
          onFiles={(files) => {
            pictures.add(files.slice(0, 1), "main");
          }}
        />
        <div>
          <Button
            type="button"
            variant="outline"
            data-focus="main"
            {...(main === null ? {} : { "aria-label": "Change main picture" })}
            onClick={() => {
              openChooser(root.current, "Main picture file");
            }}
          >
            {main === null ? "Choose main picture" : "Change"}
          </Button>
        </div>
      </section>

      <section className="grid gap-2" aria-labelledby={`${prefix}more`}>
        <h3 id={`${prefix}more`} className="m-0 text-[15px] font-semibold">
          More pictures (optional)
        </h3>
        <UploadList
          items={gallery}
          noun="picture"
          max={GALLERY_MAX}
          fullText={TEXT.full}
          addLabel="Add pictures"
          chooserLabel="Gallery files"
          setFocus={setFocus}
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

import { Button, Checkbox, Field, Input } from "@community-hub/ui";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import type { EventDetail, EventPicture, EventPictureInput } from "./events-api";
import { completeUpload, requestUpload, type Sending, sendToStore } from "./file-upload";
import { PICTURE_SOURCE_TYPES, shrinkPicture } from "./picture-shrink";
import { isSupportSession } from "./support-session.js";

// The pictures of an event: the form's Media step, the "no children" box and the private links.
// A picture is redrawn and uploaded when it is chosen and attached when the form is saved.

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

interface Item {
  readonly key: string;
  readonly fileId: string | null;
  readonly alt: string;
  readonly url: string | null;
  readonly confirmed: boolean;
  readonly upload: "done" | "sending" | { readonly message: string; readonly again: File | null };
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

/** A link to a private picture works for five minutes: the first failure reads them again, once. */
export function usePrivateLinks(reload: () => Promise<void>) {
  const [state, setState] = useState({ turn: 0, broken: new Set<string>() });
  const phase = useRef<"fresh" | "reading" | "read">("fresh");
  return {
    turn: state.turn,
    broken: (id: string) => state.broken.has(id),
    failed: (id: string) => {
      if (phase.current === "fresh") {
        phase.current = "reading";
        void reload().finally(() => {
          phase.current = "read";
          setState((current) => ({ ...current, turn: current.turn + 1 }));
        });
      } else if (phase.current === "read") {
        setState((current) => ({ ...current, broken: new Set(current.broken).add(id) }));
      }
    },
  };
}

export type PrivateLinks = ReturnType<typeof usePrivateLinks>;

export function PrivatePicture(props: {
  id: string;
  url: string | null;
  confirmed: boolean;
  alt: string;
  links: PrivateLinks;
  className: string;
}) {
  const { id, url, confirmed, alt, links, className } = props;
  if (url === null || links.broken(id)) {
    // A support session is given no link to a picture nobody at the community has confirmed.
    const hidden = url === null && !confirmed && isSupportSession();
    return (
      <p className="m-0 text-[13px] text-muted-foreground">{hidden ? TEXT.hidden : TEXT.broken}</p>
    );
  }
  return (
    <img
      key={links.turn}
      src={url}
      alt={alt}
      className={className}
      onError={() => {
        links.failed(id);
      }}
    />
  );
}

export function useEventPictures(communitySlug: string) {
  const [held, setHeld] = useState<Held>(EMPTY);
  const [ticked, setTicked] = useState(false);
  const [boxError, setBoxError] = useState(false);
  // The server asked for the box although the form thought every picture confirmed.
  const [asked, setAsked] = useState(false);
  const [status, setStatus] = useState("");
  const sends = useRef(new Map<string, Sending>());
  const gone = useRef(new Set<string>());
  const previews = useRef<string[]>([]);
  const mounted = useRef(false);
  const count = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const sending of sends.current.values()) {
        sending.cancel();
      }
    };
  }, []);

  useEffect(
    () => () => {
      for (const url of previews.current) {
        URL.revokeObjectURL(url);
      }
      previews.current = [];
    },
    [],
  );

  function patch(key: string, change: Partial<Item>) {
    const one = (item: Item) => (item.key === key ? { ...item, ...change } : item);
    setHeld((current) => ({
      banner: current.banner === null ? null : one(current.banner),
      next: current.next === null ? null : one(current.next),
      gallery: current.gallery.map(one),
    }));
  }

  async function send(key: string, source: File) {
    const wanted = () => mounted.current && !gone.current.has(key);
    const failed = (message: string, again: File | null) => {
      if (wanted()) {
        patch(key, { upload: { message, again } });
      }
    };
    patch(key, { upload: "sending" });
    const shrunk = await shrinkPicture(source);
    if (shrunk.kind !== "ok") {
      failed(shrunk.message, null);
      return;
    }
    if (!wanted()) {
      return;
    }
    const presigned = await requestUpload(communitySlug, shrunk.file, PURPOSE);
    if (presigned.kind !== "ok" || !wanted()) {
      failed(TEXT.uploadFailed, source);
      return;
    }
    const sending = sendToStore(presigned.data, shrunk.file, () => undefined);
    sends.current.set(key, sending);
    const sent = await sending.result;
    sends.current.delete(key);
    if (sent !== "sent" || !wanted()) {
      failed(TEXT.uploadFailed, source);
      return;
    }
    const done = await completeUpload(communitySlug, presigned.data.uploadId);
    if (done.kind !== "ok" || !wanted()) {
      failed(TEXT.uploadFailed, source);
      return;
    }
    let url: string | null = null;
    if (typeof URL.createObjectURL === "function") {
      url = URL.createObjectURL(shrunk.file);
      previews.current.push(url);
    }
    setHeld((current) => {
      const arrived = (item: Item): Item => ({
        ...item,
        fileId: done.data.fileId,
        url,
        upload: "done",
      });
      if (current.next?.key === key) {
        return { ...current, banner: arrived(current.next), next: null };
      }
      return { ...current, gallery: current.gallery.map((i) => (i.key === key ? arrived(i) : i)) };
    });
  }

  function added(files: readonly File[], place: "banner" | "gallery") {
    const items = files.map((): Item => ({
      key: `new-${String(++count.current)}`,
      fileId: null,
      alt: "",
      url: null,
      confirmed: false,
      upload: "sending",
    }));
    // The banner on its way is replaced: it is not completed for nothing.
    if (place === "banner" && held.next !== null) {
      cancel(held.next.key);
    }
    // A new picture has not been looked at when the box was ticked.
    setTicked(false);
    setHeld((current) =>
      place === "banner"
        ? { ...current, next: items[0] ?? null }
        : { ...current, gallery: [...current.gallery, ...items] },
    );
    items.forEach((item, index) => {
      void send(item.key, files[index]!);
    });
  }

  function cancel(key: string) {
    gone.current.add(key);
    sends.current.get(key)?.cancel();
  }

  function drop(key: string) {
    cancel(key);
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
      void send(key, source);
    },
    drop,
    describe: (key: string, alt: string) => {
      patch(key, { alt });
    },
    move: (key: string, by: -1 | 1) => {
      const from = held.gallery.findIndex((item) => item.key === key);
      const to = from + by;
      if (from < 0 || to < 0 || to >= held.gallery.length) {
        return;
      }
      const gallery = [...held.gallery];
      const [moved] = gallery.splice(from, 1);
      gallery.splice(to, 0, moved!);
      setStatus(`Picture moved to position ${String(to + 1)} of ${String(gallery.length)}`);
      setHeld((current) => ({ ...current, gallery }));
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
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  return (
    <div className="grid justify-items-start gap-1">
      <Checkbox
        id={id}
        label={TEXT.box}
        checked={pictures.ticked}
        aria-describedby={pictures.boxError ? `${hintId} ${errorId}` : hintId}
        aria-invalid={pictures.boxError}
        onChange={(event) => {
          pictures.tick(event.target.checked);
        }}
      />
      <p id={hintId} className="m-0 text-[13px] text-muted-foreground">
        {TEXT.boxHint}
      </p>
      {pictures.boxError ? (
        <p id={errorId} role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
          {TEXT.boxError}
        </p>
      ) : null}
    </div>
  );
}

function Chooser(props: { label: string; several: boolean; onFiles: (files: File[]) => void }) {
  return (
    <input
      type="file"
      accept={PICTURE_SOURCE_TYPES.join(",")}
      multiple={props.several}
      className="sr-only"
      aria-label={props.label}
      tabIndex={-1}
      onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length > 0) {
          props.onFiles(files);
        }
      }}
    />
  );
}

export function PicturesStep(props: { pictures: EventPictures; links: PrivateLinks }) {
  const { pictures, links } = props;
  const { banner, next, gallery } = pictures.held;
  const prefix = useId();
  const root = useRef<HTMLDivElement>(null);
  // Where focus goes after the next render, first choice first.
  const [focus, setFocus] = useState<readonly string[] | null>(null);
  useLayoutEffect(() => {
    if (focus === null) {
      return;
    }
    for (const name of focus) {
      const found = root.current?.querySelector<HTMLButtonElement>(`[data-focus="${name}"]`);
      if (found && !found.disabled) {
        found.focus();
        return;
      }
    }
  }, [focus]);

  const full = gallery.length >= PICTURE_GALLERY_MAX;
  const pick = (name: string) => {
    root.current?.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)?.click();
  };

  /** A picture: what failed, the preview, its description and the buttons `actions` adds. */
  function card(item: Item, name: string, actions: React.ReactNode) {
    const errorId = `${prefix}${item.key}-error`;
    const problem = typeof item.upload === "string" ? null : item.upload;
    return (
      <div
        role="group"
        aria-label={name}
        {...(problem ? { "aria-describedby": errorId } : {})}
        className="grid gap-2 rounded-lg border border-border bg-card p-3"
      >
        {problem ? (
          <p id={errorId} role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
            {problem.message}
          </p>
        ) : null}
        {item.upload === "sending" ? (
          <p className="m-0 text-[13px] text-muted-foreground">Uploading</p>
        ) : null}
        {item.upload === "done" ? (
          <PrivatePicture
            id={item.fileId ?? item.key}
            url={item.url}
            confirmed={item.confirmed}
            alt={item.alt === "" ? name : item.alt}
            links={links}
            className="h-32 w-auto max-w-full justify-self-start rounded-md object-contain"
          />
        ) : null}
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
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    );
  }

  /** `then` is a button that is still there when the picture has arrived. */
  function again(item: Item, label: string, then: string) {
    const source = typeof item.upload === "string" ? null : item.upload.again;
    return source === null ? null : (
      <Button
        type="button"
        variant="outline"
        data-focus={`${item.key}:again`}
        aria-label={label}
        onClick={() => {
          setFocus([then]);
          pictures.retry(item.key, source);
        }}
      >
        Try again
      </Button>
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
              <>
                {again(next, "Try again, new banner", "banner")}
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
              </>,
            )
          : null}
        {banner !== null
          ? card(
              banner,
              "Banner",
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
              </Button>,
            )
          : null}
        <Chooser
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
              pick("Banner file");
            }}
          >
            {bannerName}
          </Button>
        </div>
      </section>

      <section className="grid gap-2" aria-labelledby={`${prefix}gallery`}>
        <h3 id={`${prefix}gallery`} className="m-0 text-[15px] font-semibold">
          Gallery
        </h3>
        {gallery.length > 0 ? (
          <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
            {gallery.map((item, index) => {
              const n = String(index + 1);
              const moveButton = (by: -1 | 1) => {
                const way = by === -1 ? "earlier" : "later";
                const other = by === -1 ? "later" : "earlier";
                return (
                  <Button
                    type="button"
                    variant="outline"
                    data-focus={`${item.key}:${way}`}
                    aria-label={`Move ${way}, picture ${n}`}
                    disabled={by === -1 ? index === 0 : index === gallery.length - 1}
                    onClick={() => {
                      setFocus([`${item.key}:${way}`, `${item.key}:${other}`]);
                      pictures.move(item.key, by);
                    }}
                  >
                    {`Move ${way}`}
                  </Button>
                );
              };
              return (
                <li key={item.key}>
                  {card(
                    item,
                    `Picture ${n}`,
                    <>
                      {again(item, `Try again, picture ${n}`, `${item.key}:remove`)}
                      {moveButton(-1)}
                      {moveButton(1)}
                      <Button
                        type="button"
                        variant="outline"
                        data-focus={`${item.key}:remove`}
                        aria-label={`Remove picture ${n}`}
                        onClick={() => {
                          const neighbour = gallery[index + 1] ?? gallery[index - 1];
                          setFocus([neighbour ? `${neighbour.key}:remove` : "add"]);
                          pictures.drop(item.key);
                        }}
                      >
                        Remove
                      </Button>
                    </>,
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
        <Chooser
          label="Gallery files"
          several
          onFiles={(files) => {
            pictures.add(files.slice(0, PICTURE_GALLERY_MAX - gallery.length), "gallery");
          }}
        />
        <div>
          <Button
            type="button"
            variant="outline"
            data-focus="add"
            disabled={full}
            onClick={() => {
              pick("Gallery files");
            }}
          >
            Add pictures
          </Button>
        </div>
        {full ? <p className="m-0 text-[13px] text-muted-foreground">{TEXT.full}</p> : null}
      </section>
    </div>
  );
}

import { Alert, Button, Dialog } from "@community-hub/ui";
import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";

import { type LifeEventPhoto, type LifeEventPhotoChanges, listLifeEventPhotos } from "./api";
import {
  ConfirmBox,
  LinkedPicture,
  moved,
  type PrivateLinks,
  UploadCard,
  type UploadItem,
  UploadList,
  useFocusAfterRender,
  usePrivateLinks,
  useUploads,
} from "./private-uploads";

// The photos of an adult's or a family's life event: in the Add and Edit forms, on the event in the
// list and in the dialog that shows them all. A child's event has none. A photo is redrawn and
// uploaded when it is chosen and attached when the form is saved.

const PHOTO_MAX = 12;
const PURPOSE = "life_event_photo";
// The box is never ticked for the person: not when the form opens, nor after a new photo.
const UNTICKED = false;

const TEXT = {
  heading: "Photos (optional)",
  hint: "The first photo is the one on the card.",
  full: "You can add up to 12 photos.",
  uploadFailed: "The photo could not be uploaded. Try again.",
  notLoaded: "The photos could not be loaded. Try again.",
  loading: "Loading photos",
  none: "There are no photos to show.",
  broken: "This photo can't be shown.",
  box: "I confirm that no child can be seen in these photos.",
  boxHint: "Children's photos can't be kept on life events.",
  boxError: "Confirm that no child can be seen in the photos, or remove them.",
} as const;

/** The saved photos of the event being edited: there at once when it has none. */
type Phase = "ready" | "loading" | "failed";

const stored = (photo: LifeEventPhoto): UploadItem => ({
  key: photo.fileId,
  fileId: photo.fileId,
  url: photo.url,
  confirmed: true,
  upload: "done",
});

async function readPhotos(slug: string, eventId: string): Promise<LifeEventPhoto[] | null> {
  const response = await listLifeEventPhotos(slug, eventId);
  if (response === "unavailable" || !response.ok) {
    return null;
  }
  try {
    const { photos } = (await response.json()) as { photos?: unknown };
    return Array.isArray(photos) ? (photos as LifeEventPhoto[]) : null;
  } catch {
    return null;
  }
}

export function useLifeEventPhotos(communitySlug: string) {
  const [items, setItems] = useState<readonly UploadItem[]>([]);
  const [saved, setSaved] = useState<readonly string[]>([]);
  const [phase, setPhase] = useState<Phase>("ready");
  const [ticked, setTicked] = useState(UNTICKED);
  const [boxError, setBoxError] = useState(false);
  // The server asked for the box although the form thought every photo confirmed.
  const [asked, setAsked] = useState(false);
  const [status, setStatus] = useState("");
  // The event whose saved photos the form holds, and the turn its answer has to belong to.
  const eventId = useRef<string | null>(null);
  const turn = useRef(0);
  const [form, setForm] = useState(0);

  function patch(key: string, change: Partial<UploadItem>) {
    setItems((current) =>
      current.map((item) => (item.key === key ? { ...item, ...change } : item)),
    );
  }

  const uploads = useUploads({
    communitySlug,
    purpose: PURPOSE,
    failedMessage: TEXT.uploadFailed,
    setUpload: (key, upload) => {
      patch(key, { upload });
    },
    arrived: (key, fileId, url) => {
      patch(key, { fileId, url, upload: "done" });
    },
  });

  async function load() {
    const event = eventId.current;
    if (event === null) {
      return;
    }
    const mine = ++turn.current;
    setPhase("loading");
    const photos = await readPhotos(communitySlug, event);
    if (turn.current !== mine) {
      return;
    }
    if (photos === null) {
      setPhase("failed");
      return;
    }
    setSaved(photos.map((photo) => photo.fileId));
    setItems(photos.map(stored));
    setPhase("ready");
  }

  const needsConfirm = items.length > 0 && (asked || items.some((item) => !item.confirmed));

  return {
    items,
    phase,
    status,
    /** Changes each time a form opens or closes. */
    form,
    uploading: items.some((item) => item.upload === "sending"),
    /** The first photo that did not upload, if any. */
    failed: items.find((item) => typeof item.upload !== "string")?.key ?? null,
    needsConfirm,
    ticked,
    boxError,
    /** Drops the last form's photos, uploads and previews. */
    reset: () => {
      uploads.reset();
      turn.current += 1;
      eventId.current = null;
      setForm((current) => current + 1);
      setItems([]);
      setSaved([]);
      setPhase("ready");
      setTicked(UNTICKED);
      setBoxError(false);
      setAsked(false);
      setStatus("");
    },
    /** After `reset`, for an event that has photos saved on it. */
    open: (event: string) => {
      eventId.current = event;
      void load();
    },
    reload: () => {
      void load();
    },
    /** New links for the photos the event still has. Nothing else on the form changes. */
    relink: async () => {
      const event = eventId.current;
      const mine = turn.current;
      const photos = event === null ? null : await readPhotos(communitySlug, event);
      if (photos === null || turn.current !== mine) {
        return;
      }
      const urls = new Map(photos.map((photo) => [photo.fileId, photo.url]));
      setItems((current) =>
        current.map((item) => ({ ...item, url: urls.get(item.fileId ?? "") ?? item.url })),
      );
    },
    add: (files: readonly File[]) => {
      const added = files.map((): UploadItem => ({
        key: uploads.nextKey(),
        fileId: null,
        url: null,
        confirmed: false,
        upload: "sending",
      }));
      // A new photo has not been looked at when the box was ticked.
      setTicked(UNTICKED);
      setItems((current) => [...current, ...added]);
      added.forEach((item, index) => {
        void uploads.send(item.key, files[index]!);
      });
    },
    retry: (key: string, source: File) => {
      void uploads.send(key, source);
    },
    remove: (key: string) => {
      uploads.cancel(key);
      setStatus("Photo removed");
      setItems((current) => current.filter((item) => item.key !== key));
    },
    move: (key: string, by: -1 | 1) => {
      const order = moved(items, key, by);
      if (order === null) {
        return;
      }
      setStatus(`Photo moved to position ${String(order.to + 1)} of ${String(order.list.length)}`);
      setItems(order.list);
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
     * What a save sends. `photos` is left out when the list is as saved. While the saved photos
     * are not here nothing can be added, so the list is empty as `saved` is, and a save can't take
     * any off by accident.
     */
    changes: (): LifeEventPhotoChanges => {
      const list = items.flatMap((item) => (item.fileId === null ? [] : [item.fileId]));
      return {
        ...(JSON.stringify(list) === JSON.stringify(saved) ? {} : { photos: list }),
        ...(needsConfirm && ticked ? { noChildrenConfirmed: true as const } : {}),
      };
    },
  };
}

export type LifeEventPhotos = ReturnType<typeof useLifeEventPhotos>;

/** The Photos part of the form. `boxId` is where a refused save puts focus. */
export function LifeEventPhotosField({
  photos,
  boxId,
}: {
  photos: LifeEventPhotos;
  boxId: string;
}) {
  const prefix = useId();
  const links = usePrivateLinks(photos.relink);
  const { root, setFocus } = useFocusAfterRender();
  const heading = useRef<HTMLSpanElement>(null);

  return (
    <div ref={root} role="group" aria-labelledby={`${prefix}heading`} className="grid gap-2">
      <span
        ref={heading}
        id={`${prefix}heading`}
        tabIndex={-1}
        className="text-[15px] leading-[22px] font-semibold text-foreground"
      >
        {TEXT.heading}
      </span>
      <p className="m-0 text-[13px] text-muted-foreground">{TEXT.hint}</p>
      <p aria-live="polite" className="sr-only">
        {photos.status}
      </p>
      {photos.phase === "loading" ? (
        <p className="m-0 text-[13px] text-muted-foreground">{TEXT.loading}</p>
      ) : null}
      {photos.phase === "failed" ? (
        <Alert variant="destructive" role="alert">
          <div className="flex flex-wrap items-center gap-2">
            <span>{TEXT.notLoaded}</span>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                // This button leaves the page while the photos are read.
                heading.current?.focus();
                photos.reload();
              }}
            >
              Try again
            </Button>
          </div>
        </Alert>
      ) : null}
      <UploadList
        items={photos.items}
        noun="photo"
        max={PHOTO_MAX}
        fullText={TEXT.full}
        addLabel="Add photos"
        chooserLabel="Photo files"
        addDisabled={photos.phase !== "ready"}
        setFocus={setFocus}
        onFiles={photos.add}
        onRetry={photos.retry}
        onMove={photos.move}
        onRemove={photos.remove}
        card={(item, name, actions) => (
          <UploadCard
            item={item}
            name={name}
            alt={name}
            links={links}
            words={{ broken: TEXT.broken }}
            actions={actions}
          />
        )}
      />
      {photos.needsConfirm ? (
        <ConfirmBox
          id={boxId}
          label={TEXT.box}
          hint={TEXT.boxHint}
          errorText={TEXT.boxError}
          invalid={photos.boxError}
          checked={photos.ticked}
          onChange={photos.tick}
        />
      ) : null}
    </div>
  );
}

// The file store is down: the route still answers, with no link for any photo.
const noLinks = (photos: readonly LifeEventPhoto[]) =>
  photos.length > 0 && photos.every((photo) => photo.url === null);

export function photoCountText(count: number): string {
  return count === 1 ? "1 photo" : `${String(count)} photos`;
}

/** One set of private links for everything inside: the first that fails renews them all, once. */
export function PrivateLinksScope(props: {
  reload: () => Promise<void>;
  children: (links: PrivateLinks) => ReactNode;
}) {
  return <>{props.children(usePrivateLinks(props.reload))}</>;
}

/**
 * The first photo of an event in the list. With one photo it is the button that opens the dialog;
 * with more, a button under it does.
 */
export function LifeEventCardPhoto(props: {
  eventId: string;
  count: number;
  url: string | null;
  /** The event's title, or its type. */
  name: string;
  /** Who it is about, to tell one event's "3 photos" from another's. */
  who: string;
  links: PrivateLinks;
  onOpen: (opener: HTMLElement) => void;
}) {
  const { eventId, count, url, name, who, links, onOpen } = props;
  const alt = `Photo 1 of ${String(count)}, ${name}`;
  const picture = (
    <span className="flex h-24 w-32 items-center justify-center text-center">
      <LinkedPicture
        id={eventId}
        url={url}
        alt={alt}
        links={links}
        words={{ broken: TEXT.broken }}
        loading="lazy"
        inline
        className="h-24 w-32 rounded-md object-cover"
      />
    </span>
  );
  if (count === 1) {
    return (
      <Button
        type="button"
        variant="ghost"
        className="h-auto touch:h-auto whitespace-normal p-0"
        onClick={(click) => {
          onOpen(click.currentTarget);
        }}
      >
        {picture}
        {url === null || links.broken(eventId) ? (
          <>
            {" "}
            <span className="sr-only">{alt}</span>
          </>
        ) : null}
      </Button>
    );
  }
  return (
    <div className="grid justify-items-start gap-1">
      {picture}
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`${photoCountText(count)} of ${name} for ${who}`}
        onClick={(click) => {
          onOpen(click.currentTarget);
        }}
      >
        {photoCountText(count)}
      </Button>
    </div>
  );
}

interface Viewed {
  readonly eventId: string;
  readonly name: string;
  readonly phase: Phase;
  readonly photos: readonly LifeEventPhoto[];
  readonly index: number;
}

/** The dialog's state. The photos route is asked when it opens, never before: each call is audited. */
export function useLifeEventViewer(communitySlug: string) {
  const [viewed, setViewed] = useState<Viewed | null>(null);
  // An answer belongs to the opening that asked: opening another event or closing moves it on.
  const turn = useRef(0);
  const opener = useRef<HTMLElement | null>(null);

  async function read(eventId: string) {
    const mine = ++turn.current;
    const photos = await readPhotos(communitySlug, eventId);
    if (turn.current !== mine) {
      return;
    }
    setViewed((current) =>
      current === null
        ? null
        : photos === null || noLinks(photos)
          ? { ...current, phase: "failed" }
          : { ...current, phase: "ready", photos, index: 0 },
    );
  }

  return {
    viewed,
    opener,
    open: (eventId: string, name: string, from: HTMLElement) => {
      opener.current = from;
      setViewed({ eventId, name, phase: "loading", photos: [], index: 0 });
      void read(eventId);
    },
    close: () => {
      turn.current += 1;
      setViewed(null);
    },
    retry: () => {
      if (viewed !== null) {
        setViewed({ ...viewed, phase: "loading" });
        void read(viewed.eventId);
      }
    },
    relink: async () => {
      const mine = turn.current;
      const photos = viewed === null ? null : await readPhotos(communitySlug, viewed.eventId);
      // A renewal that brings no links leaves what is on screen.
      if (photos === null || noLinks(photos) || turn.current !== mine) {
        return;
      }
      setViewed((current) =>
        current === null
          ? null
          : { ...current, photos, index: Math.max(0, Math.min(current.index, photos.length - 1)) },
      );
    },
    step: (by: -1 | 1) => {
      setViewed((current) => {
        const index = (current?.index ?? 0) + by;
        return current === null || index < 0 || index >= current.photos.length
          ? current
          : { ...current, index };
      });
    },
  };
}

export type LifeEventViewer = ReturnType<typeof useLifeEventViewer>;

// `focusableWhenDisabled` marks a button `aria-disabled`, which the Button does not style.
const OFF =
  "aria-disabled:cursor-not-allowed aria-disabled:bg-muted aria-disabled:text-muted-foreground aria-disabled:border-border aria-disabled:hover:text-muted-foreground aria-disabled:hover:border-border";

/** Previous and Next. A renewal can take them away: focus on one of them then goes to `fallback`. */
function Steps(props: { fallback: RefObject<HTMLElement | null>; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const { fallback } = props;
  useLayoutEffect(() => {
    const node = row.current;
    // Runs before the row leaves the page, while the focused button is still in it.
    return () => {
      if (node?.contains(document.activeElement)) {
        fallback.current?.focus();
      }
    };
  }, [fallback]);
  return (
    <div ref={row} className="flex flex-wrap justify-center gap-2">
      {props.children}
    </div>
  );
}

function ViewerBody({ viewer, viewed }: { viewer: LifeEventViewer; viewed: Viewed }) {
  const links = usePrivateLinks(viewer.relink);
  const status = useRef<HTMLParagraphElement>(null);
  const { phase, photos, index, name } = viewed;
  const photo = phase === "ready" ? photos[index] : undefined;
  const position = `${String(index + 1)} of ${String(photos.length)}`;

  return (
    <>
      {phase === "loading" ? <p className="m-0 text-sm">{TEXT.loading}</p> : null}
      {phase === "failed" ? (
        <Alert variant="destructive" role="alert">
          <div className="flex flex-wrap items-center gap-2">
            <span>{TEXT.notLoaded}</span>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                // This button leaves the dialog while the photos are read.
                status.current?.focus();
                viewer.retry();
              }}
            >
              Try again
            </Button>
          </div>
        </Alert>
      ) : null}
      {phase === "ready" && photos.length === 0 ? <p className="m-0 text-sm">{TEXT.none}</p> : null}
      {photo ? (
        <div className="flex h-[50vh] min-h-0 items-center justify-center">
          <LinkedPicture
            key={photo.fileId}
            id={photo.fileId}
            url={photo.url}
            alt={`Photo ${position}, ${name}`}
            links={links}
            words={{ broken: TEXT.broken }}
            className="max-h-full max-w-full rounded-md object-contain"
          />
        </div>
      ) : null}
      <p
        ref={status}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        className="m-0 text-center text-sm text-muted-foreground"
      >
        {photo ? `Photo ${position}` : ""}
      </p>
      {photo && photos.length > 1 ? (
        <Steps fallback={status}>
          <Button
            type="button"
            variant="outline"
            disabled={index === 0}
            focusableWhenDisabled
            className={OFF}
            onClick={() => {
              viewer.step(-1);
            }}
          >
            Previous
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={index === photos.length - 1}
            focusableWhenDisabled
            className={OFF}
            onClick={() => {
              viewer.step(1);
            }}
          >
            Next
          </Button>
        </Steps>
      ) : null}
    </>
  );
}

/** Closing returns focus to what opened the dialog, or to `fallback` when that has gone. */
export function LifeEventPhotoDialog({
  viewer,
  fallback,
}: {
  viewer: LifeEventViewer;
  fallback: RefObject<HTMLElement | null>;
}) {
  const { viewed, opener } = viewer;
  return (
    <Dialog
      open={viewed !== null}
      onOpenChange={(next) => {
        if (!next) {
          viewer.close();
        }
      }}
      title={viewed === null ? "" : `Photos of ${viewed.name}`}
      finalFocus={() => (opener.current?.isConnected ? opener.current : fallback.current)}
      footer={
        <Button type="button" variant="outline" onClick={viewer.close}>
          Close
        </Button>
      }
    >
      {viewed === null ? null : <ViewerBody viewer={viewer} viewed={viewed} />}
    </Dialog>
  );
}

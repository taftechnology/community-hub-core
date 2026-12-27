import { Alert, Button } from "@community-hub/ui";
import { useId, useRef, useState } from "react";

import { type LifeEventPhoto, type LifeEventPhotoChanges, listLifeEventPhotos } from "./api";
import {
  ConfirmBox,
  moved,
  UploadCard,
  type UploadItem,
  UploadList,
  useFocusAfterRender,
  usePrivateLinks,
  useUploads,
} from "./private-uploads";

// The photos of an adult's or a family's life event, in the Add and Edit forms. A child's event has
// none. A photo is redrawn and uploaded when it is chosen and attached when the form is saved.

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
      <span ref={heading} id={`${prefix}heading`} tabIndex={-1} className="font-medium text-sm">
        {TEXT.heading}
      </span>
      <p className="m-0 text-[13px] text-muted-foreground">{TEXT.hint}</p>
      <p aria-live="polite" className="sr-only">
        {photos.status}
      </p>
      {photos.phase === "loading" ? (
        <p className="m-0 text-[13px] text-muted-foreground">Loading photos</p>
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

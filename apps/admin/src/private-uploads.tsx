import { Button, Checkbox } from "@community-hub/ui";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { useBillingStatus } from "./billing-status";
import {
  completeUpload,
  requestUpload,
  type Sending,
  sendToStore,
  type StepOutcome,
} from "./file-upload";
import { refusalText } from "./writes-off";
import { PICTURE_SOURCE_TYPES, shrinkPicture } from "./picture-shrink";

// The private pictures a form holds, for event pictures and life event photos: the uploads, the
// links that renew once, each picture with its buttons, the file chooser, the focus and the box.
// What differs, the purpose, the words and the limit, is passed in. A picture is redrawn and
// uploaded when it is chosen and attached when the form is saved.

export type UploadState = "done" | "sending" | UploadProblem;

export interface UploadProblem {
  readonly message: string;
  /** The chosen file, when sending it again can help. */
  readonly again: File | null;
}

export interface UploadItem {
  readonly key: string;
  readonly fileId: string | null;
  readonly url: string | null;
  /** True when the picture is saved and someone has confirmed it. */
  readonly confirmed: boolean;
  readonly upload: UploadState;
}

export interface PictureWords {
  readonly broken: string;
  /** Said instead of `broken` for a picture this person is given no link to. */
  readonly hidden?: string;
}

export function useUploads(options: {
  communitySlug: string;
  purpose: string;
  failedMessage: string;
  setUpload: (key: string, upload: UploadState) => void;
  arrived: (key: string, fileId: string, url: string | null) => void;
}) {
  const { communitySlug, purpose, failedMessage, setUpload, arrived } = options;
  const { refresh } = useBillingStatus();
  const sends = useRef(new Map<string, Sending>());
  const gone = useRef(new Set<string>());
  const previews = useRef<string[]>([]);
  const mounted = useRef(false);
  const count = useRef(0);
  // Changes when everything is dropped: an upload begun before then stops where it is.
  const generation = useRef(0);

  function cancelSends() {
    for (const sending of sends.current.values()) {
      sending.cancel();
    }
    sends.current.clear();
  }

  function freePreviews() {
    for (const url of previews.current) {
      URL.revokeObjectURL(url);
    }
    previews.current = [];
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelSends();
    };
  }, []);

  useEffect(() => freePreviews, []);

  // The words for an upload refused because nothing can be changed now; a 402 reads billing again.
  function refusedWords(step: StepOutcome<unknown>): string | null {
    if (step.kind !== "rejected") {
      return null;
    }
    if (step.status === 402) {
      void refresh();
    }
    return refusalText(step.status);
  }

  async function send(key: string, source: File) {
    const mine = generation.current;
    const wanted = () => mounted.current && generation.current === mine && !gone.current.has(key);
    const failed = (message: string, again: File | null) => {
      if (wanted()) {
        setUpload(key, { message, again });
      }
    };
    setUpload(key, "sending");
    const shrunk = await shrinkPicture(source);
    if (shrunk.kind !== "ok") {
      failed(shrunk.message, null);
      return;
    }
    if (!wanted()) {
      return;
    }
    const presigned = await requestUpload(communitySlug, shrunk.file, purpose);
    if (presigned.kind !== "ok" || !wanted()) {
      const refusal = refusedWords(presigned);
      failed(refusal ?? failedMessage, refusal === null ? source : null);
      return;
    }
    const sending = sendToStore(presigned.data, shrunk.file, () => undefined);
    sends.current.set(key, sending);
    const sent = await sending.result;
    sends.current.delete(key);
    if (sent !== "sent" || !wanted()) {
      failed(failedMessage, source);
      return;
    }
    const done = await completeUpload(communitySlug, presigned.data.uploadId);
    if (done.kind !== "ok" || !wanted()) {
      const refusal = refusedWords(done);
      failed(refusal ?? failedMessage, refusal === null ? source : null);
      return;
    }
    let url: string | null = null;
    if (typeof URL.createObjectURL === "function") {
      url = URL.createObjectURL(shrunk.file);
      previews.current.push(url);
    }
    arrived(key, done.data.fileId, url);
  }

  return {
    nextKey: () => `new-${String(++count.current)}`,
    send,
    cancel: (key: string) => {
      gone.current.add(key);
      sends.current.get(key)?.cancel();
    },
    /** Drops every upload and preview, for a form that closes while its owner stays. */
    reset: () => {
      generation.current += 1;
      cancelSends();
      freePreviews();
    },
  };
}

/** The list with one item moved, and where it went. Null when it cannot move that way. */
export function moved<T extends { readonly key: string }>(
  list: readonly T[],
  key: string,
  by: -1 | 1,
): { readonly list: T[]; readonly to: number } | null {
  const from = list.findIndex((item) => item.key === key);
  const to = from + by;
  if (from < 0 || to < 0 || to >= list.length) {
    return null;
  }
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return { list: next, to };
}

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

export function LinkedPicture(props: {
  id: string;
  url: string | null;
  alt: string;
  links: PrivateLinks;
  className: string;
  words: PictureWords;
  loading?: "lazy";
  /** Inside a button the words can't be a paragraph. */
  inline?: boolean;
}) {
  const { id, url, alt, links, className, words, loading, inline } = props;
  if (url === null || links.broken(id)) {
    const hidden = url === null ? words.hidden : undefined;
    const Words = inline === true ? "span" : "p";
    return (
      <Words className="m-0 text-[13px] text-muted-foreground">{hidden ?? words.broken}</Words>
    );
  }
  return (
    <img
      key={links.turn}
      {...(loading === undefined ? {} : { loading })}
      src={url}
      alt={alt}
      className={className}
      onError={() => {
        links.failed(id);
      }}
    />
  );
}

/**
 * Focus after the next render, on the first of these `data-focus` names that can take it, inside
 * the element given `root`.
 */
export function useFocusAfterRender() {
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
  return { root, setFocus };
}

export type SetFocus = ReturnType<typeof useFocusAfterRender>["setFocus"];

export function FileChooser(props: {
  label: string;
  several: boolean;
  onFiles: (files: File[]) => void;
}) {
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

export function openChooser(root: HTMLElement | null, label: string) {
  root?.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.click();
}

/** One picture: what failed, the preview, the caller's fields and its buttons. */
export function UploadCard(props: {
  item: UploadItem;
  name: string;
  alt: string;
  links: PrivateLinks;
  words: PictureWords;
  children?: ReactNode;
  actions: ReactNode;
}) {
  const { item, name, alt, links, words, children, actions } = props;
  const errorId = useId();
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
        <LinkedPicture
          id={item.fileId ?? item.key}
          url={item.url}
          alt={alt}
          links={links}
          words={words}
          className="h-32 w-auto max-w-full justify-self-start rounded-md object-contain"
        />
      ) : null}
      {children}
      <div className="flex flex-wrap gap-2">{actions}</div>
    </div>
  );
}

export function RetryButton(props: {
  item: UploadItem;
  label: string;
  onRetry: (source: File) => void;
}) {
  const { item, label, onRetry } = props;
  const source = typeof item.upload === "string" ? null : item.upload.again;
  return source === null ? null : (
    <Button
      type="button"
      variant="outline"
      data-focus={`${item.key}:again`}
      aria-label={label}
      onClick={() => {
        onRetry(source);
      }}
    >
      Try again
    </Button>
  );
}

/**
 * The pictures in their order, each with Move earlier, Move later and Remove, then the button that
 * adds more. It is several rows of the caller's own grid.
 */
export function UploadList<T extends UploadItem>(props: {
  items: readonly T[];
  noun: "picture" | "photo";
  max: number;
  fullText: string;
  addLabel: string;
  chooserLabel: string;
  addDisabled?: boolean;
  /** Nothing can be changed now: the pictures are shown, with no button to change them. */
  locked?: boolean;
  setFocus: SetFocus;
  onFiles: (files: File[]) => void;
  onRetry: (key: string, source: File) => void;
  onMove: (key: string, by: -1 | 1) => void;
  onRemove: (key: string) => void;
  card: (item: T, name: string, actions: ReactNode) => ReactNode;
}) {
  const { items, noun, max, setFocus } = props;
  const root = useRef<HTMLDivElement>(null);
  const full = items.length >= max;
  const Noun = noun === "picture" ? "Picture" : "Photo";

  function actions(item: T, index: number) {
    const n = String(index + 1);
    const moveButton = (by: -1 | 1) => {
      const way = by === -1 ? "earlier" : "later";
      const other = by === -1 ? "later" : "earlier";
      return (
        <Button
          type="button"
          variant="outline"
          data-focus={`${item.key}:${way}`}
          aria-label={`Move ${way}, ${noun} ${n}`}
          disabled={by === -1 ? index === 0 : index === items.length - 1}
          onClick={() => {
            setFocus([`${item.key}:${way}`, `${item.key}:${other}`]);
            props.onMove(item.key, by);
          }}
        >
          {`Move ${way}`}
        </Button>
      );
    };
    return (
      <>
        <RetryButton
          item={item}
          label={`Try again, ${noun} ${n}`}
          onRetry={(source) => {
            // A button that is still there when the picture has arrived.
            setFocus([`${item.key}:remove`]);
            props.onRetry(item.key, source);
          }}
        />
        {moveButton(-1)}
        {moveButton(1)}
        <Button
          type="button"
          variant="outline"
          data-focus={`${item.key}:remove`}
          aria-label={`Remove ${noun} ${n}`}
          onClick={() => {
            const neighbour = items[index + 1] ?? items[index - 1];
            setFocus([neighbour ? `${neighbour.key}:remove` : "add"]);
            props.onRemove(item.key);
          }}
        >
          Remove
        </Button>
      </>
    );
  }

  return (
    <>
      {items.length > 0 ? (
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
          {items.map((item, index) => (
            <li key={item.key}>
              {props.card(
                item,
                `${Noun} ${String(index + 1)}`,
                props.locked ? null : actions(item, index),
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {props.locked ? null : (
        <div ref={root}>
          <FileChooser
            label={props.chooserLabel}
            several
            onFiles={(files) => {
              props.onFiles(files.slice(0, max - items.length));
            }}
          />
          <Button
            type="button"
            variant="outline"
            data-focus="add"
            disabled={full || props.addDisabled === true}
            onClick={() => {
              openChooser(root.current, props.chooserLabel);
            }}
          >
            {props.addLabel}
          </Button>
        </div>
      )}
      {full && !props.locked ? (
        <p className="m-0 text-[13px] text-muted-foreground">{props.fullText}</p>
      ) : null}
    </>
  );
}

/** A confirmation the person ticks, with a line under it and what to say when it is missing. */
export function ConfirmBox(props: {
  id: string;
  label: string;
  hint: string;
  errorText: string;
  invalid: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const hintId = `${props.id}-hint`;
  const errorId = `${props.id}-error`;
  return (
    <div className="grid justify-items-start gap-1">
      <Checkbox
        id={props.id}
        label={props.label}
        checked={props.checked}
        aria-describedby={props.invalid ? `${hintId} ${errorId}` : hintId}
        aria-invalid={props.invalid}
        onChange={(event) => {
          props.onChange(event.target.checked);
        }}
      />
      <p id={hintId} className="m-0 text-[13px] text-muted-foreground">
        {props.hint}
      </p>
      {props.invalid ? (
        <p id={errorId} role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
          {props.errorText}
        </p>
      ) : null}
    </div>
  );
}

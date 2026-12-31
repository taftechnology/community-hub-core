import { MOBILE_HOME_LIMITS, type MobilePost } from "@community-hub/contracts/mobile-home";
import {
  Alert,
  Button,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  Panel,
  Textarea,
} from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  createMobilePost,
  deleteMobilePost,
  listMobilePosts,
  updateMobilePost,
  type MobileOutcome,
} from "./mobile-home-api";
import { NO_PICTURE, PictureField, type PictureValue } from "./mobile-home-picture";
import { useWritesOff } from "./writes-off";

export const POSTS_TEXT = {
  heading: "Community Feed",
  help: "These posts show in the app as Latest Updates, newest first.",
  empty: "No posts yet. Start by creating your first update!",
  loadFailed: "The posts could not be loaded.",
  tooMany: "Delete an older post first",
  saveFailed: "The post could not be saved. Try again.",
  checkFields: "The post could not be saved. Check the fields and try again.",
  deleteFailed: "The post could not be deleted. Try again.",
  titlePlaceholder: "Post Title or Author Name",
  childHint: "Do not name or show a child.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly posts: readonly MobilePost[] };

function dateText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : new Intl.DateTimeFormat("en-AU", { dateStyle: "medium" }).format(date);
}

/** The community feed: list, create and edit in a dialog, delete after a confirmation. */
export function PostsPanel({ slug }: { slug: string }) {
  const { writesOff, refused } = useWritesOff();
  const [refusal, setRefusal] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [editing, setEditing] = useState<MobilePost | "new" | null>(null);
  const [deleting, setDeleting] = useState<MobilePost | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [reloads, setReloads] = useState(0);
  const addRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    setLoad({ kind: "loading" });
    void listMobilePosts(slug).then((outcome) => {
      if (current) {
        setLoad(
          outcome.kind === "ok" ? { kind: "ready", posts: outcome.data } : { kind: "failed" },
        );
      }
    });
    return () => {
      current = false;
    };
  }, [slug, reloads]);

  const reload = useCallback(() => {
    setReloads((n) => n + 1);
  }, []);

  async function remove() {
    if (deleting === null || deleteBusy || writesOff) {
      return;
    }
    setDeleteBusy(true);
    setDeleteError(null);
    const outcome = await deleteMobilePost(slug, deleting.id);
    setDeleteBusy(false);
    if (outcome.kind === "ok" || outcome.kind === "not_found") {
      setDeleting(null);
      reload();
      return;
    }
    const words = outcome.kind === "failed" ? refused(outcome) : null;
    if (words !== null) {
      // The dialog only asks to confirm, so it closes and the page says why.
      setDeleting(null);
      setRefusal(words);
      return;
    }
    setDeleteError(POSTS_TEXT.deleteFailed);
  }

  return (
    <Panel
      title={POSTS_TEXT.heading}
      description={POSTS_TEXT.help}
      level={2}
      actions={
        writesOff ? null : (
          <Button
            ref={addRef}
            type="button"
            onClick={() => {
              setRefusal(null);
              setEditing("new");
            }}
          >
            New post
          </Button>
        )
      }
    >
      {refusal === null ? null : <Alert variant="destructive">{refusal}</Alert>}
      {load.kind === "loading" && <p role="status">Loading posts</p>}
      {load.kind === "failed" && (
        <div className="grid gap-3">
          <Alert live="polite" variant="destructive">
            {POSTS_TEXT.loadFailed}
          </Alert>
          <div>
            <Button type="button" onClick={reload}>
              Retry
            </Button>
          </div>
        </div>
      )}
      {load.kind === "ready" && load.posts.length === 0 && (
        <p className="m-0 text-muted-foreground">{POSTS_TEXT.empty}</p>
      )}
      {load.kind === "ready" && load.posts.length > 0 && (
        <ul className="m-0 grid list-none gap-3 p-0">
          {load.posts.map((post) => (
            <li
              key={post.id}
              className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]"
            >
              {post.pictureUrl !== null && (
                <img
                  src={post.pictureUrl}
                  alt=""
                  className="h-16 w-24 rounded-md object-cover"
                  height={64}
                  width={96}
                />
              )}
              <div className="min-w-0">
                <h3 className="m-0 break-words text-[15px] font-semibold">{post.title}</h3>
                <p className="m-0 line-clamp-2 break-words text-sm text-muted-foreground">
                  {post.text}
                </p>
                <p className="m-0 text-[13px] text-muted-foreground">{dateText(post.createdAt)}</p>
              </div>
              <div className="flex flex-wrap items-start gap-2" hidden={writesOff}>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Edit ${post.title}`}
                  onClick={() => {
                    setEditing(post);
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Delete ${post.title}`}
                  onClick={() => {
                    setDeleteError(null);
                    setRefusal(null);
                    setDeleting(post);
                  }}
                >
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing !== null && (
        <PostDialog
          key={editing === "new" ? "new" : editing.id}
          slug={slug}
          post={editing === "new" ? null : editing}
          onClose={() => {
            setEditing(null);
          }}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(null);
          }
        }}
        title="Delete this post?"
        description="It is removed from the app straight away. This cannot be undone."
        confirmLabel="Delete post"
        cancelLabel="Keep post"
        tone="danger"
        pending={deleteBusy}
        {...(deleteError !== null ? { error: deleteError } : {})}
        onConfirm={() => {
          void remove();
        }}
      />
    </Panel>
  );
}

function PostDialog(props: {
  slug: string;
  post: MobilePost | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { slug, post, onClose, onSaved } = props;
  const [title, setTitle] = useState(post?.title ?? "");
  const [text, setText] = useState(post?.text ?? "");
  const [picture, setPicture] = useState<PictureValue>(
    post === null ? NO_PICTURE : { fileId: post.pictureFileId, url: post.pictureUrl },
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { writesOff, refused } = useWritesOff();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function submit() {
    if (busy || writesOff) {
      return;
    }
    setBusy(true);
    setErrors({});
    setMessage(null);
    const input = { title, text, pictureFileId: picture.fileId };
    const outcome: MobileOutcome<MobilePost> =
      post === null
        ? await createMobilePost(slug, input)
        : await updateMobilePost(slug, post.id, input);
    if (!mounted.current) {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      onSaved();
    } else if (outcome.kind === "invalid") {
      setErrors(outcome.fields);
      setMessage(POSTS_TEXT.checkFields);
    } else if (outcome.kind === "too_many_posts") {
      setMessage(POSTS_TEXT.tooMany);
    } else {
      setMessage((outcome.kind === "failed" ? refused(outcome) : null) ?? POSTS_TEXT.saveFailed);
    }
  }

  const err = (key: string) => (errors[key] !== undefined ? { error: errors[key] } : {});
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={post === null ? "New post" : "Edit post"}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {writesOff ? null : (
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                void submit();
              }}
            >
              Save post
            </Button>
          )}
        </>
      }
    >
      <Field
        label="Title"
        help={`Up to ${String(MOBILE_HOME_LIMITS.postTitle)} characters.`}
        {...err("title")}
      >
        <Input
          value={title}
          placeholder={POSTS_TEXT.titlePlaceholder}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </Field>
      <Field
        label="Text"
        help={`Plain text, up to ${String(MOBILE_HOME_LIMITS.postText)} characters.`}
        {...err("text")}
      >
        <Textarea
          rows={5}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
      </Field>
      <PictureField
        slug={slug}
        label="Post picture"
        value={picture}
        onChange={setPicture}
        childHint={POSTS_TEXT.childHint}
        error={errors.picture}
        previewClass="h-24 w-auto max-w-full object-contain"
      />
      {message !== null && (
        <Alert live="assertive" variant="destructive">
          {message}
        </Alert>
      )}
    </Dialog>
  );
}

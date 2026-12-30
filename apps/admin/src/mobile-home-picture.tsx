import {
  MOBILE_PICTURE_MAX_BYTES,
  MOBILE_PICTURE_TYPES,
} from "@community-hub/contracts/mobile-home";
import { Button } from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import { completeUpload, requestUpload, sendToStore, UPLOAD_FAILED } from "./file-upload";
import { useWritesOff } from "./writes-off";

export const PICTURE_PURPOSE = "mobile_home_picture";
export const PICTURE_ERROR = "Use a PNG, JPEG or WebP picture up to 2 MB";

export interface PictureValue {
  readonly fileId: string | null;
  readonly url: string | null;
}

export const NO_PICTURE: PictureValue = { fileId: null, url: null };

/**
 * One picture of the mobile app: the logo, the welcome banner or a post's. It is uploaded when
 * chosen and attached when the form is saved. A refused or failed upload says why beside the
 * picture and keeps the old one. The hint always carries the rule about children.
 */
export function PictureField(props: {
  slug: string;
  label: string;
  value: PictureValue;
  onChange: (value: PictureValue) => void;
  /** The line under the picture, before the rule about children. */
  hint?: string;
  /** What to say about children: the logo and banner say "photo", a post says "name or show". */
  childHint: string;
  /** An error the server gave for this picture. */
  error?: string | undefined;
  previewClass?: string;
  disabled?: boolean;
}) {
  const { slug, label, value, onChange, hint, childHint, error, previewClass, disabled } = props;
  const { writesOff, refused } = useWritesOff();
  const [uploading, setUploading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function choose(file: File) {
    setProblem(null);
    if (!(MOBILE_PICTURE_TYPES as readonly string[]).includes(file.type)) {
      setProblem(PICTURE_ERROR);
      return;
    }
    if (file.size <= 0 || file.size > MOBILE_PICTURE_MAX_BYTES) {
      setProblem(PICTURE_ERROR);
      return;
    }
    setUploading(true);
    try {
      const asked = await requestUpload(slug, file, PICTURE_PURPOSE);
      if (asked.kind !== "ok") {
        if (asked.kind === "rejected") {
          // A 402 reads billing again; the words are already the shared ones.
          refused({ status: asked.status ?? 0 });
          throw new Error(asked.message);
        }
        throw new Error(UPLOAD_FAILED);
      }
      const sent = await sendToStore(asked.data, file, () => undefined).result;
      if (sent !== "sent") {
        throw new Error(UPLOAD_FAILED);
      }
      const done = await completeUpload(slug, asked.data.uploadId);
      if (done.kind !== "ok") {
        if (done.kind === "rejected") {
          refused({ status: done.status ?? 0 });
          throw new Error(done.message);
        }
        throw new Error(UPLOAD_FAILED);
      }
      if (mounted.current) {
        const url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null;
        onChange({ fileId: done.data.fileId, url });
      }
    } catch (failure) {
      if (mounted.current) {
        setProblem(failure instanceof Error ? failure.message : UPLOAD_FAILED);
      }
    } finally {
      if (mounted.current) {
        setUploading(false);
      }
    }
  }

  const shown = problem ?? error;
  return (
    <div className="grid gap-2" role="group" aria-label={label}>
      <span className="text-[15px] font-semibold">{label}</span>
      {value.url !== null && (
        <img
          src={value.url}
          alt={`Current ${label.toLowerCase()}`}
          className={previewClass ?? "h-16 w-auto max-w-full object-contain"}
        />
      )}
      <p className="m-0 text-[13px] text-muted-foreground">
        {hint !== undefined ? `${hint} ` : ""}
        {childHint} PNG, JPEG or WebP, up to 2 MB.
      </p>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="sr-only"
        aria-label={`${label} file`}
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) {
            void choose(file);
          }
        }}
      />
      <div className="flex flex-wrap gap-2" hidden={writesOff}>
        <Button
          type="button"
          disabled={uploading || disabled === true}
          onClick={() => {
            fileRef.current?.click();
          }}
        >
          {uploading
            ? "Uploading"
            : `${value.fileId === null ? "Choose" : "Change"} ${label.toLowerCase()}`}
        </Button>
        {value.fileId !== null && (
          <Button
            type="button"
            variant="outline"
            disabled={uploading || disabled === true}
            onClick={() => {
              setProblem(null);
              onChange(NO_PICTURE);
            }}
          >
            {`Remove ${label.toLowerCase()}`}
          </Button>
        )}
      </div>
      {shown !== undefined && shown !== null && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {shown}
        </p>
      )}
    </div>
  );
}

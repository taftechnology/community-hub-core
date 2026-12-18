import {
  MOBILE_HOME_LIMITS,
  MOBILE_TILE_ICONS,
  type MobileHomeCommunityContact,
  type MobileHomeForm,
  type MobileItem,
  type MobileRow,
  type MobileTile,
} from "@community-hub/contracts/mobile-home";
import { Button, Dialog, Field, Input, Select } from "@community-hub/ui";
import { type RichTextEditorHandle, RichTextEditor } from "@community-hub/ui/rich-text-editor";
import { useRef, useState } from "react";
import { Link } from "react-router";

import { moved, randomId } from "./mobile-home-model";
import { useMoveButtons } from "./mobile-home-reorder";

// Manage content for a custom screen. A List / Cards screen holds items (title, icon, subtitle, a
// rich-text description and an optional form). A Contact + Form screen holds rows (title, value,
// subtext, icon) and one form for submissions. Changes apply to the screen only when the person
// presses Apply; the page's Save settings sends them.

export const CONTENT_TEXT = {
  empty: "Nothing here yet. Add the first item.",
  noForms: "No published forms yet",
  staleForm: "This form is no longer published",
  noFormsHelp: "Publish a form in Forms, then choose it here.",
  rowHint: "Use the titles Phone, Email or Address so the app shows call, email and map buttons.",
  communityInfo: "From Community Info",
} as const;

const descriptionLabels = {
  heading2: "Heading 2",
  heading3: "Heading 3",
  bold: "Bold",
  italic: "Italic",
  bulletList: "Bullet list",
  orderedList: "Numbered list",
};

function IconSelect(props: { value: string; onChange: (value: string) => void; label?: string }) {
  return (
    <Field label={props.label ?? "Icon"}>
      <Select
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      >
        {MOBILE_TILE_ICONS.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </Select>
    </Field>
  );
}

function FormSelect(props: {
  label: string;
  value: string | null;
  forms: readonly MobileHomeForm[];
  onChange: (value: string | null) => void;
}) {
  const { value, forms } = props;
  const stale = value !== null && !forms.some((form) => form.id === value);
  return (
    <Field
      label={props.label}
      {...(forms.length === 0 && !stale ? { help: CONTENT_TEXT.noFormsHelp } : {})}
      {...(stale ? { error: CONTENT_TEXT.staleForm } : {})}
    >
      <Select
        value={value ?? ""}
        onChange={(event) => {
          props.onChange(event.target.value === "" ? null : event.target.value);
        }}
      >
        <option value="">{forms.length === 0 ? CONTENT_TEXT.noForms : "No form"}</option>
        {stale && <option value={value}>{CONTENT_TEXT.staleForm}</option>}
        {forms.map((form) => (
          <option key={form.id} value={form.id}>
            {form.title}
          </option>
        ))}
      </Select>
    </Field>
  );
}

export function ManageContentDialog(props: {
  tile: MobileTile;
  forms: readonly MobileHomeForm[];
  contact: MobileHomeCommunityContact;
  onClose: () => void;
  onApply: (tile: MobileTile) => void;
}) {
  const { tile, forms, contact, onClose, onApply } = props;
  const contactKind = tile.kind === "contact";
  const [items, setItems] = useState<MobileItem[]>(tile.items);
  const [rows, setRows] = useState<MobileRow[]>(tile.rows);
  const [formId, setFormId] = useState<string | null>(tile.formId);
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);

  const itemMoves = useMoveButtons(
    items,
    (item) => item.id,
    (item) => item.title || "this item",
    (index, by) => {
      setItems((previous) => moved(previous, index, by));
    },
  );
  const rowMoves = useMoveButtons(
    rows,
    (row) => row.id,
    (row) => row.title || "this row",
    (index, by) => {
      setRows((previous) => moved(previous, index, by));
    },
  );

  const editingItem =
    editing?.id != null ? items.find((item) => item.id === editing.id) : undefined;
  const editingRow = editing?.id != null ? rows.find((row) => row.id === editing.id) : undefined;

  if (editing !== null && !contactKind) {
    return (
      <ItemEditor
        key={editing.id ?? "new"}
        item={editingItem ?? null}
        forms={forms}
        onCancel={() => {
          setEditing(null);
        }}
        onDone={(item) => {
          setItems((previous) =>
            editingItem === undefined
              ? [...previous, item]
              : previous.map((entry) => (entry.id === item.id ? item : entry)),
          );
          setEditing(null);
        }}
      />
    );
  }
  if (editing !== null && contactKind) {
    return (
      <RowEditor
        key={editing.id ?? "new"}
        row={editingRow ?? null}
        onCancel={() => {
          setEditing(null);
        }}
        onDone={(row) => {
          setRows((previous) =>
            editingRow === undefined
              ? [...previous, row]
              : previous.map((entry) => (entry.id === row.id ? row : entry)),
          );
          setEditing(null);
        }}
      />
    );
  }

  const limit = contactKind ? MOBILE_HOME_LIMITS.rows : MOBILE_HOME_LIMITS.items;
  const count = contactKind ? rows.length : items.length;
  const noun = contactKind ? "row" : "item";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={`Manage content, ${tile.title}`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              onApply(contactKind ? { ...tile, rows, formId } : { ...tile, items });
            }}
          >
            Apply
          </Button>
        </>
      }
    >
      {contactKind && (
        <section
          aria-label="Community Info"
          className="grid gap-1 rounded-md border border-border p-3"
        >
          <p className="m-0 text-[13px] font-semibold">{CONTENT_TEXT.communityInfo}</p>
          <dl className="m-0 grid gap-0.5 text-[13px] text-muted-foreground">
            {(
              [
                ["Address", contact.physicalAddress],
                ["Phone", contact.phone],
                ["Email", contact.email],
                ["Emergency phone", contact.emergencyPhone],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="flex gap-2">
                <dt className="font-medium">{label}</dt>
                <dd className="m-0 break-words">{value ?? "Not set"}</dd>
              </div>
            ))}
          </dl>
          <Link className="text-[13px] underline" to="/settings/general">
            Change these in General Settings
          </Link>
        </section>
      )}
      {contactKind && (
        <FormSelect
          label="Attach form for submissions"
          value={formId}
          forms={forms}
          onChange={setFormId}
        />
      )}
      {contactKind && (
        <p className="m-0 text-[13px] text-muted-foreground">{CONTENT_TEXT.rowHint}</p>
      )}

      {count === 0 && <p className="m-0 text-muted-foreground">{CONTENT_TEXT.empty}</p>}
      <ul aria-label={contactKind ? "Rows" : "Items"} className="m-0 grid list-none gap-2 p-0">
        {contactKind
          ? rows.map((row, index) => (
              <li
                key={row.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2"
              >
                <span className="min-w-0 flex-1 break-words text-sm font-medium">
                  {row.title}
                  <span className="ml-2 font-normal text-muted-foreground">{row.value}</span>
                </span>
                {rowMoves(index)}
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Edit ${row.title}`}
                  onClick={() => {
                    setEditing({ id: row.id });
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Delete ${row.title}`}
                  onClick={() => {
                    setRows((previous) => previous.filter((entry) => entry.id !== row.id));
                  }}
                >
                  Delete
                </Button>
              </li>
            ))
          : items.map((item, index) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2"
              >
                <span className="min-w-0 flex-1 break-words text-sm font-medium">{item.title}</span>
                {itemMoves(index)}
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Edit ${item.title}`}
                  onClick={() => {
                    setEditing({ id: item.id });
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Delete ${item.title}`}
                  onClick={() => {
                    setItems((previous) => previous.filter((entry) => entry.id !== item.id));
                  }}
                >
                  Delete
                </Button>
              </li>
            ))}
      </ul>
      <div>
        <Button
          type="button"
          disabled={count >= limit}
          onClick={() => {
            setEditing({ id: null });
          }}
        >
          {`Add ${noun}`}
        </Button>
        {count >= limit && (
          <span className="ml-2 text-[13px] text-muted-foreground">
            {`At most ${String(limit)} ${noun}s.`}
          </span>
        )}
      </div>
    </Dialog>
  );
}

function ItemEditor(props: {
  item: MobileItem | null;
  forms: readonly MobileHomeForm[];
  onCancel: () => void;
  onDone: (item: MobileItem) => void;
}) {
  const { item, forms, onCancel, onDone } = props;
  const editorRef = useRef<RichTextEditorHandle>(null);
  const [title, setTitle] = useState(item?.title ?? "");
  const [subtitle, setSubtitle] = useState(item?.subtitle ?? "");
  const [icon, setIcon] = useState(item?.icon ?? "Star");
  const [formId, setFormId] = useState<string | null>(item?.formId ?? null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  function done() {
    const next: Record<string, string> = {};
    const trimmed = title.trim();
    if (trimmed === "") {
      next.title = "Enter a title";
    } else if (trimmed.length > MOBILE_HOME_LIMITS.itemTitle) {
      next.title = `Use ${String(MOBILE_HOME_LIMITS.itemTitle)} characters or fewer`;
    }
    if (subtitle.trim().length > MOBILE_HOME_LIMITS.itemSubtitle) {
      next.subtitle = `Use ${String(MOBILE_HOME_LIMITS.itemSubtitle)} characters or fewer`;
    }
    const description = editorRef.current?.getHTML() ?? item?.description ?? "";
    if (description.length > MOBILE_HOME_LIMITS.itemDescription) {
      next.description = "The description is too long";
    }
    setErrors(next);
    if (Object.keys(next).length > 0) {
      return;
    }
    onDone({
      id: item?.id ?? randomId("item_"),
      title: trimmed,
      subtitle: subtitle.trim(),
      icon,
      description: description === "<p></p>" ? "" : description,
      formId,
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
      title={item === null ? "Add item" : `Edit ${item.title}`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onCancel}>
            Back
          </Button>
          <Button type="button" onClick={done}>
            Done
          </Button>
        </>
      }
    >
      <Field
        label="Title"
        help={`Up to ${String(MOBILE_HOME_LIMITS.itemTitle)} characters.`}
        {...(errors.title !== undefined ? { error: errors.title } : {})}
      >
        <Input
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </Field>
      <IconSelect value={icon} onChange={setIcon} />
      <Field
        label="Subtitle"
        help={`Up to ${String(MOBILE_HOME_LIMITS.itemSubtitle)} characters.`}
        {...(errors.subtitle !== undefined ? { error: errors.subtitle } : {})}
      >
        <Input
          value={subtitle}
          onChange={(event) => {
            setSubtitle(event.target.value);
          }}
        />
      </Field>
      <div className="grid gap-1">
        <span className="text-sm font-medium">Description</span>
        <RichTextEditor
          ref={editorRef}
          label="Description"
          toolbarLabel="Formatting tools"
          toolbar={descriptionLabels}
          initialValue={item?.description ?? ""}
          maxLength={MOBILE_HOME_LIMITS.itemDescription}
          counterLabel={(used, max) => `${String(used)} / ${String(max)}`}
          invalid={errors.description !== undefined}
        />
        {errors.description !== undefined && (
          <p role="alert" className="m-0 text-[13px] text-destructive">
            {errors.description}
          </p>
        )}
      </div>
      <FormSelect label="Form (optional)" value={formId} forms={forms} onChange={setFormId} />
    </Dialog>
  );
}

function RowEditor(props: {
  row: MobileRow | null;
  onCancel: () => void;
  onDone: (row: MobileRow) => void;
}) {
  const { row, onCancel, onDone } = props;
  const [title, setTitle] = useState(row?.title ?? "");
  const [value, setValue] = useState(row?.value ?? "");
  const [subtext, setSubtext] = useState(row?.subtext ?? "");
  const [icon, setIcon] = useState(row?.icon ?? "Phone");
  const [errors, setErrors] = useState<Record<string, string>>({});

  function done() {
    const next: Record<string, string> = {};
    if (title.trim() === "") {
      next.title = "Enter a title";
    } else if (title.trim().length > MOBILE_HOME_LIMITS.rowTitle) {
      next.title = `Use ${String(MOBILE_HOME_LIMITS.rowTitle)} characters or fewer`;
    }
    if (value.trim() === "") {
      next.value = "Enter a value";
    } else if (value.trim().length > MOBILE_HOME_LIMITS.rowValue) {
      next.value = `Use ${String(MOBILE_HOME_LIMITS.rowValue)} characters or fewer`;
    }
    if (subtext.trim().length > MOBILE_HOME_LIMITS.rowSubtext) {
      next.subtext = `Use ${String(MOBILE_HOME_LIMITS.rowSubtext)} characters or fewer`;
    }
    setErrors(next);
    if (Object.keys(next).length > 0) {
      return;
    }
    onDone({
      id: row?.id ?? randomId("row_"),
      title: title.trim(),
      value: value.trim(),
      subtext: subtext.trim(),
      icon,
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
      title={row === null ? "Add row" : `Edit ${row.title}`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onCancel}>
            Back
          </Button>
          <Button type="button" onClick={done}>
            Done
          </Button>
        </>
      }
    >
      <Field label="Title" {...(errors.title !== undefined ? { error: errors.title } : {})}>
        <Input
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </Field>
      <Field label="Value" {...(errors.value !== undefined ? { error: errors.value } : {})}>
        <Input
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      </Field>
      <Field label="Subtext" {...(errors.subtext !== undefined ? { error: errors.subtext } : {})}>
        <Input
          value={subtext}
          onChange={(event) => {
            setSubtext(event.target.value);
          }}
        />
      </Field>
      <IconSelect value={icon} onChange={setIcon} />
    </Dialog>
  );
}

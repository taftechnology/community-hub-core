import { Alert, Button, Dialog, Field, Input, Switch, Textarea } from "@community-hub/ui";
import { type FormEvent, useId, useState } from "react";

import { permissionDescription } from "./role-labels";
import { useWritesOff } from "./writes-off";

// A custom role as the editor needs it. A role made before roles had names has none: name and
// description are null, and the editor asks for both before it saves.
export type EditableRole = {
  customRoleId: string;
  key: string;
  name: string | null;
  description: string | null;
  permissions: string[];
};

export type RoleFieldErrors = {
  key?: string;
  name?: string;
  description?: string;
};

export type RoleValues = {
  name: string;
  description: string;
  permissions: string[];
};

// What the edit dialog shows besides its fields: the answer to the last save, held by the page so
// that an answer which arrives after the community changed cannot reach it.
export type RoleEditState = {
  role: EditableRole;
  saving: boolean;
  errors: RoleFieldErrors;
  notice: string | null;
};

export const ROLE_TEXT = {
  title: "Edit role",
  save: "Save role",
  cancel: "Cancel",
  edit: "Edit",
  noDescription: "No description",
  notHeld: "You do not hold this permission.",
  keyRequired: "Enter a key.",
  nameRequired: "Enter a name.",
  nameLong: "Use 100 characters or fewer for the name.",
  descriptionRequired: "Enter a description.",
  descriptionLong: "Use 500 characters or fewer for the description.",
  permissionsRequired: "Choose at least one permission.",
  duplicateName: "A role with this name already exists in this community.",
  gone: "This role no longer exists.",
  forbidden: "You cannot give or take away a permission you do not hold.",
  invalid: "Check the name, description and permissions, then try again.",
  invalidName: "Enter a name of 1 to 100 characters.",
  invalidDescription: "Enter a description of 1 to 500 characters.",
  network: "Couldn't save the role. Check your connection and try again.",
  server: "Something went wrong. Try again in a minute.",
  createFailed: "Couldn't create the role. Check the fields and try again.",
} as const;

export function roleUpdated(name: string): string {
  return `Role ${name} updated.`;
}

// The caller may edit a role when they hold every permission it holds now (D1). The manage
// permission itself is checked where the button is drawn.
export function holdsEveryPermission(
  held: readonly string[],
  role: { permissions: readonly string[] },
): boolean {
  return role.permissions.every((permission) => held.includes(permission));
}

export function validateRoleFields(values: {
  key?: string;
  name: string;
  description: string;
}): RoleFieldErrors {
  const errors: RoleFieldErrors = {};
  if (values.key !== undefined && values.key.trim().length === 0) {
    errors.key = ROLE_TEXT.keyRequired;
  }
  const name = values.name.trim();
  if (name.length === 0) {
    errors.name = ROLE_TEXT.nameRequired;
  } else if (name.length > 100) {
    errors.name = ROLE_TEXT.nameLong;
  }
  const description = values.description.trim();
  if (description.length === 0) {
    errors.description = ROLE_TEXT.descriptionRequired;
  } else if (description.length > 500) {
    errors.description = ROLE_TEXT.descriptionLong;
  }
  return errors;
}

// The error code of an answer that is not a success: `{ "error": "<code>" }`, or null when the
// answer has no body or not that body.
export async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const data: unknown = await response.json();
    return typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof data.error === "string"
      ? data.error
      : null;
  } catch {
    return null;
  }
}

export function RoleEditDialog({
  edit,
  catalogue,
  held,
  onSave,
  onClose,
}: {
  edit: RoleEditState;
  catalogue: readonly string[];
  held: readonly string[];
  onSave: (values: RoleValues) => void;
  onClose: () => void;
}) {
  const { role } = edit;
  const formId = useId();
  const { writesOff } = useWritesOff();
  const [name, setName] = useState(role.name ?? "");
  const [description, setDescription] = useState(role.description ?? "");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set(role.permissions));
  const [local, setLocal] = useState<RoleFieldErrors>({});
  const [noPermissions, setNoPermissions] = useState(false);

  function toggle(permission: string): void {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(permission)) {
        next.delete(permission);
      } else {
        next.add(permission);
      }
      return next;
    });
    setNoPermissions(false);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (edit.saving) {
      return;
    }
    const errors = validateRoleFields({ name, description });
    const none = selected.size === 0;
    setLocal(errors);
    setNoPermissions(none);
    if (none || Object.keys(errors).length > 0) {
      return;
    }
    onSave({
      name: name.trim(),
      description: description.trim(),
      permissions: catalogue.filter((permission) => selected.has(permission)),
    });
  }

  const nameError = local.name ?? edit.errors.name;
  const descriptionError = local.description ?? edit.errors.description;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={ROLE_TEXT.title}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            {ROLE_TEXT.cancel}
          </Button>
          {writesOff ? null : (
            <Button type="submit" form={formId} disabled={edit.saving}>
              {ROLE_TEXT.save}
            </Button>
          )}
        </>
      }
    >
      {edit.notice === null ? null : (
        <Alert variant="destructive" live="assertive">
          <span>{edit.notice}</span>
        </Alert>
      )}
      <form id={formId} noValidate onSubmit={submit} className="grid gap-4">
        <Field label="Name" {...(nameError === undefined ? {} : { error: nameError })}>
          <Input
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
        </Field>
        <Field
          label="Description"
          {...(descriptionError === undefined ? {} : { error: descriptionError })}
        >
          <Textarea
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
            }}
          />
        </Field>
        <fieldset className="grid gap-2 border-0 p-0">
          <legend className="text-[15px] font-semibold text-foreground">Permissions</legend>
          {catalogue.map((permission) => {
            const mine = held.includes(permission);
            const description = permissionDescription(permission);
            const noteId = mine ? undefined : `${formId}-${permission}-held`;
            const helpId =
              description === undefined ? undefined : `${formId}-${permission}-description`;
            const describedBy = [noteId, helpId].filter(Boolean).join(" ");
            return (
              <div key={permission} className="grid gap-1">
                <Switch
                  label={permission}
                  checked={selected.has(permission)}
                  disabled={!mine}
                  onChange={() => {
                    toggle(permission);
                  }}
                  {...(describedBy === "" ? {} : { "aria-describedby": describedBy })}
                />
                {noteId === undefined ? null : (
                  <p id={noteId} className="m-0 text-sm text-muted-foreground">
                    {ROLE_TEXT.notHeld}
                  </p>
                )}
                {helpId === undefined ? null : (
                  <p id={helpId} className="m-0 text-sm text-muted-foreground">
                    {description}
                  </p>
                )}
              </div>
            );
          })}
          {noPermissions ? (
            <p role="alert" className="m-0 text-sm text-destructive-ink">
              {ROLE_TEXT.permissionsRequired}
            </p>
          ) : null}
        </fieldset>
      </form>
    </Dialog>
  );
}

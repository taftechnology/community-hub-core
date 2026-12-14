import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Plus } from "lucide-react";
import {
  Alert,
  Button,
  DataTable,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  type DataTableColumn,
} from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import { isCommunityTypeList, packOptions, type CommunityType } from "./community-data.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import {
  COMMUNITY_TYPES_ADD_DESCRIPTION,
  COMMUNITY_TYPES_ADD_HEADING,
  COMMUNITY_TYPES_ADD_LABEL,
  COMMUNITY_TYPES_ADDED_MESSAGE,
  COMMUNITY_TYPES_COLUMN_COUNT,
  COMMUNITY_TYPES_COLUMN_KEY,
  COMMUNITY_TYPES_COLUMN_LABEL,
  COMMUNITY_TYPES_COLUMN_PACK,
  COMMUNITY_TYPES_HEADING,
  COMMUNITY_TYPES_INTRO_MESSAGE,
  communityTypesListHeading,
  COMMUNITY_TYPES_KEY_HINT,
  COMMUNITY_TYPES_KEY_INVALID_MESSAGE,
  COMMUNITY_TYPES_KEY_LABEL,
  COMMUNITY_TYPES_KEY_TAKEN_MESSAGE,
  COMMUNITY_TYPES_LABEL_INVALID_MESSAGE,
  COMMUNITY_TYPES_LABEL_LABEL,
  COMMUNITY_TYPES_LOAD_ERROR_MESSAGE,
  COMMUNITY_TYPES_PACK_LABEL,
  COMMUNITY_TYPES_PACK_UNKNOWN_MESSAGE,
  COMMUNITY_TYPES_TABLE_CAPTION,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  LOADING_MESSAGE,
  LOST_ANSWER_MESSAGE,
  NO_COMMUNITY_TYPES_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { errorProp, NoticeAlert, useNotice } from "./notice.js";
import { errorCode } from "./operator-form.js";

const LIST_PATH = "/v1/ops/community-types/list";
const CREATE_PATH = "/v1/ops/community-types/create";

// The server's own rule (modules/core/tenancy/domain/community-input.ts).
const KEY_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

type State =
  { status: "loading" } | { status: "loaded"; types: CommunityType[] } | { status: "failed" };

export function CommunityTypes() {
  const { sessionClient, ended, communityCaps } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(COMMUNITY_TYPES_HEADING);
  useFocusHeading();
  const { notice, say, noticeId, noticeRef } = useNotice();

  const [state, setState] = useState<State>({ status: "loading" });
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [pack, setPack] = useState("");
  const [errors, setErrors] = useState<{ key?: string; label?: string; pack?: string }>({});
  const [isPending, setIsPending] = useState(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const packRef = useRef<HTMLSelectElement>(null);

  // Focus goes to the first field with a message once the form is enabled again.
  useEffect(() => {
    if (errors.key) keyRef.current?.focus();
    else if (errors.label) labelRef.current?.focus();
    else if (errors.pack) packRef.current?.focus();
  }, [errors]);

  const load = useCallback(async () => {
    if (!sessionClient) {
      setState({ status: "failed" });
      return;
    }
    const res = await sessionClient.authedPost(LIST_PATH, {});
    if (res.kind === "ended") {
      ended();
      void navigate("/sign-in");
      return;
    }
    if (res.kind === "response" && res.status === 200 && isCommunityTypeList(res.body)) {
      setState({ status: "loaded", types: res.body });
      return;
    }
    setState({ status: "failed" });
  }, [sessionClient, ended, navigate]);

  useEffect(() => {
    void load();
  }, [load]);

  const types = state.status === "loaded" ? state.types : [];
  const canAdd = communityCaps?.manageTypes === true;
  const columns: DataTableColumn<CommunityType>[] = [
    {
      key: "key",
      header: COMMUNITY_TYPES_COLUMN_KEY,
      primary: true,
      render: (type) => <span className="font-mono">{type.key}</span>,
    },
    { key: "label", header: COMMUNITY_TYPES_COLUMN_LABEL, render: (type) => type.label },
    {
      key: "pack",
      header: COMMUNITY_TYPES_COLUMN_PACK,
      render: (type) => <span className="font-mono">{type.defaultVerticalPack}</span>,
    },
    { key: "count", header: COMMUNITY_TYPES_COLUMN_COUNT, render: (type) => type.communityCount },
  ];
  const packs = packOptions(types);
  const chosenPack = pack === "" ? (packs[0] ?? "") : pack;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !sessionClient) return;
    const nextKey = key.trim();
    const nextLabel = label.trim();
    const found: { key?: string; label?: string } = {};
    if (!KEY_PATTERN.test(nextKey)) found.key = COMMUNITY_TYPES_KEY_INVALID_MESSAGE;
    if (nextLabel === "" || [...nextLabel].length > 60) {
      found.label = COMMUNITY_TYPES_LABEL_INVALID_MESSAGE;
    }
    setErrors(found);
    if (found.key || found.label) {
      return;
    }

    setIsPending(true);
    try {
      const res = await sessionClient.authedPost(CREATE_PATH, {
        key: nextKey,
        label: nextLabel,
        defaultVerticalPack: chosenPack,
      });
      if (res.kind === "ended") {
        ended();
        void navigate("/sign-in");
        return;
      }
      if (res.kind !== "response") {
        say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 201) {
        setKey("");
        setLabel("");
        say(COMMUNITY_TYPES_ADDED_MESSAGE, "success");
        await load();
        return;
      }
      const code = errorCode(res.body);
      if (res.status === 409 && code === "key_taken") {
        setErrors({ key: COMMUNITY_TYPES_KEY_TAKEN_MESSAGE });
      } else if (res.status === 400 && code === "key_invalid") {
        setErrors({ key: COMMUNITY_TYPES_KEY_INVALID_MESSAGE });
      } else if (res.status === 400 && code === "label_invalid") {
        setErrors({ label: COMMUNITY_TYPES_LABEL_INVALID_MESSAGE });
      } else if (res.status === 400 && code === "pack_unknown") {
        setErrors({ pack: COMMUNITY_TYPES_PACK_UNKNOWN_MESSAGE });
      } else if (res.status === 403) {
        say(FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 503) {
        say(UNAVAILABLE_MESSAGE, "error");
      } else {
        say(GENERIC_ERROR_MESSAGE, "error");
      }
    } finally {
      setIsPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{COMMUNITY_TYPES_INTRO_MESSAGE}</p>
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      {state.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {COMMUNITY_TYPES_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button
              type="button"
              onClick={() => {
                setState({ status: "loading" });
                void load();
              }}
            >
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {state.status !== "loading" && (state.status === "loaded" || canAdd) && (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
          {state.status === "loaded" && (
            <Panel
              flush
              title={communityTypesListHeading(state.types.length)}
              className={canAdd ? "" : "lg:col-span-2"}
            >
              {state.types.length === 0 ? (
                <EmptyState message={NO_COMMUNITY_TYPES_MESSAGE} />
              ) : (
                <DataTable
                  aria-label={COMMUNITY_TYPES_TABLE_CAPTION}
                  columns={columns}
                  rows={state.types}
                  rowKey={(type) => type.key}
                />
              )}
            </Panel>
          )}
          {canAdd && (
            <Panel
              title={COMMUNITY_TYPES_ADD_HEADING}
              description={COMMUNITY_TYPES_ADD_DESCRIPTION}
              className={state.status === "loaded" ? "" : "max-w-xl lg:col-span-2"}
            >
              <form
                noValidate
                onSubmit={(e) => void handleSubmit(e)}
                className="flex flex-col gap-3"
              >
                <Field
                  label={COMMUNITY_TYPES_KEY_LABEL}
                  help={COMMUNITY_TYPES_KEY_HINT}
                  {...errorProp(errors.key)}
                >
                  <Input
                    ref={keyRef}
                    type="text"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={key}
                    disabled={isPending}
                    onChange={(e) => setKey(e.target.value)}
                  />
                </Field>
                <Field label={COMMUNITY_TYPES_LABEL_LABEL} {...errorProp(errors.label)}>
                  <Input
                    ref={labelRef}
                    type="text"
                    autoComplete="off"
                    value={label}
                    disabled={isPending}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </Field>
                <Field label={COMMUNITY_TYPES_PACK_LABEL} {...errorProp(errors.pack)}>
                  <Select
                    ref={packRef}
                    value={chosenPack}
                    disabled={isPending}
                    onChange={(e) => setPack(e.target.value)}
                  >
                    {packs.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div>
                  <Button type="submit" disabled={isPending}>
                    <Plus aria-hidden="true" />
                    {COMMUNITY_TYPES_ADD_LABEL}
                  </Button>
                </div>
              </form>
            </Panel>
          )}
        </div>
      )}
    </div>
  );
}

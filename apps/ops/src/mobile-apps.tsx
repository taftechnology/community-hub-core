import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Plus } from "lucide-react";
import {
  Alert,
  Button,
  DataTable,
  EmptyState,
  Panel,
  type DataTableColumn,
} from "@community-hub/ui";

import { AppForm } from "./app-form.js";
import { readApps, type AppSummary } from "./apps-data.js";
import { useAuthState } from "./auth-state.js";
import { useFocusHeading } from "./focus.js";
import {
  APP_BACK_LABEL,
  APP_MODE_DIRECTORY,
  APP_NEW_HEADING,
  APPS_COLUMN_KEY,
  APPS_COLUMN_LIVE,
  APPS_COLUMN_MODE,
  APPS_COLUMN_NAME,
  APPS_COLUMN_TYPES,
  APPS_HEADING,
  APPS_INTRO_MESSAGE,
  APPS_LOAD_ERROR_MESSAGE,
  APPS_NEW_LABEL,
  APPS_TABLE_CAPTION,
  LOADING_MESSAGE,
  NO_APPS_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { usePageTitle } from "./page-title.js";

const LIST_PATH = "/v1/ops/apps/list";

type State =
  { status: "loading" } | { status: "loaded"; apps: AppSummary[] } | { status: "failed" };

export function MobileApps() {
  const { sessionClient, ended, canManageApps } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(APPS_HEADING);
  useFocusHeading();
  const [state, setState] = useState<State>({ status: "loading" });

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
    const apps = res.kind === "response" && res.status === 200 ? readApps(res.body) : undefined;
    setState(apps === undefined ? { status: "failed" } : { status: "loaded", apps });
  }, [sessionClient, ended, navigate]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns: DataTableColumn<AppSummary>[] = [
    {
      key: "name",
      header: APPS_COLUMN_NAME,
      primary: true,
      render: (app) => (
        <Link to={`/apps/${app.id}`} className="font-medium underline-offset-4 hover:underline">
          {app.name}
        </Link>
      ),
    },
    {
      key: "key",
      header: APPS_COLUMN_KEY,
      render: (app) => <span className="font-mono">{app.key}</span>,
    },
    { key: "mode", header: APPS_COLUMN_MODE, render: () => APP_MODE_DIRECTORY },
    {
      key: "types",
      header: APPS_COLUMN_TYPES,
      render: (app) => <span className="font-mono">{app.communityTypes.join(", ")}</span>,
    },
    { key: "live", header: APPS_COLUMN_LIVE, render: (app) => app.liveListings },
  ];

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{APPS_INTRO_MESSAGE}</p>
      {state.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {APPS_LOAD_ERROR_MESSAGE}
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
      {state.status === "loaded" && (
        <Panel
          flush
          title={APPS_HEADING}
          actions={
            canManageApps === true ? (
              <Link
                to="/apps/new"
                className="inline-flex items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
              >
                <Plus className="size-4" aria-hidden="true" />
                {APPS_NEW_LABEL}
              </Link>
            ) : undefined
          }
        >
          {state.apps.length === 0 ? (
            <EmptyState message={NO_APPS_MESSAGE} />
          ) : (
            <DataTable
              aria-label={APPS_TABLE_CAPTION}
              columns={columns}
              rows={state.apps}
              rowKey={(app) => app.id}
            />
          )}
        </Panel>
      )}
    </div>
  );
}

export function NewApp() {
  usePageTitle(APP_NEW_HEADING);
  useFocusHeading();
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <p className="m-0 text-sm">
        <Link to="/apps" className="underline-offset-4 hover:underline">
          {APP_BACK_LABEL}
        </Link>
      </p>
      <AppForm />
    </div>
  );
}

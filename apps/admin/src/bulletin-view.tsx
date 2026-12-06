import { Alert, Button, DescriptionList, Panel, StatusBadge } from "@community-hub/ui";
import { useState } from "react";

import { type BulletinDetail, openBulletinPdf } from "./bulletins-api";
import { STATUS_LABELS } from "./bulletins-csv";

export function statusTone(status: BulletinDetail["status"]): "success" | "warning" | "neutral" {
  if (status === "published") {
    return "success";
  }
  return status === "scheduled" ? "warning" : "neutral";
}

export function formatInstant(value: string | null): string {
  if (value === null) {
    return "None";
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "None" : date.toLocaleString();
}

export function BulletinView({
  communitySlug,
  bulletin,
  onBack,
}: {
  communitySlug: string;
  bulletin: BulletinDetail;
  onBack: () => void;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openPdf() {
    setOpening(true);
    setError(null);
    const outcome = await openBulletinPdf(communitySlug, bulletin.id);
    setOpening(false);
    if (outcome.kind !== "ok") {
      setError("The PDF could not be opened. Try again.");
      return;
    }
    window.open(outcome.data.url, "_blank", "noopener,noreferrer");
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button type="button" variant="outline" onClick={onBack}>
          Back to bulletins
        </Button>
      </div>
      <Panel>
        <h2 className="text-lg font-semibold text-foreground m-0">{bulletin.title}</h2>
        <DescriptionList
          items={[
            {
              term: "Status",
              value: (
                <StatusBadge tone={statusTone(bulletin.status)}>
                  {STATUS_LABELS[bulletin.status]}
                </StatusBadge>
              ),
            },
            { term: "Publish date", value: bulletin.publishDate },
            { term: "Scheduled for", value: formatInstant(bulletin.publishAt) },
            { term: "Published at", value: formatInstant(bulletin.publishedAt) },
            { term: "Views", value: String(bulletin.views) },
            { term: "Downloads", value: String(bulletin.downloads) },
            { term: "Author", value: bulletin.author },
          ]}
        />
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {bulletin.kind === "pdf" ? (
          <div>
            <Button type="button" disabled={opening} onClick={() => void openPdf()}>
              Open PDF
            </Button>
          </div>
        ) : (
          // The API sanitises the text before it is saved and again before it is sent.
          <div
            className="prose max-w-none text-foreground"
            dangerouslySetInnerHTML={{ __html: bulletin.html ?? "" }}
          />
        )}
      </Panel>
    </div>
  );
}

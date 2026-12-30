import type { BroadcastDetail } from "@community-hub/contracts/broadcasts";
import { Button, DescriptionList, Panel, StatusBadge } from "@community-hub/ui";
import { useEffect, useRef } from "react";

import {
  formatMoment,
  MESSAGES,
  people,
  audienceText,
  STATUS_LABELS,
  STATUS_TONES,
  STOP_REASONS,
  zoneName,
} from "./broadcasts-api";

// Communication -> Broadcast Messages: one message. Its text is drawn as text, never as markup.

export interface BroadcastViewProps {
  readonly message: BroadcastDetail;
  readonly timeZone: string;
  readonly onBack: () => void;
  readonly onDelete?: () => void;
}

export function BroadcastView({ message, timeZone, onBack, onDelete }: BroadcastViewProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const at = (value: string) => formatMoment(value, timeZone);
  const { counts, status } = message;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          Back to messages
        </Button>
        {onDelete === undefined ? null : (
          <Button type="button" variant="destructive" onClick={onDelete}>
            Delete
          </Button>
        )}
      </div>
      <Panel title="Message" headingRef={headingRef} headingTabIndex={-1}>
        <DescriptionList
          items={[
            { term: "Subject", value: message.subject },
            {
              term: "Status",
              value: <StatusBadge tone={STATUS_TONES[status]}>{STATUS_LABELS[status]}</StatusBadge>,
            },
            ...(message.stopReason !== null
              ? [{ term: "Why it stopped", value: STOP_REASONS[message.stopReason] }]
              : []),
            { term: "Who it was for", value: audienceText(message.audience) },
            { term: "Sent by", value: message.sender },
            { term: "Due", value: at(message.scheduledAt) },
            ...(message.startedAt !== null
              ? [{ term: "Started", value: at(message.startedAt) }]
              : []),
            ...(message.finishedAt !== null
              ? [{ term: "Finished", value: at(message.finishedAt) }]
              : []),
          ]}
        />
        <p className="m-0 text-sm text-muted-foreground">{`Times are in ${zoneName(timeZone)}`}</p>
        <div
          data-testid="broadcast-text"
          className="whitespace-pre-wrap break-words rounded-md border border-border p-3 text-base text-foreground"
        >
          {message.body}
        </div>
      </Panel>
      <Panel title="Who got it">
        {status === "scheduled" ? (
          <p className="m-0 text-sm">The list is made when sending starts.</p>
        ) : (
          <>
            <DescriptionList
              items={[
                { term: "People", value: people(counts.people) },
                { term: "Sent", value: String(counts.sent) },
                { term: "Failed", value: String(counts.failed) },
                { term: "Unsure", value: String(counts.unsure) },
                {
                  term: status === "sending" ? "Not sent yet" : "Not sent",
                  value: String(counts.notSent),
                },
              ]}
            />
            {counts.unsure > 0 ? (
              <p className="m-0 text-sm">
                {"Unsure: "}
                <span>We couldn&apos;t confirm these, and won&apos;t send them again</span>
              </p>
            ) : null}
            <p className="m-0 text-sm text-muted-foreground">{MESSAGES.sentMeans}</p>
          </>
        )}
      </Panel>
    </div>
  );
}

import type { ProjectDetail, ProjectEventView } from "@atelier/spec";
import {
  Activity,
  Bot,
  CheckCircle2,
  FileText,
  Flag,
  GitMerge,
  GitPullRequest,
  type LucideIcon,
  MessageSquare,
  Pause,
  Play,
  Repeat,
  Rocket,
  Signpost,
  Wallet,
} from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  byDay,
  describeEvent,
  historyEvents,
  isMachinery,
  isQuietRun,
  noteLines,
} from "@/lib/projects";
import { cn } from "@/lib/utils";

const ICONS: Record<ProjectEventView["kind"], LucideIcon> = {
  created: Rocket,
  message: MessageSquare,
  brief: FileText,
  approved: CheckCircle2,
  decision: CheckCircle2,
  note: Signpost,
  session_started: Play,
  session_ended: Pause,
  integration: GitMerge,
  attempt: Bot,
  trigger: Repeat,
  attempt_result: Repeat,
  pull_request: GitPullRequest,
  budget: Wallet,
  lifecycle: Activity,
};

/** Folded to a few lines, and says so. */
function EventText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 240 || text.split("\n").length > 4;
  return (
    <>
      <p
        className={cn(
          "whitespace-pre-wrap [overflow-wrap:anywhere]",
          long && !open && "line-clamp-3",
        )}
      >
        {text}
      </p>
      {long ? (
        <Button
          variant="link"
          size="touch"
          className="-ml-4 text-muted-foreground"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </>
  );
}

function Line({
  event,
  sessions,
}: {
  event: ProjectEventView;
  sessions: ProjectDetail["sessions"];
}) {
  const note = event.kind === "note" ? noteLines(event.data) : undefined;
  const Icon =
    note && event.data.note === "progress" ? Flag : ICONS[event.kind];
  const said = note ? undefined : describeEvent(event, sessions);
  return (
    <li className="flex items-start gap-2.5 text-sm">
      <Icon
        aria-hidden="true"
        className={cn(
          "mt-0.5 size-4 shrink-0",
          note ? "text-info" : "text-muted-foreground",
        )}
      />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {note ? (
          <>
            <p className="font-medium">{note.title}</p>
            {note.detail ? <p>{note.detail}</p> : null}
          </>
        ) : said ? (
          <div className="text-muted-foreground">
            <p>
              {said.who} {said.what}
            </p>
            {said.text ? <EventText text={said.text} /> : null}
          </div>
        ) : null}
      </div>
      <time
        dateTime={event.at}
        className="shrink-0 text-xs leading-5 tabular-nums text-muted-foreground"
      >
        {new Date(event.at).toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
        })}
      </time>
    </li>
  );
}

/** What went on, newest first. With `onAll`, only the last lines that aren't
 * machinery. */
export function Timeline({
  project,
  onAll,
}: {
  project: ProjectDetail;
  onAll?: () => void;
}) {
  const [runs, setRuns] = useState(false);
  // Both views can be mounted at once.
  const headingId = useId();
  const all = historyEvents(project.events, runs && !onAll);
  const events = onAll ? all.filter((e) => !isMachinery(e)).slice(-5) : all;
  return (
    <section className="space-y-3" aria-labelledby={headingId}>
      <h2 id={headingId} className="text-lg font-semibold">
        Timeline
      </h2>
      {events.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing yet.</p>
      ) : (
        byDay(events).map(({ day, events }) => (
          <div key={day} className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">{day}</h3>
            <ol className="space-y-3">
              {events.map((event) => (
                <Line
                  key={event.seq}
                  event={event}
                  sessions={project.sessions}
                />
              ))}
            </ol>
          </div>
        ))
      )}
      {onAll ? (
        <Button
          variant="link"
          size="touch"
          className="-ml-4 text-muted-foreground"
          onClick={onAll}
        >
          Whole timeline
        </Button>
      ) : project.events.some(isQuietRun) ? (
        <Button
          variant="ghost"
          size="touch"
          className="-ml-2 px-2 text-muted-foreground"
          aria-pressed={runs}
          onClick={() => setRuns((shown) => !shown)}
        >
          {runs ? "Hide coordinator runs" : "Show coordinator runs"}
        </Button>
      ) : null}
    </section>
  );
}

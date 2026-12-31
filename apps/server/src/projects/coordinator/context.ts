/**
 * What the model reads at a wake: the request, the brief and the events, one
 * block each and byte-identical from a run to the next so the provider can
 * cache them, then a last block with whatever changes.
 */
import { isBetter } from "../integration.ts";
import type { ProjectEvent } from "../project.store.ts";
import type { CoordinatorContext } from "./contract.ts";

export const LIMITS = {
  /** One piece of text. */
  text: 8_000,
  event: 10_000,
  lastReply: 2_000,
  /** One line per round. */
  mission: 12_000,
  /** Everything before the last block. */
  history: 200_000,
  firstEvents: 10,
  sessions: 20,
  waitingOn: 20,
  /** Whole context, the last block included. */
  total: 300_000,
} as const;

/** Events are left out in steps, so the cached prefix doesn't move each wake. */
const OMIT_STEP = 20;

/** Every tag written here and in tools.ts. */
const TAGS =
  "agent_text|brief|checks|event|mission|omitted|plan|refused|request|session|session_report|state|waiting_on_the_person";

/** A `<` that isn't plainly "less than". A word with an odd letter may look
 * like one of the tags. */
const MAYBE_TAG = new RegExp(
  `<(?!=|\\s*\\d|\\s+(?!(?:${TAGS})\\b|[\\w$.-]*[^\\x00-\\x7f])[a-z_$("'])`,
  "giu",
);

/** Text written by others can't open or close a wrapper without a `<`. The
 * others stay: the model takes `i &lt; n` for what the file says. */
const escapeData = (text: string) => text.replace(MAYBE_TAG, "&lt;");

const clip = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;

export const clipStart = (text: string, max: number) =>
  text.length <= max
    ? text
    : `[cut: ${text.length - max} earlier characters]\n${text.slice(-max)}`;

export const wrap = (tag: string, text: string, max: number = LIMITS.text) =>
  `<${tag}>\n${escapeData(clip(text, max)) || "(none)"}\n</${tag}>`;

const attr = (value: string) =>
  escapeData(clip(value, 100)).replaceAll('"', "&quot;");

/** What a person answered to an item: the shape inbox.service stores. */
interface Answered {
  itemId?: string;
  title?: string;
  dismissed?: boolean;
  choice?: string;
  checks?: unknown;
  answer?: {
    kind: string;
    optionId?: string;
    note?: string;
    text?: string;
    comments?: { quote?: string; text: string }[];
    values?: Record<string, string | boolean | string[]>;
  };
  /** Only the answered fields, with only the chosen options. */
  fields?: {
    key: string;
    label: string;
    options?: { value: string; label: string }[];
  }[];
}

/** Splits an answered item into what the person typed or chose, and the words
 * an agent wrote on it. */
function splitAnswer(data: Answered) {
  const { answer, fields } = data;
  const comments = answer?.comments ?? [];
  const typedFields: Record<string, object> = {};
  const agentFields = Object.entries(answer?.values ?? {}).map(
    ([key, value], i) => {
      const name = `field ${i + 1}`;
      const field = fields?.find((f) => f.key === key);
      // Without the field, a string can't be told from an agent's option.
      if (!field) {
        if (typeof value !== "boolean") return { field: name, key, value };
        typedFields[name] = { value };
        return { field: name, key };
      }
      const values = Array.isArray(value) ? value : [value];
      const chose =
        field.options?.filter((o) => values.includes(o.value)) ?? [];
      const typed = values.filter((v) => !chose.some((o) => o.value === v));
      typedFields[name] = {
        ...(chose.length > 0 && { chose_an_option: true }),
        ...(typed.length > 0 && { typed }),
      };
      return {
        field: name,
        key,
        label: field.label,
        ...(chose.length > 0 && { chose }),
      };
    },
  );
  const quotes = comments.flatMap(({ quote }, i) =>
    quote ? [{ comment: i + 1, quote }] : [],
  );
  return {
    person: {
      itemId: data.itemId,
      dismissed: data.dismissed,
      answer: answer && {
        kind: answer.kind,
        optionId: answer.optionId,
        note: answer.note,
        text: answer.text,
        comments: answer.comments?.map(({ text }) => ({ text })),
        fields: answer.values && typedFields,
      },
    },
    agent: {
      title: data.title,
      choice: data.choice,
      checks: data.checks,
      fields: answer?.values && agentFields,
      quotes: quotes.length > 0 ? quotes : undefined,
    },
  };
}

function json(data: unknown, max: number): string {
  const text = JSON.stringify(data, (_key, value) =>
    typeof value === "string" ? clip(value, LIMITS.text) : value,
  );
  return escapeData(clip(text, max));
}

function eventBlock(e: ProjectEvent): string {
  const from = e.actor.kind === "user" ? "person" : e.actor.kind;
  const session = e.taskId ? ` session="${attr(e.taskId)}"` : "";
  // Without an item, the person wrote all of it themselves.
  const split =
    from === "person" && e.data.itemId
      ? splitAnswer(e.data as Answered)
      : undefined;
  // The command a restart cut short, or a silent one, is the agent's too.
  const { cutCommand, runningCommand, asked, ...own } = e.data;
  const agent =
    split?.agent ??
    (cutCommand || runningCommand || asked
      ? { cutCommand, runningCommand, asked }
      : undefined);
  return [
    `<event seq="${e.seq}" kind="${e.kind}" from="${from}"${session} at="${e.at}">`,
    json(split?.person ?? own, LIMITS.event),
    "</event>",
    ...(agent
      ? [
          `<agent_text event="${e.seq}">`,
          json(agent, LIMITS.text),
          "</agent_text>",
        ]
      : []),
  ].join("\n");
}

/** The first events and the latest ones that fit in `room` characters, and
 * what the person wrote since `cursor`, however far back. */
function fitEvents(
  events: ProjectEvent[],
  room: number,
  cursor: number,
): string[] {
  const blocks = events.map(eventBlock);
  if (blocks.reduce((sum, b) => sum + b.length, 0) <= room) return blocks;
  const head = blocks.slice(0, LIMITS.firstEvents);
  let left = room - head.reduce((sum, b) => sum + b.length, 0);
  let from = blocks.length;
  while (from > head.length && (blocks[from - 1]?.length ?? 0) <= left) {
    left -= blocks[--from]?.length ?? 0;
  }
  const omitted = Math.min(
    Math.ceil((from - head.length) / OMIT_STEP) * OMIT_STEP,
    blocks.length - head.length - 1,
  );
  const first = events[head.length]?.seq;
  const last = events[head.length + omitted - 1]?.seq;
  const unread = blocks
    .slice(head.length, head.length + omitted)
    .filter((_, i) => {
      const e = events[head.length + i];
      return e?.actor.kind === "user" && e.seq > cursor;
    });
  return [
    ...head,
    `<omitted>${omitted - unread.length} events, seq ${first} to ${last}, are not shown.</omitted>`,
    ...unread,
    ...blocks.slice(head.length + omitted),
  ];
}

type Mission = NonNullable<CoordinatorContext["mission"]>;

function numbers(
  { better, target }: NonNullable<Mission["measure"]>,
  { best, over, rounds }: Mission,
  sessions: CoordinatorContext["sessions"],
): string[] {
  const goal = target === undefined ? "" : `, target ${target}`;
  if (!over) {
    return [`number to beat: ${best ?? "unknown"}, ${better} is better${goal}`];
  }
  const start = rounds.find((r) => r.number === 0)?.value;
  const missed =
    target !== undefined &&
    (best === undefined || isBetter(better, target, best));
  return [
    `number at the start: ${start ?? "unknown"}, best: ${best ?? "unknown"}, ${better} is better${goal && `${goal} ${missed ? "not reached" : "reached"}`}`,
    // The numbers don't tell: a new measure starts on top of work kept before.
    `work was kept: ${sessions.some((s) => s.integration === "merged") ? "yes" : "no"}`,
  ];
}

function missionBlock(
  mission: Mission,
  { approved, sessions }: CoordinatorContext,
): string {
  const { round, maxAttempts, measure, over, rounds } = mission;
  const now =
    round !== undefined
      ? `round ${round} of ${maxAttempts} is under way`
      : over
        ? "the mission is over: wrap it up"
        : approved
          ? "between two rounds: the next one starts by itself"
          : "no round starts before the brief is approved";
  return wrap(
    "mission",
    [
      now,
      ...(measure
        ? [
            ...numbers(measure, mission, sessions),
            `measured by: ${measure.command}`,
          ]
        : []),
      ...rounds.map(({ number, title, value, outcome, reason }) =>
        [
          `round ${number}: ${outcome ?? "under way"}`,
          ...(value === undefined ? [] : [`measured ${value}`]),
          ...(reason ? [reason] : []),
          // On one line and quoted, so that it can't pass for another round.
          ...(title
            ? [JSON.stringify(clip(title.replace(/\s+/g, " "), 120))]
            : []),
        ].join(", "),
      ),
    ].join("\n"),
    LIMITS.mission,
  );
}

function stateBlock(c: CoordinatorContext): string {
  const money = (usd: number | null, none: string) =>
    usd === null ? none : `$${usd.toFixed(2)}`;
  const older = c.sessions.slice(0, -LIMITS.sessions).filter((s) => s.inPlay);
  const sessions = [
    ...older.slice(-LIMITS.sessions),
    ...c.sessions.slice(-LIMITS.sessions),
  ];
  const hidden = c.sessions.length - sessions.length;
  const lastReview = sessions
    .filter((s) => s.role === "review" && s.lastReply)
    .at(-1);
  // A review says the worst first, the others conclude.
  const cut = (s: (typeof sessions)[number], text: string) =>
    s.role === "review"
      ? clip(text, s === lastReview ? LIMITS.text : LIMITS.lastReply)
      : clipStart(text, c.go ? LIMITS.text : LIMITS.lastReply);
  return [
    "<state>",
    ...(c.go
      ? [
          `your messages in a row that changed nothing in the work: ${c.go.unchanged}, which cost $${c.go.costUsd.toFixed(2)}`,
        ]
      : [
          `phase: ${c.phase}`,
          `brief and checks approved: ${c.approved ? "yes" : "no"}`,
          ...(c.idle
            ? [
                `your starts and messages in a row that moved nothing: ${c.idle.unchanged}, which cost $${c.idle.costUsd.toFixed(2)}`,
              ]
            : []),
        ]),
    `spent: ${money(c.spentUsd, "unknown")}, budget: ${money(c.budgetUsd, "none")}`,
    `events with seq above ${c.cursor} are new since your last run`,
    ...(c.repos ?? []).map((r, i) =>
      escapeData(
        [
          `repo ${r.name}: ${i === 0 ? "the main one, " : ""}in ${r.dir}`,
          `base branch ${r.baseBranch ?? "unknown"}`,
          r.inProject ? "in the project" : "not in the project",
          r.merged ? "work was merged" : "no work merged",
          r.pullRequest ? `pull request ${r.pullRequest}` : "no pull request",
        ].join(", "),
      ),
    ),
    c.mission ? missionBlock(c.mission, c) : "",
    ...(c.go && !c.brief
      ? []
      : [
          wrap("plan", c.plan),
          wrap("checks", c.checks ? JSON.stringify(c.checks) : ""),
        ]),
    hidden > 0 ? `${hidden} older sessions are not shown.` : "",
    ...sessions.map((s) => {
      const integration = s.integration
        ? ` integration="${attr(s.integration)}"`
        : "";
      const repo = s.repo ? ` repo="${attr(s.repo)}"` : "";
      return [
        `<session id="${attr(s.sessionId)}" role="${s.role}"${repo} state="${s.state}"${integration}>`,
        `title: ${escapeData(clip(s.title, 200))}`,
        "its last report:",
        // Cut again: escaped, it can be four times as long.
        cut(s, escapeData(cut(s, s.lastReply))) || "(none)",
        "</session>",
      ].join("\n");
    }),
    wrap(
      "waiting_on_the_person",
      c.waitingOn
        .slice(0, LIMITS.waitingOn)
        .map((title) => `- ${clip(title, 200)}`)
        .join("\n"),
    ),
    "</state>",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface Prompt {
  /** Stable blocks, oldest first. */
  history: string[];
  state: string;
  /** Indexes in `history` to mark for caching. */
  breakpoints: number[];
}

export function buildContext(c: CoordinatorContext): Prompt {
  const intro = [
    wrap("request", c.prompt),
    ...(c.go && !c.brief ? [] : [wrap("brief", c.brief)]),
  ];
  const state = clip(stateBlock(c), LIMITS.total - LIMITS.history);
  const room = LIMITS.history - intro.reduce((sum, b) => sum + b.length, 0);
  const history = [...intro, ...fitEvents(c.events, room, c.cursor)];
  // Where the last run's cache ends: the provider only looks ~20 blocks back.
  const seen = Math.max(
    ...history.map((block, i) => {
      const seq = /^<event seq="(\d+)"/.exec(block)?.[1];
      return seq !== undefined && Number(seq) <= c.cursor ? i : -1;
    }),
  );
  const breakpoints = [...new Set([seen, history.length - 1])].filter(
    (i) => i >= 0,
  );
  return { history, state, breakpoints };
}

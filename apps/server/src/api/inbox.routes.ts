/**
 * `/api/inbox`: what waits on a person. An item the caller can't reach reads
 * as unknown. Answering and claiming need a browser session, as does dismissing
 * once a quick task's brief is approved.
 */
import { AnswerInboxItemSchema } from "@atelier/spec";
import { Elysia, sse, t } from "elysia";
import type { Hint, InboxItem } from "../projects/index.ts";
import { NotFoundError } from "../shared/errors.ts";
import { browserSession, createAuthPlugin } from "./auth.plugin.ts";
import type { ServerContainer } from "./container.ts";
import { canAccessRow } from "./project-access.ts";

/** Below the 30 s after which Bun drops a silent connection. */
const PING_MS = 20_000;

export function createInboxRoutes(
  container: Pick<ServerContainer, "control" | "projects">,
) {
  const { control } = container;

  /** The project's or session's owner and org decide, never who claimed. */
  function canAccessItem(userId: string, item: InboxItem): boolean {
    const { inbox } = container.projects;
    return canAccessRow(control, userId, inbox.origin(item));
  }

  function requireItem(userId: string, id: string): InboxItem {
    const item = container.projects.inbox.get(id);
    if (!item || !canAccessItem(userId, item)) {
      throw new NotFoundError("InboxItem", id);
    }
    return item;
  }

  return new Elysia({ prefix: "/api/inbox" })
    .use(createAuthPlugin(control))
    .get(
      "/",
      ({ user, query }) => {
        const { inbox } = container.projects;
        return inbox
          .open(query.scope === "org" ? {} : { ownerId: user.id })
          .filter((item) => canAccessItem(user.id, item))
          .map((item) => inbox.view(item));
      },
      {
        query: t.Object({
          scope: t.Optional(t.Union([t.Literal("mine"), t.Literal("org")])),
        }),
      },
    )
    .get("/events", async function* ({ user, request }) {
      const queue: Hint[] = [];
      let notify = () => {};
      const off = container.projects.hints.on((hint) => {
        if (!canAccessRow(control, user.id, hint)) return;
        queue.push(hint);
        notify();
      });
      const onAbort = () => notify();
      request.signal.addEventListener("abort", onAbort);
      try {
        // The first event also sends the response headers.
        yield sse({ event: "ping", data: "" });
        while (!request.signal.aborted) {
          if (queue.length === 0) {
            const woken = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(false), PING_MS);
              notify = () => {
                clearTimeout(timer);
                resolve(true);
              };
            });
            if (!woken) yield sse({ event: "ping", data: "" });
          }
          for (const { resource, id } of queue.splice(0)) {
            yield sse({ event: "change", data: { resource, id } });
          }
        }
      } finally {
        off();
        request.signal.removeEventListener("abort", onAbort);
      }
    })
    .get("/:id", ({ user, params }) =>
      container.projects.inbox.view(requireItem(user.id, params.id)),
    )
    .post(
      "/:id/answer",
      async ({ params, body, request, cookie, set }) => {
        const user = await browserSession(
          control,
          request,
          cookie.sandbox_token?.value,
        );
        const item = requireItem(user.id, params.id);
        container.projects.inbox.answer(item, body, user.id);
        set.status = 204;
      },
      { body: AnswerInboxItemSchema },
    )
    .post("/:id/claim", async ({ params, request, cookie }) => {
      const user = await browserSession(
        control,
        request,
        cookie.sandbox_token?.value,
      );
      const { inbox } = container.projects;
      return inbox.view(inbox.claim(requireItem(user.id, params.id), user.id));
    })
    .post("/:id/dismiss", async ({ user, params, request, cookie, set }) => {
      const item = requireItem(user.id, params.id);
      const { projects, inbox } = container.projects;
      const project = item.projectId ? projects.get(item.projectId) : undefined;
      // A dismissed plan or question answers it, and Done can start the planned
      // project: a person's to say, like approving. A planned one takes any
      // dismissal as their word.
      if (
        item.kind === "review" ||
        project?.mode === "coordinated" ||
        (project?.mode === "solo" && project.approvedAt)
      ) {
        await browserSession(control, request, cookie.sandbox_token?.value);
      }
      inbox.dismiss(item, user.id);
      set.status = 204;
    });
}

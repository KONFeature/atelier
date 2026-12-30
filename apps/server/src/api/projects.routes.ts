/**
 * `/api/projects`. A project the caller can't reach reads as unknown. Changing
 * settings needs a browser session, and so does speaking to a coordinated one.
 */
import {
  CreateProjectSchema,
  type ProjectCapabilities,
  ProjectMessageSchema,
  UpdateProjectSchema,
} from "@atelier/spec";
import { Elysia, t } from "elysia";
import type { Project } from "../projects/index.ts";
import { NotFoundError } from "../shared/errors.ts";
import { config } from "../shared/lib/config.ts";
import { resolveOrgId } from "./app/sandbox-ops.ts";
import { browserSession, createAuthPlugin } from "./auth.plugin.ts";
import type { ServerContainer } from "./container.ts";
import { canAccessRow } from "./project-access.ts";

export function createProjectsRoutes(
  container: Pick<ServerContainer, "control" | "projects">,
) {
  const { control } = container;

  function requireProject(userId: string, id: string): Project {
    const project = container.projects.projects.get(id);
    if (!project || !canAccessRow(control, userId, project)) {
      throw new NotFoundError("Project", id);
    }
    return project;
  }

  return (
    new Elysia({ prefix: "/api/projects" })
      // The auth plugin runs once the body is parsed, and a launch can be 40 MB.
      .onRequest(async ({ request }) => {
        if (request.method !== "POST") return;
        if (!/^\/api\/projects\/?$/.test(new URL(request.url).pathname)) return;
        const cookies = new Bun.CookieMap(request.headers.get("cookie") ?? "");
        const authorization = request.headers.get("authorization") ?? "";
        await control.authService.resolveToken(
          cookies.get("sandbox_token") ||
            /^bearer\s+(.+)$/i.exec(authorization)?.[1],
        );
      })
      .use(createAuthPlugin(control))
      .get(
        "/",
        ({ user, query }) => {
          const { projects } = container.projects;
          return projects
            .list(query.scope === "org" ? {} : { ownerId: user.id })
            .filter((project) => canAccessRow(control, user.id, project))
            .map((project) => projects.summary(project));
        },
        {
          query: t.Object({
            scope: t.Optional(t.Union([t.Literal("mine"), t.Literal("org")])),
          }),
        },
      )
      .get(
        "/capabilities",
        (): ProjectCapabilities => ({
          coordinated: container.projects.projects.canCoordinate,
          push: true,
          sandboxDomain: config.domain.baseDomain,
        }),
      )
      .post(
        "/",
        ({ user, body, set }) => {
          const { projects } = container.projects;
          const project = projects.launch(body, {
            ownerId: user.id,
            orgId: resolveOrgId(control, user.id, body.orgId) ?? "",
          });
          set.status = 201;
          return projects.summary(project);
        },
        { body: CreateProjectSchema },
      )
      .get("/:id", ({ user, params }) =>
        container.projects.projects.detail(requireProject(user.id, params.id)),
      )
      .patch(
        "/:id",
        async ({ params, body, request, cookie }) => {
          const { projects } = container.projects;
          const user = await browserSession(
            control,
            request,
            cookie.sandbox_token?.value,
          );
          projects.update(requireProject(user.id, params.id), body, user.id);
          return projects.detail(requireProject(user.id, params.id));
        },
        { body: UpdateProjectSchema },
      )
      .post(
        "/:id/messages",
        async ({ user, params, body, set, request, cookie }) => {
          const project = requireProject(user.id, params.id);
          // A coordinator takes these as a person's own words.
          if (
            project.mode === "coordinated" ||
            container.projects.projects.canCoordinate
          ) {
            await browserSession(control, request, cookie.sandbox_token?.value);
          }
          container.projects.projects.message(project, body, user.id);
          set.status = 204;
        },
        { body: ProjectMessageSchema },
      )
      .post("/:id/stop", async ({ user, params, set }) => {
        const project = requireProject(user.id, params.id);
        await container.projects.projects.stop(project, user.id);
        set.status = 204;
      })
      .post("/:id/promote", async ({ params, request, cookie }) => {
        const user = await browserSession(
          control,
          request,
          cookie.sandbox_token?.value,
        );
        const { projects } = container.projects;
        await projects.promote(requireProject(user.id, params.id), user.id);
        return projects.detail(requireProject(user.id, params.id));
      })
      .delete("/:id", async ({ user, params, set }) => {
        const project = requireProject(user.id, params.id);
        await container.projects.projects.delete(project, user.id);
        set.status = 204;
      })
  );
}

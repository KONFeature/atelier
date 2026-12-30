/**
 * Who gets what on `/api/projects` and `/api/inbox`, through the real app,
 * auth and access rule, over fake sessions and sandboxes.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Elysia } from "elysia";
import type { ControlContainer } from "../control/index.ts";
import type { ProjectsContainer } from "../projects/index.ts";
import type { createHarness } from "../projects/projects.test-support.ts";
import type { ServerContainer } from "./container.ts";

process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_DEFAULT_ORG = "projects-routes-admins";
process.env.ATELIER_GITHUB_CLIENT_ID = "client-id";
process.env.ATELIER_GITHUB_CLIENT_SECRET = "client-secret";

type Who =
  | "owner"
  | "member"
  | "exmember"
  | "stranger"
  | "admin"
  | "bot"
  | "ownerKey"
  | "ownerKeyInCookie";

let control: ControlContainer;
let harness: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let app: Elysia;
let base: string;
let teamId: string;
let botId: string;
const credentials = {} as Record<Who, Record<string, string>>;

beforeAll(async () => {
  const { useTestDatabase } = await import("../runtime/test-database.ts");
  useTestDatabase();
  const { createControlContainer, signJwt } = await import(
    "../control/index.ts"
  );
  const support = await import("../projects/projects.test-support.ts");
  base = (await import("../shared/lib/config.ts")).dashboardUrl;
  const origin = new URL(base).origin;
  control = createControlContainer();
  const { orgMemberService, organizationService } = control;
  const person = async (
    id: "owner" | "member" | "exmember" | "stranger" | "admin",
  ) => {
    control.userService.upsertFromLogin(id, id, `${id}@x.test`, "", "gho_x");
    const jwt = await signJwt({
      id,
      username: id,
      avatarUrl: "",
      email: `${id}@x.test`,
    });
    credentials[id] = { cookie: `sandbox_token=${jwt}`, origin };
  };
  await person("admin");
  control.defaultOrg.joinDefaultOrg("admin");
  teamId = organizationService.create("Team", "projects-team").id;
  for (const id of ["owner", "member", "exmember"] as const) {
    await person(id);
    orgMemberService.addMember(teamId, id, "member");
  }
  orgMemberService.removeUnchecked(teamId, "exmember");
  await person("stranger");
  const other = organizationService.create("Other", "projects-other");
  orgMemberService.addMember(other.id, "stranger", "owner");
  const bot = control.serviceAccountService.create({
    name: "projects-bot",
    orgId: teamId,
  });
  botId = bot.id;
  const botKey = control.serviceAccountService.createKey(bot.id, {
    name: "full",
    scope: "full",
  }).rawKey;
  const ownerKey = control.apiKeyService.create("owner", "key").rawKey;
  credentials.bot = { authorization: `Bearer ${botKey}` };
  credentials.ownerKey = { authorization: `Bearer ${ownerKey}` };
  credentials.ownerKeyInCookie = {
    cookie: `sandbox_token=${ownerKey}`,
    origin,
  };

  harness = support.createHarness({
    inOrg: (orgId, userId) =>
      orgMemberService.getMembership(orgId, userId) !== undefined,
    userName: (id) => control.userService.getById(id)?.username ?? id,
  });
  server = harness.boot();
  const { createApp } = await import("./index.ts");
  app = createApp({
    control,
    projects: server,
    push: {},
    runtime: {},
    sandboxOps: {},
    toolboxOps: {},
    images: {},
    jobs: {},
    idle: {},
    sessions: {},
    terminal: {},
    tasks: {},
    dispatch: {},
    agent: {},
  } as unknown as ServerContainer) as unknown as Elysia;
});

function call(
  who: Who | undefined,
  method: string,
  path: string,
  body?: unknown,
) {
  return app.handle(
    new Request(`${base}${path}`, {
      method,
      headers: {
        ...(who && credentials[who]),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

/** A project whose session waits on a question. */
async function seed(ownerId = "owner") {
  const { id } = server.projects.launch(
    { prompt: "Do it", autonomy: "medium" },
    { ownerId, orgId: teamId },
  );
  await server.supervisor.settled();
  const taskId = harness.tasks.started.at(-1)?.taskId ?? "";
  harness.tasks.ask(taskId, `q_${id}`);
  await server.supervisor.settled();
  return { id, itemId: `itm_q_${id}`, taskId };
}

let seeded: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  seeded = await seed();
});

const answer = {
  revision: 1,
  answer: { kind: "fields", values: { pick: "a" } },
};

/** Every route about one row; `session` ones refuse API keys. */
const ROUTES: {
  method: string;
  path: string;
  body?: unknown;
  ok: number;
  session?: boolean;
}[] = [
  { method: "GET", path: "/api/projects/:id", ok: 200 },
  {
    method: "PATCH",
    path: "/api/projects/:id",
    body: { title: "New" },
    ok: 200,
    session: true,
  },
  {
    method: "POST",
    path: "/api/projects/:id/messages",
    body: { text: "hi" },
    ok: 204,
  },
  { method: "POST", path: "/api/projects/:id/stop", ok: 204 },
  { method: "DELETE", path: "/api/projects/:id", ok: 204 },
  { method: "GET", path: "/api/inbox/:item", ok: 200 },
  {
    method: "POST",
    path: "/api/inbox/:item/answer",
    body: answer,
    ok: 204,
    session: true,
  },
  { method: "POST", path: "/api/inbox/:item/claim", ok: 200, session: true },
  { method: "POST", path: "/api/inbox/:item/dismiss", ok: 204 },
];

describe("access to one row", () => {
  for (const { method, path, body, ok, session } of ROUTES) {
    const at = (row: { id: string; itemId: string }) =>
      path.replace(":id", row.id).replace(":item", row.itemId);

    test.each(["owner", "member"] as const)(
      `${method} ${path}: %s passes`,
      async (who) => {
        expect((await call(who, method, at(seeded), body)).status).toBe(ok);
      },
    );

    test.each(["exmember", "stranger", "admin", "bot"] as const)(
      `${method} ${path}: %s is told it doesn't exist`,
      async (who) => {
        const denied = await call(who, method, at(seeded), body);
        // A service account only has a key: refused before any lookup.
        expect(denied.status).toBe(who === "bot" && session ? 403 : 404);
        const nothing = { id: "nope", itemId: "nope" };
        const unknown = await call(who, method, at(nothing), body);
        const text = (await denied.text())
          .replaceAll(seeded.id, "nope")
          .replaceAll("itm_q_nope", "nope");
        expect(text).toBe(await unknown.text());
        expect(server.projects.get(seeded.id)?.title).toBe("Do it");
        expect(server.inbox.get(seeded.itemId)?.status).toBe("open");
      },
    );

    test(`${method} ${path}: an admin reaches a service account's`, async () => {
      const row = await seed(botId);
      expect((await call("admin", method, at(row), body)).status).toBe(ok);
    });

    test(`${method} ${path}: nobody without credentials`, async () => {
      expect((await call(undefined, method, at(seeded), body)).status).toBe(
        401,
      );
    });

    test(`${method} ${path}: the owner's API key ${session ? "is refused" : "passes"}`, async () => {
      const { status } = await call("ownerKey", method, at(seeded), body);
      expect(status).toBe(session ? 403 : ok);
      if (!session) return;
      const smuggled = await call("ownerKeyInCookie", method, at(seeded), body);
      expect(smuggled.status).toBe(401);
    });
  }
});

test("an API key can't dismiss a plan or a question", async () => {
  const { InboxStore } = await import("../projects/inbox.store.ts");
  const item = server.inbox.get(seeded.itemId);
  if (!item) throw new Error("no item");
  new InboxStore().put({
    ...item,
    id: "itm_review",
    kind: "review",
    dedupeKey: "review:seeded",
  });
  const path = "/api/inbox/itm_review/dismiss";
  expect((await call("ownerKey", "POST", path)).status).toBe(403);
  expect(server.inbox.get("itm_review")?.status).toBe("open");
  expect((await call("owner", "POST", path)).status).toBe(204);
});

test("an API key can't dismiss anything of a planned project", async () => {
  const { ProjectStore } = await import("../projects/project.store.ts");
  new ProjectStore().update(seeded.id, { mode: "coordinated" });
  const path = `/api/inbox/${seeded.itemId}/dismiss`;
  expect((await call("ownerKey", "POST", path)).status).toBe(403);
  expect(server.inbox.get(seeded.itemId)?.status).toBe("open");
  expect((await call("owner", "POST", path)).status).toBe(204);
});

test("only a browser session launches on high", async () => {
  const launch = (who: Who, autonomy: string) =>
    call(who, "POST", "/api/projects", { prompt: "Do it", autonomy });
  expect((await launch("ownerKey", "high")).status).toBe(403);
  expect((await launch("ownerKey", "medium")).status).toBe(201);
  expect((await launch("owner", "high")).status).toBe(201);
});

test("once a quick task's brief is approved, an API key can't dismiss", async () => {
  const { ProjectStore } = await import("../projects/project.store.ts");
  new ProjectStore().update(seeded.id, {
    approvedAt: new Date().toISOString(),
  });
  const path = `/api/inbox/${seeded.itemId}/dismiss`;
  expect((await call("ownerKey", "POST", path)).status).toBe(403);
  expect(server.inbox.get(seeded.itemId)?.status).toBe("open");
  expect((await call("owner", "POST", path)).status).toBe(204);
});

test("who claimed an item loses it with their membership", async () => {
  const item = `/api/inbox/${seeded.itemId}`;
  expect((await call("member", "POST", `${item}/claim`)).status).toBe(200);
  control.orgMemberService.removeUnchecked(teamId, "member");
  const heard: string[] = [];
  const off = server.hints.on((hint) => heard.push(hint.ownerId));
  try {
    const routes = ROUTES.filter((r) => r.path.startsWith("/api/inbox"));
    for (const { method, path, body } of routes) {
      const at = path.replace(":item", seeded.itemId);
      expect((await call("member", method, at, body)).status).toBe(404);
    }
    const list = await call("member", "GET", "/api/inbox");
    expect(await list.json()).toEqual([]);
    expect((await call("owner", "POST", `${item}/dismiss`)).status).toBe(204);
    // The feed filters on this: the project's owner, not the claimer.
    expect(heard).toEqual(["owner"]);
  } finally {
    off();
    control.orgMemberService.addMember(teamId, "member", "member");
  }
});

describe("lists", () => {
  const ids = async (who: Who, path: string) => {
    const response = await call(who, "GET", path);
    expect(response.status).toBe(200);
    return ((await response.json()) as { id: string }[]).map((r) => r.id);
  };

  test("mine and the org's, within what the caller can reach", async () => {
    const bots = await seed(botId);
    for (const [resource, own, bot] of [
      ["projects", seeded.id, bots.id],
      ["inbox", seeded.itemId, bots.itemId],
    ] as const) {
      const mine = `/api/${resource}?scope=mine`;
      const org = `/api/${resource}?scope=org`;
      expect(await ids("owner", mine)).toContain(own);
      expect(await ids("owner", mine)).not.toContain(bot);
      expect(await ids("member", mine)).not.toContain(own);
      expect((await ids("member", org)).slice(0, 2)).toEqual([bot, own]);
      for (const who of ["exmember", "stranger"] as const) {
        expect(await ids(who, org)).toEqual([]);
      }
      expect(await ids("bot", org)).not.toContain(own);
      expect(await ids("bot", org)).toContain(bot);
      expect(await ids("admin", org)).not.toContain(own);
    }
  });
});

describe("POST /api/projects", () => {
  const launch = (who: Who, body: object) =>
    call(who, "POST", "/api/projects", {
      prompt: "Fix it",
      autonomy: "medium",
      ...body,
    });

  test("creates in an org of the caller's", async () => {
    const response = await launch("owner", { orgId: teamId });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      title: "Fix it",
      orgId: teamId,
      ownerName: "owner",
      mode: "solo",
    });
  });

  test.each(["exmember", "stranger", "admin"] as const)(
    "%s can't create in it",
    async (who) => {
      expect((await launch(who, { orgId: teamId })).status).toBe(403);
    },
  );

  test.each(["", "/"])(
    "without credentials the body isn't read (%j)",
    async (slash) => {
      for (const authorization of ["", "Bearer nope"]) {
        const request = new Request(`${base}/api/projects${slash}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization },
          body: "{bad",
        });
        expect((await app.handle(request)).status).toBe(401);
        expect(request.bodyUsed).toBe(false);
      }
    },
  );

  test("low without a model launches one session", async () => {
    const response = await launch("owner", { autonomy: "low" });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      mode: "solo",
      autonomy: "low",
    });
  });
});

test("an API key can't speak for a person in a coordinated project", async () => {
  const { ProjectStore } = await import("../projects/project.store.ts");
  new ProjectStore().update(seeded.id, { mode: "coordinated" });
  const path = `/api/projects/${seeded.id}/messages`;
  for (const [body, ok] of [
    // This server has no coordinator model.
    [{ text: "hi" }, 409],
    [{ text: "hi", taskId: seeded.taskId }, 204],
  ] as const) {
    const statusFor = async (who: Who) =>
      (await call(who, "POST", path, body)).status;
    expect(await statusFor("ownerKey")).toBe(403);
    expect(await statusFor("ownerKeyInCookie")).toBe(401);
    expect(await statusFor("owner")).toBe(ok);
  }
});

test("nor in a quick task, once it has a coordinator", async () => {
  const { ProjectStore } = await import("../projects/project.store.ts");
  new ProjectStore().update(seeded.id, { mode: "solo" });
  const withModel = { configurable: true, get: () => true };
  Object.defineProperty(server.projects, "canCoordinate", withModel);
  const body = { text: "hi", taskId: seeded.taskId };
  const path = `/api/projects/${seeded.id}/messages`;
  const statusFor = async (who: Who) =>
    (await call(who, "POST", path, body)).status;
  expect(await statusFor("ownerKey")).toBe(403);
  expect(await statusFor("owner")).toBe(204);
  Reflect.deleteProperty(server.projects, "canCoordinate");
  expect(await statusFor("ownerKey")).toBe(204);
});

describe("answers", () => {
  test("the second of two people gets a 409", async () => {
    const path = `/api/inbox/${seeded.itemId}/answer`;
    const statuses = await Promise.all(
      (["owner", "member"] as const).map(
        async (who) => (await call(who, "POST", path, answer)).status,
      ),
    );
    expect(statuses.sort()).toEqual([204, 409]);
  });

  test("a stale revision is a 409", async () => {
    const path = `/api/inbox/${seeded.itemId}/answer`;
    const stale = await call("owner", "POST", path, { ...answer, revision: 2 });
    expect(stale.status).toBe(409);
  });

  test("an owner who left can still read, but nothing runs for them", async () => {
    control.orgMemberService.removeUnchecked(teamId, "owner");
    try {
      const project = `/api/projects/${seeded.id}`;
      expect((await call("owner", "GET", project)).status).toBe(200);
      const statuses = await Promise.all([
        call("member", "POST", `${project}/messages`, { text: "hi" }),
        call("member", "POST", `/api/inbox/${seeded.itemId}/answer`, answer),
      ]);
      expect(statuses.map((r) => r.status)).toEqual([409, 409]);
    } finally {
      control.orgMemberService.addMember(teamId, "owner", "member");
    }
  });

  test("a message can't name another project's session", async () => {
    const other = await seed();
    const response = await call(
      "owner",
      "POST",
      `/api/projects/${seeded.id}/messages`,
      { text: "hi", taskId: other.taskId },
    );
    expect(response.status).toBe(404);
  });
});

describe("GET /api/inbox/events", () => {
  async function listen(who: Who) {
    const response = await call(who, "GET", "/api/inbox/events");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("no body");
    const decoder = new TextDecoder();
    const next = async () => {
      const { value } = await reader.read();
      return typeof value === "string" ? value : decoder.decode(value);
    };
    await next();
    return { next, close: () => reader.cancel() };
  }

  test("a caller only hears about rows they can reach", async () => {
    const [member, stranger] = await Promise.all([
      listen("member"),
      listen("stranger"),
    ]);
    const own = server.projects.launch(
      { prompt: "x", autonomy: "medium" },
      { ownerId: "owner", orgId: teamId },
    );
    const theirs = server.projects.launch(
      { prompt: "x", autonomy: "medium" },
      { ownerId: "stranger", orgId: "" },
    );
    const heard = await member.next();
    expect(heard).toContain("event: change");
    expect(heard).toContain(
      JSON.stringify({ resource: "projects", id: own.id }),
    );
    expect(await stranger.next()).toContain(theirs.id);
    await Promise.all([member.close(), stranger.close()]);
  });
});

/**
 * `/api/push/*`. Registering or removing a device needs a browser session: a
 * token must not be able to point someone's notifications elsewhere.
 */
import { PushSubscriptionSchema } from "@atelier/spec";
import { Elysia, t } from "elysia";
import type { PushService } from "../projects/push/push.service.ts";
import { browserSession, createAuthPlugin } from "./auth.plugin.ts";
import type { ServerContainer } from "./container.ts";

export function createPushRoutes(
  container: Pick<ServerContainer, "control"> & { push: PushService },
) {
  const { control, push } = container;

  return new Elysia({ prefix: "/api/push" })
    .use(createAuthPlugin(control))
    .get("/key", async () => ({ publicKey: await push.publicKey() }))
    .post(
      "/subscriptions",
      async ({ body, request, cookie, set }) => {
        const token = cookie.sandbox_token?.value;
        const { id } = await browserSession(control, request, token);
        await push.subscribe(id, body);
        set.status = 204;
      },
      { body: PushSubscriptionSchema },
    )
    .delete(
      "/subscriptions",
      async ({ body, request, cookie, set }) => {
        const token = cookie.sandbox_token?.value;
        const { id } = await browserSession(control, request, token);
        push.unsubscribe(id, body.endpoint);
        set.status = 204;
      },
      { body: t.Object({ endpoint: t.String({ maxLength: 2_000 }) }) },
    );
}

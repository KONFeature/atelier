import { expect, test } from "bun:test";

const source = await Bun.file(
  new URL("../../public/sw.js", import.meta.url),
).text();

type Handler = (event: Record<string, unknown>) => void;

/** Run the worker against a fake global. */
function load(windows: unknown[] = []) {
  const handlers = new Map<string, Handler>();
  const opened: string[] = [];
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const self = {
    location: { origin: "https://console.dev" },
    addEventListener: (type: string, handler: Handler) =>
      handlers.set(type, handler),
    registration: {
      showNotification: (title: string, options: Record<string, unknown>) =>
        shown.push({ title, options }),
    },
    clients: {
      matchAll: async () => windows,
      openWindow: (url: string) => opened.push(url),
    },
  };
  new Function("self", source)(self);
  const fire = async (type: string, event: Record<string, unknown>) => {
    let done: unknown;
    handlers.get(type)?.({
      ...event,
      waitUntil: (work: unknown) => {
        done = work;
      },
    });
    await done;
  };
  const click = (path: unknown) =>
    fire("notificationclick", {
      notification: { close: () => {}, data: { path } },
    });
  return { handlers, opened, shown, fire, click };
}

test("never handles a request", () => {
  expect([...load().handlers.keys()]).toEqual([
    "install",
    "push",
    "notificationclick",
  ]);
});

test("a click only opens the console's own pages", async () => {
  const { opened, click } = load();
  await click("/inbox/itm_1");
  await click("https://evil.dev/x");
  await click("//evil.dev/x");
  await click("javascript:alert(1)");
  await click(undefined);
  const home = "https://console.dev/";
  expect(opened).toEqual([`${home}inbox/itm_1`, home, home, home, home]);
});

test("an open window navigates itself instead of reloading", async () => {
  const messages: unknown[] = [];
  const { opened, click } = load([
    { postMessage: (m: unknown) => messages.push(m), focus: () => {} },
  ]);
  await click("/inbox/itm_1");
  expect(messages).toEqual([{ type: "open", path: "/inbox/itm_1" }]);
  expect(opened).toEqual([]);
});

test("a push that can't be read still shows something", async () => {
  const { shown, fire } = load();
  await fire("push", {
    data: {
      json: () => {
        throw new SyntaxError();
      },
    },
  });
  expect(shown[0]?.title).toBe("Atelier");
});

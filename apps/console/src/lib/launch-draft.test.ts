import { afterEach, expect, test } from "bun:test";
import {
  clearLaunchDraft,
  fillLaunchDraft,
  loadDraftFiles,
  loadLaunchDraft,
  saveDraftFiles,
  saveLaunchDraft,
  startRepo,
} from "./launch-draft.ts";

const stored = new Map<string, string>();
globalThis.localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
} as unknown as Storage;

const saved = new Map<string, unknown>();
const store = {
  get: (key: string) => ({ result: saved.get(key) }),
  put: (value: unknown, key: string) => ({ result: saved.set(key, value) }),
  clear: () => ({ result: saved.clear() }),
};
globalThis.indexedDB = {
  open() {
    const open = {
      onsuccess: () => {},
      result: {
        transaction() {
          const tx = { oncomplete: () => {}, objectStore: () => store };
          setTimeout(() => tx.oncomplete());
          return tx;
        },
        close() {},
      },
    };
    setTimeout(() => open.onsuccess());
    return open;
  },
} as unknown as IDBFactory;

afterEach(() => {
  stored.clear();
  saved.clear();
});

test("a draft is only given back to the person who wrote it", () => {
  saveLaunchDraft({ userId: "sam", prompt: "secret", budget: "" });
  expect(loadLaunchDraft("sam").prompt).toBe("secret");
  expect(loadLaunchDraft("maria")).toEqual({
    userId: "maria",
    prompt: "",
    budget: "",
  });
});

test("starting again replaces other text only when told to", async () => {
  const again = { userId: "sam", prompt: "failed task", budget: "" };
  saveLaunchDraft({ userId: "sam", prompt: "half typed", budget: "" });
  expect(await fillLaunchDraft(again)).toBe(false);
  expect(loadLaunchDraft("sam").prompt).toBe("half typed");
  expect(await fillLaunchDraft(again, true)).toBe(true);
  expect(loadLaunchDraft("sam").prompt).toBe("failed task");
});

test("starting again asks about saved files, then removes them", async () => {
  const again = { userId: "sam", prompt: "failed task", budget: "" };
  await saveDraftFiles("sam", [new File(["x"], "notes.txt")]);
  expect(await fillLaunchDraft(again)).toBe(false);
  expect(await loadDraftFiles("sam")).toHaveLength(1);
  expect(await fillLaunchDraft(again, true)).toBe(true);
  expect(await loadDraftFiles("sam")).toEqual([]);
});

test("starting again keeps the branch the project was launched on", () => {
  const url = "https://github.com/a/b.git";
  const listed = [
    {
      owner: "a",
      name: "b",
      fullName: "a/b",
      cloneUrl: url,
      defaultBranch: "dev",
    },
  ];
  expect(startRepo(url, "main", listed).branch).toBe("main");
  expect(startRepo(url, "dev", listed).branch).toBeUndefined();
  expect(startRepo(url, "main", []).branch).toBe("main");
  const unknown = startRepo(url, undefined, []);
  expect(unknown.branch).toBeUndefined();
  expect(unknown.repo?.defaultBranch).toBeUndefined();
});

test("signing out leaves nothing", async () => {
  saveLaunchDraft({ userId: "sam", prompt: "secret", budget: "" });
  await clearLaunchDraft();
  expect(stored.size).toBe(0);
});

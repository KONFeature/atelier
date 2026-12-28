import { afterEach, expect, test } from "bun:test";
import {
  clearLaunchDraft,
  loadLaunchDraft,
  saveLaunchDraft,
} from "./launch-draft.ts";

const stored = new Map<string, string>();
globalThis.localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
} as unknown as Storage;

afterEach(() => stored.clear());

test("a draft is only given back to the person who wrote it", () => {
  saveLaunchDraft({ userId: "sam", prompt: "secret", budget: "" });
  expect(loadLaunchDraft("sam").prompt).toBe("secret");
  expect(loadLaunchDraft("maria")).toEqual({
    userId: "maria",
    prompt: "",
    budget: "",
  });
});

test("signing out leaves nothing", async () => {
  saveLaunchDraft({ userId: "sam", prompt: "secret", budget: "" });
  await clearLaunchDraft();
  expect(stored.size).toBe(0);
});

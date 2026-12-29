import { expect, test } from "bun:test";
import type { InboxItemView } from "@atelier/spec";
import {
  clearInboxDraft,
  getInboxDrafts,
  updateInboxDraft,
  withUnsent,
} from "./inbox-drafts.ts";

const item = (id: string, minute: number): InboxItemView => ({
  id,
  kind: "question",
  status: "open",
  revision: 1,
  title: id,
  body: "",
  details: {
    fields: [
      {
        key: "pick",
        label: "Pick",
        type: "select",
        options: [{ value: "1", label: "One" }],
      },
      { key: "note", label: "Note", type: "text" },
    ],
  },
  ownerId: "u1",
  ownerName: "sam",
  orgId: "o1",
  createdAt: `2026-01-01T00:0${minute}:00.000Z`,
  updatedAt: `2026-01-01T00:0${minute}:00.000Z`,
});
const [a, b, c] = [item("a", 3), item("b", 2), item("c", 1)];

test("an item that closed keeps its place until its text is discarded", () => {
  updateInboxDraft(b, { values: { note: "half a sentence" } });
  const rows = withUnsent([a, c], getInboxDrafts().values());
  expect(rows.map(({ id, status }) => [id, status])).toEqual([
    ["a", "open"],
    ["b", "resolved"],
    ["c", "open"],
  ]);
  // Claimed by someone else: it left this list, but isn't closed.
  expect(withUnsent([a, c], getInboxDrafts().values(), [b])[1]).toBe(b);

  clearInboxDraft("b");
  expect(withUnsent([a, c], getInboxDrafts().values())).toEqual([a, c]);
});

test("an answer typed beside the options is unsent text", () => {
  updateInboxDraft(b, { values: { pick: "neither" } });
  expect(withUnsent([a, c], getInboxDrafts().values())).toHaveLength(3);
  clearInboxDraft("b");
});

test("a picked option alone doesn't keep a closed item", () => {
  updateInboxDraft(b, { values: { pick: "1" }, text: " " });
  expect(withUnsent([a, c], getInboxDrafts().values())).toEqual([a, c]);
  clearInboxDraft("b");
});

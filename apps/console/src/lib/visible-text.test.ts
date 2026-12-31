import { describe, expect, test } from "bun:test";
import { markHidden, showHidden } from "./visible-text.ts";

const shown = (command: string) =>
  showHidden(command)
    .map(({ text, mark }) => (mark ? `[${text}]` : text))
    .join("");

test("markHidden names them in a document and keeps its layout", () => {
  expect(markHidden("a\r\n\tb\u202e\u0000 c\u00a0")).toBe(
    "a\n\tb⟨U+202E⟩⟨U+0000⟩ c\u00a0",
  );
  // Variation selectors can carry a whole hidden message.
  expect(markHidden("ok\u{e0101}\u3164 ⚠\ufe0f")).toBe(
    "ok⟨U+E0101⟩⟨U+3164⟩ ⚠\ufe0f",
  );
  expect(markHidden("a\ufe0f\ufffc")).toBe("a⟨U+FE0F⟩⟨U+FFFC⟩");
});

describe("showHidden", () => {
  test("leaves a plain command as it is", () => {
    expect(shown("bun run test -- --bail  é")).toBe(
      "bun run test -- --bail  é",
    );
  });

  test("marks line breaks, tabs and trailing spaces, and keeps them", () => {
    expect(shown("a \\ \nb\tc\r\n  ")).toBe(
      "a \\[·][↵]\nb[⇥]\tc[⟨U+000D⟩][↵]\n[··]",
    );
  });

  test("names characters that would hide or reorder text", () => {
    expect(shown("rm\u200b -rf\u00a0/ \u202e#\u3164\u{e0041}\u001b")).toBe(
      "rm[⟨U+200B⟩] -rf[⟨U+00A0⟩]/ [⟨U+202E⟩]#[⟨U+3164⟩][⟨U+E0041⟩][⟨U+001B⟩]",
    );
  });

  test("keeps every character of a long command", () => {
    const command = `${"x".repeat(1000)}\n`;
    const kept = showHidden(command)
      .filter((s) => !s.mark)
      .map((s) => s.text)
      .join("");
    expect(kept).toBe(command);
  });
});

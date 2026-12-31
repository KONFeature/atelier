/** A command as a person has to see it before approving it: nothing in it may
 * be invisible. */
export interface Segment {
  text: string;
  /** Stands for a character that doesn't show by itself. */
  mark?: boolean;
}

// Controls, formats, odd spaces and other blank characters, then spaces that
// end a line.
const HIDDEN =
  /(?! )[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\ufffc]| +(?=[\r\n]|$)/gu;

function codeOf(char: string): string {
  const hex = (char.codePointAt(0) ?? 0).toString(16).toUpperCase();
  return `⟨U+${hex.padStart(4, "0")}⟩`;
}

/** The same for a document, where odd spaces are fine and U+FE0F may follow
 * an emoji. */
export function markHidden(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(
      /(?!\n|\t|(?<=\p{Emoji})\ufe0f)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\ufffc]/gu,
      codeOf,
    );
}

function segmentsOf(found: string): Segment[] {
  if (found === "\n") return [{ text: "↵", mark: true }, { text: "\n" }];
  if (found === "\t") return [{ text: "⇥", mark: true }, { text: "\t" }];
  if (found.startsWith(" ")) {
    return [{ text: "·".repeat(found.length), mark: true }];
  }
  return [{ text: codeOf(found), mark: true }];
}

export function showHidden(command: string): Segment[] {
  const segments: Segment[] = [];
  let end = 0;
  for (const match of command.matchAll(HIDDEN)) {
    if (match.index > end) {
      segments.push({ text: command.slice(end, match.index) });
    }
    segments.push(...segmentsOf(match[0]));
    end = match.index + match[0].length;
  }
  if (end < command.length) segments.push({ text: command.slice(end) });
  return segments;
}

import { lexer, type MarkedToken, type Token } from "marked";
import { Fragment, type ReactNode, useMemo } from "react";
import { safeHref } from "@/lib/safe-link";
import { cn } from "@/lib/utils";

/** Deeper nesting is shown as source: an agent could otherwise overflow the
 * stack and take the page down. */
const MAX_DEPTH = 16;

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": "\u00a0",
};

function decode(text: string): string {
  return text.replace(
    /&(?:amp|lt|gt|quot|nbsp|#39);/g,
    (entity) => ENTITIES[entity] ?? entity,
  );
}

const HEADING_CLASS = "font-semibold text-foreground";

/** A wider table is shown as source, and so is one inside a list or a quote:
 * its last columns would be off-screen. */
const MAX_COLUMNS = 8;

/** Where a link or image points and its title, unless the label says it. */
function target(label: string, href: string, title?: string | null): string {
  const said = [label, `https://${label}`, `mailto:${label}`].includes(href);
  const parts = [said ? "" : href, title ? `“${title}”` : ""].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(" ")})` : "";
}

/** A table drops the cells its header has no column for. */
function dropsCells(raw: string, columns: number): boolean {
  return raw
    .trim()
    .split("\n")
    .some((line) => {
      const cells = line
        .replace(/\\[\\|]/g, "")
        .trim()
        .replace(/^\||\|$/g, "");
      return cells.split("|").length > columns;
    });
}

/**
 * Markdown written by an agent, so untrusted. It is parsed to tokens and
 * rendered as React elements, never as an HTML string: raw HTML shows as
 * text, images show as their description, and links go through `safeHref`.
 * A person approves what they read here, so no word of the source is left out.
 */
export function Markdown({
  text,
  sandboxDomain,
  className,
}: {
  text: string;
  /** Undefined while unknown: links are then plain text. */
  sandboxDomain: string | undefined;
  className?: string;
}) {
  const tokens = useMemo(() => {
    try {
      return lexer(text);
    } catch {
      return undefined;
    }
  }, [text]);

  function renderAll(list: readonly Token[], depth: number): ReactNode {
    return list.map((token, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: tokens have no id and never reorder
      <Fragment key={index}>{render(token as MarkedToken, depth)}</Fragment>
    ));
  }

  function render(token: MarkedToken, depth: number): ReactNode {
    if (depth > MAX_DEPTH) return token.raw;
    const inner = (list: readonly Token[]) => renderAll(list, depth + 1);
    switch (token.type) {
      case "space":
        return null;
      case "def":
        return <p className="text-muted-foreground">{token.raw.trim()}</p>;
      case "paragraph":
        return <p>{inner(token.tokens)}</p>;
      case "text":
        return token.tokens ? inner(token.tokens) : decode(token.text);
      case "escape":
        return token.text;
      case "heading":
        return token.depth <= 2 ? (
          <h3 className={cn(HEADING_CLASS, "text-base")}>
            {inner(token.tokens)}
          </h3>
        ) : (
          <h4 className={HEADING_CLASS}>{inner(token.tokens)}</h4>
        );
      case "strong":
        return <strong className="font-semibold">{inner(token.tokens)}</strong>;
      case "em":
        return <em>{inner(token.tokens)}</em>;
      case "del":
        return <del>{inner(token.tokens)}</del>;
      case "codespan":
        return (
          <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs">
            {token.text}
          </code>
        );
      case "code":
        return (
          // Wraps: what a sideways scroll hides, nobody approves knowingly.
          <pre className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed">
            {token.lang ? (
              <span className="block text-muted-foreground">{token.lang}</span>
            ) : null}
            <code>{token.text}</code>
          </pre>
        );
      case "blockquote":
        return (
          <blockquote className="space-y-2 border-l-2 pl-3 text-muted-foreground">
            {inner(token.tokens)}
          </blockquote>
        );
      case "list": {
        const items = token.items.map((item, index) => {
          // A number the author wrote shows as written; 1. 1. 1. counts up.
          const number = token.ordered ? Number.parseInt(item.raw, 10) : 1;
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: see renderAll
              key={index}
              value={number === 1 ? undefined : number}
              className={item.task ? "list-none" : undefined}
            >
              {inner(item.tokens)}
            </li>
          );
        });
        return token.ordered ? (
          <ol className="list-decimal space-y-1 pl-5">{items}</ol>
        ) : (
          <ul className="list-disc space-y-1 pl-5">{items}</ul>
        );
      }
      case "checkbox":
        return token.checked ? "☑ " : "☐ ";
      case "table":
        if (
          depth > 0 ||
          token.header.length > MAX_COLUMNS ||
          dropsCells(token.raw, token.header.length)
        ) {
          return <p className="whitespace-pre-wrap">{token.raw.trim()}</p>;
        }
        return (
          <div className="overflow-x-auto">
            <table className="border-collapse text-left text-xs">
              <thead>
                <tr>
                  {token.header.map((cell, index) => (
                    <th
                      // biome-ignore lint/suspicious/noArrayIndexKey: see renderAll
                      key={index}
                      className="border px-2 py-1 font-medium"
                    >
                      {inner(cell.tokens)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {token.rows.map((row, rowIndex) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: see renderAll
                  <tr key={rowIndex}>
                    {row.map((cell, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: see renderAll
                      <td key={index} className="border px-2 py-1 align-top">
                        {inner(cell.tokens)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "hr":
        return <hr />;
      case "br":
        return <br />;
      case "image":
        return `[image: ${decode(token.text) || "no description"}]${target(token.text, decode(token.href), token.title)}`;
      case "link": {
        const href = safeHref(decode(token.href), sandboxDomain);
        const label = inner(token.tokens);
        const to = target(decode(token.text), decode(token.href), token.title);
        return href ? (
          <>
            <a
              href={href}
              title={href}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              {label}
            </a>
            {to}
          </>
        ) : (
          <>
            {label}
            {to}
          </>
        );
      }
      default:
        return token.raw;
    }
  }

  return (
    <div
      className={cn(
        "space-y-2 text-sm leading-relaxed [overflow-wrap:anywhere]",
        className,
      )}
    >
      {tokens ? (
        renderAll(tokens, 0)
      ) : (
        <p className="whitespace-pre-wrap">{text}</p>
      )}
    </div>
  );
}

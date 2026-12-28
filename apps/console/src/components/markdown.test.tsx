import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./markdown.tsx";

const html = (text: string) =>
  renderToStaticMarkup(<Markdown text={text} sandboxDomain="box.example" />);

describe("links", () => {
  test("https and mailto open with noopener noreferrer", () => {
    const out = html("[docs](https://docs.dev/a?b=1&amp;c=2) <a@b.dev>");
    expect(out).toContain('href="https://docs.dev/a?b=1&amp;c=2"');
    expect(out).toContain('href="mailto:a@b.dev"');
    expect(out.match(/rel="noopener noreferrer"/g)).toHaveLength(2);
  });

  test.each([
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](javascript&#58;alert(1))",
    "[x](<java\tscript:alert(1)>)",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](vbscript:msgbox)",
    "[x](http://docs.dev)",
    "[x](//docs.dev)",
    "[x](/settings)",
    "[x][ref]\n\n[ref]: javascript:alert(1)",
    "[ref]\n\n[ref]: data:text/html;base64,PHN2Zz4=",
  ])("%s is text", (text) => {
    expect(html(text)).not.toContain("<a");
  });

  test("reference-style https links work", () => {
    expect(html("[x][ref]\n\n[ref]: https://docs.dev/")).toContain(
      'href="https://docs.dev/"',
    );
  });

  test.each([
    "https://dev-abc.box.example/x",
    "https://box.example",
    "https://DEV-abc.BOX.example",
    "https://dev-abc.box.example./x",
    "https://docs.dev@dev-abc.box.example/",
  ])("sandbox host %s is text", (url) => {
    expect(html(`[open](${url})`)).not.toContain("<a");
  });

  test("a host that only looks like the sandbox domain stays a link", () => {
    expect(html("[x](https://notbox.example)")).toContain("<a");
  });

  test("no link while the sandbox domain is unknown", () => {
    const out = renderToStaticMarkup(
      <Markdown
        text="[x](https://docs.dev) <a@b.dev>"
        sandboxDomain={undefined}
      />,
    );
    expect(out).not.toContain("<a");
  });

  test.each([
    "[the PR](https://evil.dev/1)",
    "[https://github.com/acme/pr/1](https://evil.dev/1)",
    "[github.com/evil.dev](https://evil.dev/1)",
    "[https://evil.dev.github.com](https://evil.dev/1)",
    "[https://github.com@evil.dev](https://evil.dev/1)",
  ])("%s shows the host it opens", (text) => {
    expect(html(text)).toContain("</a> (evil.dev)");
  });

  test.each(["https://docs.dev/a", "[docs.dev/a](https://docs.dev/a)"])(
    "%s doesn't repeat its host",
    (text) => {
      expect(html(text)).not.toContain("(docs.dev)");
    },
  );
});

describe("images and raw HTML", () => {
  test.each([
    "![shot](https://evil.dev/p.png)",
    "![shot](data:image/svg+xml,<svg/>)",
    "![shot][ref]\n\n[ref]: https://evil.dev/p.png",
  ])("%s never loads", (text) => {
    const out = html(text);
    expect(out).not.toContain("<img");
    expect(out).toContain("[image: shot]");
  });

  test.each([
    "<img src=x onerror=alert(1)>",
    "a <script>alert(1)</script> b",
    "<div onclick=alert(1)>hi</div>",
    "<iframe src=https://evil.dev></iframe>",
    '<a href="https://evil.dev">x</a>',
  ])("%s shows as text", (text) => {
    expect(html(text)).not.toMatch(/<(img|script|iframe|a|div on)/);
  });

  test("entities decode to text, not markup", () => {
    expect(html("&lt;script&gt; &amp; co")).toContain(
      "&lt;script&gt; &amp; co",
    );
  });
});

test("tables, code and mermaid render without markup from the source", () => {
  const out = html(
    "|a|\n|-|\n|<b>x</b>|\n\n```mermaid\ngraph TD; A-->B\n```\n",
  );
  expect(out).toContain("<table");
  expect(out).not.toContain("<b>");
  expect(out).toContain("<code>graph TD; A--&gt;B</code>");
});

test("very deep nesting doesn't crash", () => {
  expect(html(`${"> ".repeat(300)}hi`)).toContain("hi");
});

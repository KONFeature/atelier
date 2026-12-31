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
  ])("%s shows the address it opens", (text) => {
    expect(html(text)).toContain("</a> (https://evil.dev/1)");
  });

  test.each(["https://docs.dev/a", "[docs.dev/a](https://docs.dev/a)"])(
    "%s doesn't repeat its address",
    (text) => {
      expect(html(text)).not.toContain("</a> (");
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

test("nothing sits off-screen to the right", () => {
  const code = html(`\`\`\`\nbun test${" ".repeat(300)}# hidden\n\`\`\``);
  expect(code).toMatch(/<pre class="whitespace-pre-wrap /);
  expect(code).not.toContain("overflow-x");
  const row = (cell: string) => `|${cell.repeat(20)}\n`;
  const wide = html(`${row("a|")}${row("-|")}${row("b|")}`);
  expect(wide).not.toContain("<table");
  expect(wide).toContain("b|b|b");
  const nested = html("- |a|b|\n  |-|-|\n  |c|d|\n");
  expect(nested).not.toContain("<table");
  expect(nested).toContain("|c|d|");
});

test("very deep nesting shows its source", () => {
  expect(html(`${"> ".repeat(300)}[//]: # (hidden words)`)).toContain(
    "(hidden words)",
  );
});

test("no word of the source disappears", () => {
  const source = `# Head1 ##

[//]: # (def1 def2)

[r]: https://docs.dev/path1 "title1"
[R]: https://docs.dev/path2 'title2'

[link1][r] [link2](https://docs.dev/path3 "title3") [](<empty1>)
[link3](/path4 "title4") ![alt1](https://docs.dev/path5 "title5")
<https://docs.dev/path6> <!-- comment1 --> <b attr1="value1">bold1</b>

<!-- comment2 -->

<div data-x="attr2">
html1
</div>

\`\`\`js info1 info2
code1
\`\`\`

~~~ info3
~~~

    indented1

| th1 | th2 |
|-----|-----|
| td1 | td2 | extra1 |

| th3 |
|-----|
| \`a|cell1\` |

1. item1
999. item2

0. item3

- [x] task1
- [d]: https://docs.dev/path7 "title6"

> [q]: https://docs.dev/path8 (title7)
> ~~struck1~~ **strong1** *em1* \`span1\`

[^1]: foot1
Setext1
===

[last]: <> "title8"`;
  const shown = html(source).replace(/<[^>]*value="(\d+)"[^>]*>/g, " $1 ");
  // Tags of the output go; the source's own are escaped and stay.
  const text = shown.replace(/<[^>]*>/g, " ");
  // "x" is a ticked box.
  const words = source.match(/[\p{L}\p{N}]+/gu)?.filter((w) => w !== "x");
  expect(words?.filter((word) => !text.includes(word))).toEqual([]);
  expect(text).toContain("999");
});

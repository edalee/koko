import { describe, expect, it } from "vitest";
import { SLACK_TABLE_WIDTH, toSlack } from "../lib/slack";

const html = (md: string) => toSlack(md).html.replace('<meta charset="utf-8">', "");
const text = (md: string) => toSlack(md).text;

describe("toSlack", () => {
  it("joins wrapped lines, and keeps bold, italic, code and links", () => {
    const md = "The **worker** runs a *command*\non a `schedule`, see [plan](https://x.io/a).";
    expect(html(md)).toBe(
      '<p>The <b>worker</b> runs a <i>command</i> on a <code>schedule</code>, see <a href="https://x.io/a">plan</a>.</p>',
    );
    expect(text(md)).toBe(
      "The *worker* runs a _command_ on a `schedule`, see plan (https://x.io/a).",
    );
  });

  it("escapes HTML in the text", () => {
    expect(html("a <b> & c")).toBe("<p>a &lt;b&gt; &amp; c</p>");
    expect(text("a <b> & c")).toBe("a <b> & c");
  });

  it("makes a heading a bold line, keeps quotes and drops rules", () => {
    const md = "# Plan\n\n> one\n> two\n\n---\n\nEnd.";
    expect(html(md)).toBe("<p><b>Plan</b></p><blockquote>one<br>two</blockquote><p>End.</p>");
    expect(text(md)).toBe("*Plan*\n\n> one\n> two\n\nEnd.");
  });

  it("nests lists, numbers numbered ones and marks tasks", () => {
    const md = [
      "- one",
      "  - one a",
      "- two",
      "1. first",
      "2. second",
      "- [ ] write",
      "- [x] test",
    ].join("\n");
    expect(html(md)).toBe(
      "<ul><li>one<ul><li>one a</li></ul></li><li>two</li></ul>" +
        "<ol><li>first</li><li>second</li></ol>" +
        "<ul><li>☐ write</li><li>☑ test</li></ul>",
    );
    expect(text(md)).toBe(
      ["• one", "    • one a", "• two", "1. first", "2. second", "• ☐ write", "• ☑ test"].join(
        "\n",
      ),
    );
  });

  it("keeps a code block whole, inside its list item", () => {
    const md = [
      "- Run it:",
      "",
      "  ```bash",
      "  make <all>",
      "",
      "  make test",
      "  ```",
      "Done.",
    ].join("\n");
    expect(html(md)).toBe(
      "<ul><li>Run it:<pre>make &lt;all&gt;\n\nmake test</pre></li></ul><p>Done.</p>",
    );
    expect(text(md)).toBe("• Run it:\n\n```\nmake <all>\n\nmake test\n```\n\nDone.");
  });

  it("lines up a narrow table in a code block", () => {
    const box = [
      "┌──────┬───────┐",
      "│ Run  │ Exit  │",
      "├──────┼───────┤",
      "│ done │ **0** │",
      "├──────┼───────┤",
      "│ skip │ 2     │",
      "└──────┴───────┘",
    ].join("\n");
    const table = "Run   Exit\n────  ────\ndone  0\nskip  2";
    expect(html(box)).toBe(`<pre>${table}</pre>`);
    expect(text(box)).toBe(`\`\`\`\n${table}\n\`\`\``);
  });

  // Slack wraps a long line in a code block, which breaks the columns.
  it("makes a table wider than a phone a list, one row per item", () => {
    const wide = "x".repeat(SLACK_TABLE_WIDTH);
    const md = `| Run | Detail |\n| --- | --- |\n| done | ${wide} |\n| skip | **short** |`;
    expect(html(md)).toBe(
      `<ul><li><b>done</b>: Detail: ${wide}</li><li><b>skip</b>: Detail: <b>short</b></li></ul>`,
    );
    expect(text(md)).toBe(`• *done*: Detail: ${wide}\n• *skip*: Detail: *short*`);
  });

  it("puts Claude Code's tool output under its line", () => {
    const md = "⏺ Bash(make test)\n  ⎿  ok";
    expect(html(md)).toBe("<ul><li>Bash(make test)<ul><li>ok</li></ul></li></ul>");
  });
});

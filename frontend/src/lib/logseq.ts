// toLogseq turns Markdown, as "Copy as Markdown" makes it from the terminal,
// into Logseq's outliner Markdown (https://www.markdownguide.org/tools/logseq/):
//
//   - Every paragraph, heading, list item, quote, table and code block is a
//     block that starts with "- ". Its other lines are indented two spaces.
//   - A nested list item is a child block, one tab deeper.
//   - A numbered item gets the logseq.order-list-type:: number property, so
//     Logseq numbers it.
//   - A task list item becomes TODO or DONE, because Logseq has no task lists.
//   - A fenced code block stays whole in one block.
//   - A table drawn with box lines, as Claude Code shows one, becomes a
//     Markdown table.
//   - Blank lines go, because a blank line has no place in an outline.

import { parseBlocks } from "./blocks";

export function toLogseq(markdown: string): string {
  return parseBlocks(markdown)
    .map((b) => {
      let lines = b.lines;
      if (b.task) lines = [`${b.task === "todo" ? "TODO" : "DONE"} ${lines[0]}`, ...lines.slice(1)];
      if (b.ordered) lines = [lines[0], "logseq.order-list-type:: number", ...lines.slice(1)];
      const tabs = "\t".repeat(b.depth);
      return [`${tabs}- ${lines[0]}`, ...lines.slice(1).map((l) => `${tabs}  ${l}`)].join("\n");
    })
    .join("\n");
}

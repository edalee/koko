// parseBlocks reads Markdown, as "Copy as Markdown" makes it from the
// terminal, into blocks: paragraphs, headings, list items, quotes, tables,
// code blocks and rules. "Copy for Logseq" and "Copy for Slack" format the
// blocks for their app (plan 038).
//
// It reads Claude Code's output as well as plain Markdown:
//   - A line wrapped at the terminal's width joins the block above it.
//   - Claude Code's tool output (⎿) sits under the line before it.
//   - A table drawn with box lines is a table, as a Markdown one is.
//   - A fenced code block stays whole, blank lines included.
//   - Blank lines only end blocks.

export type BlockKind = "text" | "item" | "code" | "table" | "rule";

export interface Block {
  kind: BlockKind;
  /** The nesting level: 0 at the top, one more under each list item. */
  depth: number;
  /**
   * The block's lines. For text and items, the first line and its wrapped
   * lines, with no list marker. For code, every line, fences included. For a
   * table, Markdown table rows. For a rule, "---".
   */
  lines: string[];
  /** Where the block's text starts, so a wrapped line can tell it belongs. */
  indent: number;
  /** A numbered list item. */
  ordered?: boolean;
  /** A task list item, and whether it is done. */
  task?: "todo" | "done";
  /** A table's cells, row by row, without its divider rows. */
  rows?: string[][];
  /** The table's first row is a header. */
  header?: boolean;
}

const BULLET = /^([-*+•⏺⎿])\s+(.*)$/;
const NUMBERED = /^(\d+)[.)]\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
const FENCE = /^(`{3,}|~{3,})/;
const RULE = /^([-*_─━])(\s*\1){2,}$/;
const TABLE_ROW = /^[│┃|]/;
const TABLE_BORDER = /^[┌┏╭└┗╰├┣┝]/;
const TABLE_DIVIDER = /^[├┣┝]/;
const CELL_DIVIDER = /^:?-{3,}:?$/;

export function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  // listIndents holds the indent of each open list level, outermost first.
  const listIndents: number[] = [];
  let current: Block | null = null;
  let afterBlank = true;

  const add = (kind: BlockKind, depth: number, first: string, indent = 0): Block => {
    const block: Block = { kind, depth, lines: [first], indent };
    blocks.push(block);
    return block;
  };
  // depthFor is the depth of a block that is not a list item at indent: a
  // child of the list item it sits under, else the top level.
  const depthFor = (indent: number) => {
    while (listIndents.length && listIndents[listIndents.length - 1] >= indent) listIndents.pop();
    return listIndents.length;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trimEnd();
    const text = raw.trimStart();
    const indent = raw.length - text.length;

    if (text === "") {
      afterBlank = true;
      continue;
    }
    // A code block or table right under a line belongs to that line's block level.
    const depth = afterBlank || !current ? depthFor(indent) : current.depth;

    const fence = FENCE.exec(text);
    if (fence) {
      // The fenced code, up to its closing fence, is one block.
      current = add("code", depth, text);
      for (i++; i < lines.length; i++) {
        const line = lines[i].trimEnd();
        current.lines.push(line.slice(Math.min(indent, line.length - line.trimStart().length)));
        if (line.trim().startsWith(fence[1])) break;
      }
      // The block is closed, so the next line starts a new one.
      afterBlank = true;
      continue;
    }

    if (TABLE_ROW.test(text) || TABLE_BORDER.test(text)) {
      const rows: string[] = [];
      for (; i < lines.length; i++) {
        const row = lines[i].trim();
        if (!TABLE_ROW.test(row) && !TABLE_BORDER.test(row)) break;
        rows.push(row);
      }
      i--;
      const table = readTable(rows);
      if (table.rows.length) {
        current = add("table", depth, "");
        current.lines = markdownTable(table.rows, table.header);
        current.rows = table.rows;
        current.header = table.header;
      }
      afterBlank = true;
      continue;
    }

    const bullet = BULLET.exec(text);
    const numbered = bullet ? null : NUMBERED.exec(text);
    if (bullet || numbered) {
      while (listIndents.length && listIndents[listIndents.length - 1] > indent) listIndents.pop();
      if (listIndents[listIndents.length - 1] !== indent) listIndents.push(indent);
      // Claude Code's tool output (⎿) sits under the line before it.
      const under = bullet?.[1] === "⎿" && current ? current.depth + 1 : 0;
      let item = bullet ? bullet[2] : (numbered?.[2] ?? "");
      const task = TASK.exec(item);
      if (task) item = task[2];
      current = add("item", Math.max(listIndents.length - 1, under), item, indent);
      if (numbered) current.ordered = true;
      if (task) current.task = task[1] === " " ? "todo" : "done";
      afterBlank = false;
      continue;
    }

    if (RULE.test(text)) {
      current = add("rule", depthFor(indent), "---");
      afterBlank = true;
      continue;
    }

    const wrapped =
      current &&
      !afterBlank &&
      (current.kind === "text" || current.kind === "item") &&
      !text.startsWith("#") &&
      !current.lines[0].startsWith("#") &&
      (current.kind === "item" ? indent > current.indent : indent >= current.indent);
    if (current && wrapped) {
      // A wrapped line of the same paragraph, list item or quote.
      current.lines.push(text);
      continue;
    }
    current = add("text", depthFor(indent), text, indent);
    afterBlank = false;
  }
  return blocks;
}

// readTable reads table rows, drawn with box lines or in Markdown, into
// cells. The first divider after the first row makes it a header. Borders
// and the other dividers go.
function readTable(lines: string[]): { rows: string[][]; header: boolean } {
  const rows: string[][] = [];
  let header = false;
  for (const line of lines) {
    if (TABLE_BORDER.test(line)) {
      if (TABLE_DIVIDER.test(line) && rows.length === 1) header = true;
      continue;
    }
    const cells = line
      .replace(/^[│┃|]|[│┃|]$/g, "")
      .split(/[│┃|]/)
      .map((c) => c.trim());
    if (cells.every((c) => CELL_DIVIDER.test(c))) {
      if (rows.length === 1) header = true;
      continue;
    }
    rows.push(cells);
  }
  return { rows, header };
}

// markdownTable writes cells as Markdown table rows, with a divider under a
// header row.
function markdownTable(rows: string[][], header: boolean): string[] {
  const out = rows.map((cells) => `| ${cells.join(" | ")} |`);
  if (header) out.splice(1, 0, `|${" --- |".repeat(Math.max(rows[0].length, 1))}`);
  return out;
}

// toSlack turns Markdown, as "Copy as Markdown" makes it from the terminal,
// into what Slack keeps on paste (plan 038):
//
//   - html: clean HTML, which Slack's message box turns into its own bold,
//     italic, lists, code, quotes and links.
//   - text: Slack markup, for places that take plain text only.
//
// Slack has no headings, rules or tables. A heading becomes a bold line and a
// rule goes. A table at most SLACK_TABLE_WIDTH characters wide becomes a code
// block with its columns lined up. A wider one becomes a list, one row per
// item, because Slack wraps a long line in a code block and breaks the columns.

import { type Block, parseBlocks } from "./blocks";

/** The widest table kept as a table. 60 characters fit Slack on a phone. */
export const SLACK_TABLE_WIDTH = 60;

export interface SlackCopy {
  html: string;
  text: string;
}

export function toSlack(markdown: string): SlackCopy {
  const blocks = parseBlocks(markdown).filter((b) => b.kind !== "rule");
  return { html: toHTML(blocks), text: toText(blocks) };
}

// Inline markup, in the order it is matched. Bold and italic come from the
// terminal's styles, the rest from Markdown the terminal shows as is.
const INLINE =
  /\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(\S(?:.*?\S)?)\*|~~(.+?)~~|`([^`]+)`|\[([^\]]+)\]\((\S+?)\)/g;

function escapeHTML(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineHTML(s: string): string {
  let out = "";
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    out += escapeHTML(s.slice(last, m.index));
    const [, boldItalic, bold, italic, strike, code, linkText, url] = m;
    if (boldItalic !== undefined) out += `<b><i>${inlineHTML(boldItalic)}</i></b>`;
    else if (bold !== undefined) out += `<b>${inlineHTML(bold)}</b>`;
    else if (italic !== undefined) out += `<i>${inlineHTML(italic)}</i>`;
    else if (strike !== undefined) out += `<s>${inlineHTML(strike)}</s>`;
    else if (code !== undefined) out += `<code>${escapeHTML(code)}</code>`;
    else out += `<a href="${escapeHTML(url)}">${inlineHTML(linkText)}</a>`;
    last = (m.index ?? 0) + m[0].length;
  }
  return out + escapeHTML(s.slice(last));
}

function inlineText(s: string): string {
  return s.replace(INLINE, (_all, boldItalic, bold, italic, strike, code, linkText, url) => {
    if (boldItalic !== undefined) return `*_${boldItalic}_*`;
    if (bold !== undefined) return `*${inlineText(bold)}*`;
    if (italic !== undefined) return `_${inlineText(italic)}_`;
    if (strike !== undefined) return `~${inlineText(strike)}~`;
    if (code !== undefined) return `\`${code}\``;
    // A link typed into the message box shows as typed, so keep its URL.
    return `${inlineText(linkText)} (${url})`;
  });
}

/** Markup removed, for a code block, where it would show as is. */
function plain(s: string): string {
  return s.replace(INLINE, (_all, a, b, c, d, code, linkText, url) =>
    linkText !== undefined ? `${linkText} (${url})` : (a ?? b ?? c ?? d ?? code),
  );
}

const HEADING = /^#{1,6}\s+(.*)$/;
const QUOTE = /^>\s?/;

/** A paragraph's wrapped lines, joined back into one line. */
function joined(b: Block): string {
  return b.lines.join(" ");
}

/** The code inside a code block, without its fences. */
function codeLines(b: Block): string[] {
  const body = b.lines.slice(1);
  if (body.length && /^(`{3,}|~{3,})/.test(body[body.length - 1].trim())) body.pop();
  return body;
}

function taskBox(b: Block): string {
  if (!b.task) return "";
  return b.task === "done" ? "☑ " : "☐ ";
}

// A table's layout: lined-up rows for a code block, or null when it is too
// wide and becomes a list.
function tableLines(b: Block): string[] | null {
  const rows = (b.rows ?? []).map((r) => r.map(plain));
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) =>
    Math.max(...rows.map((r) => Array.from(r[i] ?? "").length)),
  );
  const total = widths.reduce((a, w) => a + w, 0) + 2 * (cols - 1);
  if (total > SLACK_TABLE_WIDTH) return null;
  const pad = (s: string, w: number) => s + " ".repeat(w - Array.from(s).length);
  const line = (r: string[]) =>
    widths
      .map((w, i) => pad(r[i] ?? "", w))
      .join("  ")
      .trimEnd();
  const out = rows.map(line);
  if (b.header) out.splice(1, 0, widths.map((w) => "─".repeat(w)).join("  "));
  return out;
}

// A wide table's rows, as list items: the first cell, then the others. With a
// header, each other cell is "Header: value".
function tableItems(b: Block): { first: string; rest: string[] }[] {
  const rows = b.rows ?? [];
  const head = b.header ? rows[0] : null;
  return rows.slice(head ? 1 : 0).map((r) => ({
    first: r[0] ?? "",
    rest: r.slice(1).map((c, i) => (head?.[i + 1] ? `${head[i + 1]}: ${c}` : c)),
  }));
}

function toHTML(blocks: Block[]): string {
  let out = "";
  // The open lists, outermost first. Each has an open <li>.
  const lists: { tag: "ul" | "ol"; depth: number }[] = [];
  const closeTo = (depth: number) => {
    while (lists.length && lists[lists.length - 1].depth >= depth) {
      out += `</li></${lists.pop()?.tag}>`;
    }
  };

  for (const b of blocks) {
    if (b.kind === "item") {
      const tag = b.ordered ? "ol" : "ul";
      closeTo(b.depth + 1);
      const top = lists[lists.length - 1];
      if (top && top.depth === b.depth && top.tag !== tag) closeTo(b.depth);
      const open = lists[lists.length - 1];
      if (open && open.depth === b.depth) out += "</li><li>";
      else {
        out += `<${tag}><li>`;
        lists.push({ tag, depth: b.depth });
      }
      out += taskBox(b) + inlineHTML(joined(b));
      continue;
    }
    // Any other block sits inside the list item above it, if it is nested.
    closeTo(b.depth);
    if (b.kind === "code") {
      out += `<pre>${escapeHTML(codeLines(b).join("\n"))}</pre>`;
    } else if (b.kind === "table") {
      const lines = tableLines(b);
      if (lines) out += `<pre>${escapeHTML(lines.join("\n"))}</pre>`;
      else {
        const items = tableItems(b).map(
          (r) =>
            `<li><b>${inlineHTML(r.first)}</b>${r.rest.length ? ": " : ""}${r.rest.map(inlineHTML).join(", ")}</li>`,
        );
        out += `<ul>${items.join("")}</ul>`;
      }
    } else {
      const text = joined(b);
      const heading = HEADING.exec(text);
      if (heading) out += `<p><b>${inlineHTML(heading[1])}</b></p>`;
      else if (QUOTE.test(text)) {
        out += `<blockquote>${b.lines.map((l) => inlineHTML(l.replace(QUOTE, ""))).join("<br>")}</blockquote>`;
      } else out += `<p>${inlineHTML(text)}</p>`;
    }
  }
  closeTo(0);
  return `<meta charset="utf-8">${out}`;
}

function toText(blocks: Block[]): string {
  const parts: string[] = [];
  // Numbers for numbered items, per depth, reset by any other block.
  let numbers: number[] = [];
  let prevItem = false;

  for (const b of blocks) {
    const indent = "    ".repeat(b.depth);
    if (b.kind === "item") {
      numbers = numbers.slice(0, b.depth + 1);
      const n = b.ordered ? (numbers[b.depth] ?? 0) + 1 : 0;
      numbers[b.depth] = n;
      const marker = b.ordered ? `${n}. ` : "• ";
      const line = `${indent}${marker}${taskBox(b)}${inlineText(joined(b))}`;
      parts.push((prevItem ? "" : "\n") + line);
      prevItem = true;
      continue;
    }
    numbers = numbers.slice(0, b.depth);
    prevItem = false;
    if (b.kind === "code") {
      parts.push(`\n\`\`\`\n${codeLines(b).join("\n")}\n\`\`\``);
    } else if (b.kind === "table") {
      const lines = tableLines(b);
      if (lines) parts.push(`\n\`\`\`\n${lines.join("\n")}\n\`\`\``);
      else {
        const items = tableItems(b).map(
          (r) =>
            `${indent}• *${inlineText(r.first)}*${r.rest.length ? ": " : ""}${r.rest.map(inlineText).join(", ")}`,
        );
        parts.push(`\n${items.join("\n")}`);
      }
    } else {
      const text = joined(b);
      const heading = HEADING.exec(text);
      if (heading) parts.push(`\n*${inlineText(heading[1])}*`);
      else if (QUOTE.test(text)) {
        parts.push(`\n${b.lines.map((l) => `> ${inlineText(l.replace(QUOTE, ""))}`).join("\n")}`);
      } else parts.push(`\n${inlineText(text)}`);
    }
  }
  return parts.join("\n").trim();
}

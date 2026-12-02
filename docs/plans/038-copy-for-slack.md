# Plan 038: Copy for Slack

**Status:** Implemented

## Problem

Text copied from a terminal loses its shape in Slack.

- `Cmd+C` puts HTML on the clipboard, but it is xterm's styled spans: colours and a monospace font, not bold or lists. Slack pastes it as flat text.
- "Copy as Markdown" gives `**bold**`, which Slack's message box shows as is.
- Claude Code draws tables with box lines, and wraps long lines at the terminal's width. Both paste badly.

## Goal

A "Copy for Slack" item in the terminal's right-click menu. The paste keeps bold, italic, lists, code and links.

## Design

Slack's message box turns pasted HTML into its own formatting. So the copy puts two things on the clipboard:

- **`text/html`:** clean HTML, `<b>`, `<ul>`, `<pre>`, `<a>` and so on. Slack's message box reads this one.
- **`text/plain`:** Slack markup (`*bold*`, `_italic_`, `` `code` ``, and a link as `text (url)`, because Slack shows `<url|text>` typed into the message box as is), for places that take plain text only.

The selection goes through the same steps as "Copy as Markdown", then through a shared block parser, `lib/blocks.ts`. "Copy for Logseq" now uses the same parser, so both read Claude Code's output the same way: wrapped lines, bullets, `⎿` tool output, numbered items, tasks, fenced code, box tables and rules.

What each block becomes:

| Block | Slack |
|---|---|
| Paragraph | One paragraph, wrapped lines joined |
| Heading (`#`) | A bold line, because Slack has no headings |
| List item, nested | A list, nested. Tasks show ☐ or ☑ |
| Code block | A code block |
| Quote (`>`) | A quote |
| Rule | Dropped, as Slack has no rules |
| Table | See below |

### Tables

Slack has no tables, and it wraps a long line in a code block, which breaks the columns.

- A table at most `SLACK_TABLE_WIDTH` (60) characters wide becomes a code block, with its columns padded to line up. 60 fits Slack on a phone.
- A wider table becomes one list item per row: the first cell in bold, then `Header: value` for the others.

## Files

- `frontend/src/lib/blocks.ts`: the shared parser, from `logseq.ts`
- `frontend/src/lib/logseq.ts`: formats blocks for Logseq. A bare URL becomes a Markdown link
- `frontend/src/lib/slack.ts`: `toSlack`, which returns `{ html, text }`
- `frontend/src/components/TerminalPane.tsx`: the menu item and the clipboard write

## Tests

- The Logseq tests pass unchanged.
- `slack.test.ts` covers each block, inline markup in both outputs, HTML escaping, and both table widths.

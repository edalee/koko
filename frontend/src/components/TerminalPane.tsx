import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ReplayBuffer, Resize, Write } from "../../wailsjs/go/main/TerminalManager";
import { BrowserOpenURL, EventsOn } from "../../wailsjs/runtime/runtime";
import { toLogseq } from "../lib/logseq";
import { toSlack } from "../lib/slack";
import "@xterm/xterm/css/xterm.css";

/**
 * Whether an element has a real box to fit against.
 *
 * QuickTerminal hides its inactive panes with `display: none`, which gives a
 * 0x0 box. The size has to be measured: proposeDimensions() clamps to
 * Math.max(2, …) and Math.max(1, …) and reads the parent's specified "100%"
 * height, so a hidden pane still proposes a plausible-looking 11x5 that no
 * check of the proposal could catch.
 */
function isLaidOut(el: HTMLElement | null): boolean {
  if (!el) return false;
  const box = el.getBoundingClientRect();
  return box.width > 0 && box.height > 0;
}

interface TerminalPaneProps {
  sessionId: string;
  active: boolean;
  onExit?: () => void;
  // Restart this session in place. Absent for Quick Terminal shells, which
  // have no conversation to keep, so the menu item is hidden there.
  onReload?: () => void;
}

/** Terminal selections can span thousands of lines — cap what we put in a URL. */
const MAX_SEARCH_QUERY_LEN = 400;

export default function TerminalPane({ sessionId, active, onExit, onReload }: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const serializeRef = useRef<SerializeAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const hadOutputSinceFlushRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  // Use refs so handlers created once always access current values
  // without recreating the terminal when props change during reconnect.
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const activeRef = useRef(active);
  activeRef.current = active;

  // Context menu state
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);

  // Search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResult, setSearchResult] = useState<string | null>(null);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setTimeout(() => searchInputRef.current?.focus(), 0);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResult(null);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  }, []);

  const doSearch = useCallback((query: string, direction: "next" | "prev" = "next") => {
    const addon = searchRef.current;
    if (!addon || !query) {
      setSearchResult(null);
      addon?.clearDecorations();
      return;
    }
    const opts = { regex: false, caseSensitive: false, incremental: direction === "next" };
    const found =
      direction === "next" ? addon.findNext(query, opts) : addon.findPrevious(query, opts);
    setSearchResult(found ? null : "No results");
  }, []);

  const copyPlainText = useCallback(() => {
    const term = termRef.current;
    const serialize = serializeRef.current;
    if (!term?.hasSelection() || !serialize) return;
    const plainText = cleanTerminalText(term.getSelection());
    const html = serialize.serializeAsHTML({ onlySelection: true, includeGlobalBackground: false });
    navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([plainText], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      }),
    ]);
  }, []);

  const copyAsMarkdown = useCallback(() => {
    const term = termRef.current;
    const serialize = serializeRef.current;
    if (!term?.hasSelection() || !serialize) return;
    const html = serialize.serializeAsHTML({ onlySelection: true });
    navigator.clipboard.writeText(htmlToMarkdown(html));
  }, []);

  // Logseq keeps notes as an outline, so each paragraph becomes a block.
  const copyForLogseq = useCallback(() => {
    const term = termRef.current;
    const serialize = serializeRef.current;
    if (!term?.hasSelection() || !serialize) return;
    const html = serialize.serializeAsHTML({ onlySelection: true });
    navigator.clipboard.writeText(toLogseq(htmlToMarkdown(html)));
  }, []);

  // Slack's message box keeps the HTML's bold, lists and code on paste. The
  // plain text is Slack markup, for places that take plain text only.
  const copyForSlack = useCallback(() => {
    const term = termRef.current;
    const serialize = serializeRef.current;
    if (!term?.hasSelection() || !serialize) return;
    const html = serialize.serializeAsHTML({ onlySelection: true });
    const slack = toSlack(htmlToMarkdown(html));
    navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([slack.text], { type: "text/plain" }),
        "text/html": new Blob([slack.html], { type: "text/html" }),
      }),
    ]);
  }, []);

  // Web-search the selection in the OS default browser. BrowserOpenURL hands
  // the URL to the system opener, so it follows whatever browser is default.
  const searchWeb = useCallback(() => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    // Array.from splits by code point, not UTF-16 code unit — slicing raw
    // would split a surrogate pair and make encodeURIComponent throw.
    const query = Array.from(cleanTerminalText(term.getSelection()).replace(/\s+/g, " ").trim())
      .slice(0, MAX_SEARCH_QUERY_LEN)
      .join("");
    if (!query) return;
    BrowserOpenURL(`https://www.google.com/search?q=${encodeURIComponent(query)}`);
  }, []);

  /**
   * Re-fit the terminal to its container and tell the PTY the new size.
   *
   * The dimension guard makes this a no-op when nothing changed, so we never
   * send a spurious SIGWINCH — those disrupt Claude's scroll position.
   *
   * `alwaysNotify` sends the Resize even when the grid is unchanged. Needed
   * when attaching to a PTY, which starts at its own default size and has to
   * be told ours regardless.
   */
  const refit = useCallback((sid: string, alwaysNotify = false) => {
    const fit = fitRef.current;
    const term = termRef.current;
    if (!fit || !term) return;
    if (!isLaidOut(containerRef.current)) return;
    const dims = fit.proposeDimensions();
    if (!dims) return;
    const changed = dims.cols !== term.cols || dims.rows !== term.rows;
    if (!changed && !alwaysNotify) return;
    if (changed) {
      fit.fit();
      // WORKAROUND[xtermjs/xterm.js#5847]: see comment block in the mount effect.
      webglRef.current?.clearTextureAtlas?.();
    }
    Resize(sid, dims.cols, dims.rows);
  }, []);

  /**
   * Repaint every visible row. Does not touch the grid or the PTY.
   *
   * Content can sit in the buffer while the screen shows none of it: after a
   * WebGL context is lost, or after the window comes back from sleep. A
   * scroll or a window resize repaints it, and so does this.
   */
  const repaint = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    webglRef.current?.clearTextureAtlas?.();
    term.refresh(0, term.rows - 1);
  }, []);

  /**
   * Load the WebGL renderer, or leave the DOM renderer in place if it fails.
   *
   * WebKit keeps only a small number of WebGL contexts alive, and drops the
   * oldest when a new one is made. It also drops them across sleep. On a
   * loss, dispose the addon so xterm falls back to the DOM renderer, then
   * repaint, because the fallback does not draw the old rows by itself. The
   * next activation of this pane tries WebGL again.
   */
  const loadWebgl = useCallback(() => {
    const term = termRef.current;
    if (!term || webglRef.current) return;
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
        if (webglRef.current === webgl) webglRef.current = null;
        repaint();
      });
      term.loadAddon(webgl);
      webglRef.current = webgl;
    } catch {
      // WebGL not available, DOM renderer is fine
    }
  }, [repaint]);

  // Create terminal once (stable across reconnects)
  useEffect(() => {
    const container = containerRef.current;
    if (!container || termRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      scrollback: 5000,
      scrollOnUserInput: true,
      smoothScrollDuration: 0,
      fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
      theme: {
        background: "#0f1117",
        foreground: "#ebebeb",
        cursor: "#1FF2AB",
        selectionBackground: "rgba(255, 255, 255, 0.1)",
        black: "#0f1117",
        red: "#f44747",
        green: "#6a9955",
        yellow: "#d7ba7d",
        blue: "#569cd6",
        magenta: "#c586c0",
        cyan: "#4ec9b0",
        white: "#cccccc",
        brightBlack: "#808080",
        brightRed: "#f44747",
        brightGreen: "#6a9955",
        brightYellow: "#d7ba7d",
        brightBlue: "#569cd6",
        brightMagenta: "#c586c0",
        brightCyan: "#4ec9b0",
        brightWhite: "#ffffff",
      },
      allowProposedApi: true,
      // Hyperlinks (OSC 8), as Claude Code and gh print GitHub links. xterm's
      // default handler uses confirm() and window.open(), which do nothing in
      // the Wails window. Only http and https links get here.
      linkHandler: {
        activate: (_event, uri) => BrowserOpenURL(uri),
      },
    });

    const fit = new FitAddon();
    const serialize = new SerializeAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(serialize);
    term.loadAddon(search);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        BrowserOpenURL(uri);
      }),
    );

    term.open(container);
    termRef.current = term;
    loadWebgl();

    // Only fit a laid-out box. QuickTerminal keeps its shells across
    // close/reopen, so a non-active pane can mount inside `display: none`,
    // where proposeDimensions() clamps to about 11x5. Fitting to that would
    // leave xterm on a junk grid, and ReplayBuffer would then write
    // 120-column output into it. Leaving xterm at its 80x24 default is closer,
    // and the activation effect fits properly once the pane is visible.
    if (isLaidOut(container)) fit.fit();
    fitRef.current = fit;
    serializeRef.current = serialize;
    searchRef.current = search;

    // --- Copy handlers ---
    // Cmd+C: copy selection as trimmed plain text + HTML for rich paste
    // Cmd+Shift+C: copy selection as Markdown
    term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      if (e.type === "keydown" && e.metaKey && e.shiftKey && e.code === "KeyC") {
        copyAsMarkdown();
        return false;
      }
      if (e.type === "keydown" && e.metaKey && !e.shiftKey && e.code === "KeyF") {
        openSearch();
        return false;
      }
      return true;
    });

    const onCopy = (e: ClipboardEvent) => {
      if (!term.hasSelection()) return;
      e.preventDefault();
      const plainText = cleanTerminalText(term.getSelection());
      const html = serialize.serializeAsHTML({
        onlySelection: true,
        includeGlobalBackground: false,
      });
      e.clipboardData?.setData("text/plain", plainText);
      e.clipboardData?.setData("text/html", html);
    };
    container.addEventListener("copy", onCopy);

    // Right-click context menu
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      setCtxMenu({ x: e.clientX, y: e.clientY });
    };
    container.addEventListener("contextmenu", onContextMenu);

    // User input → PTY (uses ref so it always targets current session)
    // Uses TextEncoder for UTF-8 safety — btoa() fails on characters > U+00FF
    // (e.g. em dashes, smart quotes, non-Latin text).
    const onDataDisposable = term.onData((data: string) => {
      Write(sessionIdRef.current, utf8ToBase64(data));
    });

    const onBinaryDisposable = term.onBinary((data: string) => {
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) {
        bytes[i] = data.charCodeAt(i);
      }
      Write(sessionIdRef.current, uint8ToBase64(bytes));
    });

    // Resize — debounce to avoid rapid SIGWINCH during drag.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      // Skip hidden tabs — refitting every backgrounded session on each drag
      // frame would SIGWINCH-storm every running Claude TUI. They catch up in
      // the activation effect below, which re-fits if the size drifted.
      if (!activeRef.current) return;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        // Re-check: the tab can go inactive during the 50ms debounce, and
        // refitting a now-hidden pane would SIGWINCH it to a junk size.
        if (!activeRef.current) return;
        refit(sessionIdRef.current);
      }, 50);
    });
    observer.observe(container);

    // -------------------------------------------------------------------
    // WORKAROUND: WebGL texture atlas page-merge corruption
    //
    // Upstream bug:  https://github.com/xtermjs/xterm.js/issues/5847
    // Upstream fix:  https://github.com/xtermjs/xterm.js/pull/5883
    //
    // Symptom: lines with ANSI background colors progressively develop
    // partial ghosting / glyph overlap during streaming output (e.g.
    // Claude TUI, `git diff`, `tree`). Most visible in WKWebView
    // (Wails on macOS).
    //
    // A whole screen of wrong glyphs can also follow sleep or a switch away
    // from Koko, when WKWebView drops GPU textures without a context loss.
    //
    // Mitigation: call Terminal.clearTextureAtlas() every 10 seconds while
    // the terminal is producing output, on every resize, and when Koko's
    // window comes back into focus or into view. The clear is cheap; glyphs
    // re-rasterize on the next render.
    //
    // TO REMOVE once the upstream fix is released:
    //   1. Bump @xterm/xterm and @xterm/addon-webgl past the version
    //      that includes PR #5883 (currently unreleased; check both
    //      the 6.x stable line and the @xterm/addon-webgl 0.19.x line).
    //   2. Delete this `atlasInterval` block (including the
    //      `hadOutputSinceFlushRef` ref and the assignment in the
    //      pty:data handler). Keep the focus and visibility redraw if
    //      whole-screen corruption after sleep still happens.
    //   3. Delete the `webglRef.current?.clearTextureAtlas?.()` call
    //      inside refit(), above.
    //   4. (Optional) Keep the "Redraw Terminal" context-menu action
    //      as a user-facing escape hatch; it's harmless even after
    //      the fix lands.
    // -------------------------------------------------------------------
    const atlasInterval = setInterval(() => {
      if (!activeRef.current) return;
      if (!hadOutputSinceFlushRef.current) return;
      repaint();
      hadOutputSinceFlushRef.current = false;
    }, 10000);
    const onBack = () => {
      if (activeRef.current && document.visibilityState === "visible") repaint();
    };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);

    return () => {
      container.removeEventListener("copy", onCopy);
      container.removeEventListener("contextmenu", onContextMenu);
      onDataDisposable.dispose();
      onBinaryDisposable.dispose();
      if (resizeTimer) clearTimeout(resizeTimer);
      clearInterval(atlasInterval);
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onBack);
      observer.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      webglRef.current = null;
    };
    // refit, repaint and loadWebgl are stable, so this effect never re-runs. It owns the terminal.
  }, [refit, repaint, loadWebgl]);

  // Subscribe to PTY events — re-subscribes when sessionId changes (reconnect).
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    const cleanupData = EventsOn(`pty:data:${sessionId}`, (encoded: string) => {
      const bytes = Uint8Array.from(atob(encoded), (c: string) => c.charCodeAt(0));
      term.write(bytes);
      hadOutputSinceFlushRef.current = true;
    });

    const cleanupExit = EventsOn(`pty:exit:${sessionId}`, () => {
      term.writeln("\r\n\x1b[31m[Session ended]\x1b[0m");
      onExitRef.current?.();
    });

    // Initial resize for this session — always notify, the PTY starts at its
    // own default size and has no idea how wide we are.
    refit(sessionId, true);

    // Replay buffered output from this session
    ReplayBuffer(sessionId).then((encoded) => {
      if (encoded) {
        const bytes = Uint8Array.from(atob(encoded), (c: string) => c.charCodeAt(0));
        term.write(bytes);
      }
    });

    return () => {
      cleanupData();
      cleanupExit();
    };
  }, [sessionId, refit]);

  // Catch up on layout changes missed while backgrounded, then focus.
  //
  // Panes are hidden with `visibility`, not unmounted, so an inactive pane's
  // box still resizes with the window and the sidebars — but the observer
  // above deliberately drops those events. Without this, a tab that was
  // inactive during a resize keeps its stale `cols` forever and the TUI
  // renders cropped. The guard inside refit() makes the common case a no-op.
  //
  // Repaint on every activation too. A pane whose WebGL context was dropped
  // while it sat in the background otherwise shows a blank screen with the
  // content still in its buffer, until a scroll or resize redraws it.
  useEffect(() => {
    if (!active) return;
    loadWebgl();
    refit(sessionId);
    repaint();
    termRef.current?.focus();
  }, [active, sessionId, refit, repaint, loadWebgl]);

  // Close context menu on any click or keypress
  useEffect(() => {
    if (!ctxMenu) return;
    const dismiss = () => setCtxMenu(null);
    document.addEventListener("click", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("click", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [ctxMenu]);

  const hasSelection = termRef.current?.hasSelection() ?? false;

  return (
    <div
      className="h-full w-full"
      style={{
        visibility: active ? "visible" : "hidden",
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
      }}
    >
      <div ref={containerRef} className="h-full w-full p-1" />
      {searchOpen && active && (
        <div className="absolute top-2 right-4 z-40 flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[rgba(15,17,23,0.95)] px-2 py-1.5 shadow-lg">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              doSearch(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                closeSearch();
              } else if (e.key === "Enter" && e.shiftKey) {
                doSearch(searchQuery, "prev");
              } else if (e.key === "Enter") {
                doSearch(searchQuery, "next");
              }
            }}
            placeholder="Search..."
            className="w-48 bg-transparent text-xs text-white outline-none placeholder:text-white/30"
          />
          {searchResult && <span className="text-[10px] text-error">{searchResult}</span>}
          <button
            type="button"
            onClick={() => doSearch(searchQuery, "prev")}
            className="rounded p-0.5 text-white/50 hover:bg-white/[0.06] hover:text-white"
            title="Previous (Shift+Enter)"
          >
            <ChevronUp className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => doSearch(searchQuery, "next")}
            className="rounded p-0.5 text-white/50 hover:bg-white/[0.06] hover:text-white"
            title="Next (Enter)"
          >
            <ChevronDown className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={closeSearch}
            className="rounded p-0.5 text-white/50 hover:bg-white/[0.06] hover:text-white"
            title="Close (Esc)"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}
      {ctxMenu && active && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          hasSelection={hasSelection}
          onCopy={() => {
            copyPlainText();
            setCtxMenu(null);
          }}
          onCopyMarkdown={() => {
            copyAsMarkdown();
            setCtxMenu(null);
          }}
          onCopySlack={() => {
            copyForSlack();
            setCtxMenu(null);
          }}
          onCopyLogseq={() => {
            copyForLogseq();
            setCtxMenu(null);
          }}
          onPaste={async () => {
            const text = await navigator.clipboard.readText();
            if (text && termRef.current) Write(sessionIdRef.current, utf8ToBase64(text));
            setCtxMenu(null);
          }}
          onSearchWeb={() => {
            searchWeb();
            setCtxMenu(null);
          }}
          onSelectAll={() => {
            termRef.current?.selectAll();
            setCtxMenu(null);
          }}
          onClear={() => {
            termRef.current?.clear();
            setCtxMenu(null);
          }}
          onReload={
            onReload
              ? () => {
                  setCtxMenu(null);
                  onReload();
                }
              : undefined
          }
          onRedraw={() => {
            // Fixes WebGL texture atlas corruption (overlapping/melted glyphs)
            // without clearing scrollback.
            repaint();
            setCtxMenu(null);
          }}
        />
      )}
    </div>
  );
}

// --- Context menu ---

interface CtxMenuProps {
  x: number;
  y: number;
  hasSelection: boolean;
  onCopy: () => void;
  onCopyMarkdown: () => void;
  onCopyLogseq: () => void;
  onCopySlack: () => void;
  onPaste: () => void;
  onSearchWeb: () => void;
  onSelectAll: () => void;
  onClear: () => void;
  onRedraw: () => void;
  onReload?: () => void;
}

function ContextMenu({
  x,
  y,
  hasSelection,
  onCopy,
  onCopyMarkdown,
  onCopyLogseq,
  onCopySlack,
  onPaste,
  onSearchWeb,
  onSelectAll,
  onClear,
  onRedraw,
  onReload,
}: CtxMenuProps) {
  const items: {
    label: string;
    shortcut?: string;
    action: () => void;
    disabled?: boolean;
    separator?: boolean;
  }[] = [
    { label: "Copy", shortcut: "⌘C", action: onCopy, disabled: !hasSelection },
    { label: "Copy as Markdown", shortcut: "⇧⌘C", action: onCopyMarkdown, disabled: !hasSelection },
    { label: "Copy for Logseq", action: onCopyLogseq, disabled: !hasSelection },
    { label: "Copy for Slack", action: onCopySlack, disabled: !hasSelection },
    { label: "Paste", shortcut: "⌘V", action: onPaste },
    // `label` doubles as the React key, so separators need distinct ones.
    { label: "sep-clipboard", action: () => {}, separator: true },
    { label: "Search Web", action: onSearchWeb, disabled: !hasSelection },
    { label: "sep-search", action: () => {}, separator: true },
    { label: "Select All", shortcut: "⌘A", action: onSelectAll },
    { label: "Redraw Terminal", action: onRedraw },
    { label: "Clear Terminal", action: onClear },
    // Restarts Claude, so it sits apart from the terminal-only actions.
    ...(onReload
      ? [
          { label: "sep-session", action: () => {}, separator: true },
          { label: "Reload Session", action: onReload },
        ]
      : []),
  ];

  return (
    <div
      className="fixed z-50 min-w-[180px] rounded-lg border border-glass-border bg-[rgba(15,17,23,0.92)] glass-overlay shadow-xl py-1 text-[12px]"
      style={{ left: x, top: y }}
    >
      {items.map((item) =>
        item.separator ? (
          <div key={item.label} className="my-1 border-t border-white/[0.06]" />
        ) : (
          <button
            key={item.label}
            type="button"
            disabled={item.disabled}
            className="flex w-full items-center px-3 py-1.5 text-left text-white/80 hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none"
            onMouseDown={(e) => {
              e.preventDefault();
              item.action();
            }}
          >
            {item.label}
            {item.shortcut && (
              <span className="ml-auto pl-4 text-[10px] text-white/30">{item.shortcut}</span>
            )}
          </button>
        ),
      )}
    </div>
  );
}

/** Clean terminal text: trim trailing whitespace and collapse runs of 2+ spaces
 *  (xterm pads lines to the terminal width with spaces). */
function cleanTerminalText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd().replace(/ {2,}/g, " "))
    .join("\n");
}

/** Convert xterm HTML output to Markdown. */
function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const lines: string[] = [];

  function walk(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent ?? "";
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();

    // Collect children text
    let inner = "";
    for (const child of el.childNodes) {
      inner += walk(child);
    }

    // Map terminal styling to Markdown
    const style = el.getAttribute("style") ?? "";
    const isBold = style.includes("font-weight: bold") || tag === "b" || tag === "strong";
    const isItalic = style.includes("font-style: italic") || tag === "i" || tag === "em";

    if (isBold && isItalic) return `***${inner}***`;
    if (isBold) return `**${inner}**`;
    if (isItalic) return `*${inner}*`;

    // Line breaks
    if (tag === "br") return "\n";
    if (tag === "div" || tag === "p") {
      lines.push(inner);
      return "";
    }

    return inner;
  }

  const body = doc.body;
  let remaining = "";
  for (const child of body.childNodes) {
    remaining += walk(child);
  }
  if (remaining) lines.push(remaining);

  return lines
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/** Encode a UTF-8 string to base64 (safe for Unicode — btoa fails on chars > U+00FF). */
function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  return uint8ToBase64(bytes);
}

/** Encode a Uint8Array to base64. */
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

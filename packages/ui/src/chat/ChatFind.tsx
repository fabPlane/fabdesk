import { clampFindIndex, findCountLabel, stepFindIndex, useCore } from "@fabdesk/client-core";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "../components/Icon";
import { IconButton } from "../components/ui";
import { useUiStore } from "../stores/ui";
import { isMac } from "../util";
import { clearFind, findRanges, firstVisibleIndex, paintFind, revealRange } from "./find-dom";

/** Marks the element whose rendered text find-in-chat searches (the message list's scroller). */
export const CHAT_FIND_ROOT = "data-chat-find-root";

/**
 * Find in the open conversation: ⌘F / Ctrl+F opens a small bar over the message list.
 * Mount it inside the chat pane, only while a chat is open; `paneRef` is that pane.
 */
export function ChatFind({ paneRef }: { paneRef: RefObject<HTMLElement | null> }) {
  const { host } = useCore();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [focusNonce, setFocusNonce] = useState(0);
  const [result, setResult] = useState({ current: -1, count: 0 });
  const inputRef = useRef<HTMLInputElement>(null);
  const openRef = useRef(false);
  const ranges = useRef<Range[]>([]);
  const current = useRef(-1);
  const returnFocus = useRef<HTMLElement | null>(null);
  const scroller = useCallback(() => paneRef.current?.querySelector<HTMLElement>(`[${CHAT_FIND_ROOT}]`) ?? null, [paneRef]);

  const show = useCallback(() => {
    const active = document.activeElement;
    if (!openRef.current) returnFocus.current = active instanceof HTMLElement && active !== document.body ? active : null;
    openRef.current = true;
    setOpen(true);
    setFocusNonce((nonce) => nonce + 1);
  }, []);

  const close = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    const previous = returnFocus.current;
    returnFocus.current = null;
    // Back to where the person was; by default that is the composer.
    (previous?.isConnected ? previous : paneRef.current?.querySelector<HTMLElement>("textarea"))?.focus();
  }, [paneRef]);

  const step = useCallback((direction: 1 | -1) => {
    const found = ranges.current;
    const next = stepFindIndex(current.current, found.length, direction);
    current.current = next;
    paintFind(found, next);
    const list = scroller();
    if (list && found[next]) revealRange(list, found[next]);
    setResult({ current: next, count: found.length });
  }, [scroller]);

  useEffect(() => {
    // The browser host reports "web": let isMac read the real OS so ⌘F works in a Mac browser.
    const mac = isMac(host.platform === "web" ? undefined : host.platform);
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      if (key === "g" && openRef.current) {
        event.preventDefault();
        step(event.shiftKey ? -1 : 1);
        return;
      }
      if (key !== "f" || event.shiftKey) return;
      // Only where a conversation is on screen, and never underneath a dialog.
      const pane = paneRef.current;
      if (!pane || pane.getClientRects().length === 0 || !scroller()) return;
      const ui = useUiStore.getState();
      if (ui.sketchOpen || ui.profileOpen || ui.settingsOpen || ui.paletteOpen) return;
      const modal = document.querySelector("[aria-modal='true']");
      if (modal && !modal.contains(pane)) return;
      event.preventDefault();
      show();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [host.platform, paneRef, scroller, show, step]);

  // Opening, and pressing the shortcut again, puts the caret in the field with its text selected.
  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, focusNonce]);

  useEffect(() => {
    if (!open) return;
    const list = scroller();
    if (!list) return;
    const search = (reveal: boolean) => {
      const found = findRanges(list, query);
      ranges.current = found;
      const index = reveal ? firstVisibleIndex(list, found) : clampFindIndex(current.current, found.length);
      current.current = index;
      paintFind(found, index);
      if (reveal && found[index]) revealRange(list, found[index]);
      setResult({ current: index, count: found.length });
    };
    search(true);
    // A streaming reply or an expanded section changes the text: search again, without scrolling.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => search(false), 150);
    });
    observer.observe(list, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      ranges.current = [];
      clearFind();
    };
  }, [open, query, scroller]);

  if (!open) return null;
  const label = findCountLabel(query, result.current, result.count);
  return (
    <div
      role="search"
      aria-label="Find in chat"
      className="fd-find-bar"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <Icon name="search" width={14} height={14} className="shrink-0 text-muted" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        placeholder="Find in chat"
        aria-label="Find in chat"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
          event.preventDefault();
          step(event.shiftKey ? -1 : 1);
        }}
      />
      <span className="fd-find-count" role="status" data-empty={(!!query && result.count === 0) || undefined}>{label}</span>
      <IconButton size="xs" title="Previous match (Shift+Enter)" disabled={result.count === 0} onClick={() => step(-1)}>
        <Icon name="chevronDown" width={14} height={14} className="rotate-180" />
      </IconButton>
      <IconButton size="xs" title="Next match (Enter)" disabled={result.count === 0} onClick={() => step(1)}>
        <Icon name="chevronDown" width={14} height={14} />
      </IconButton>
      <IconButton size="xs" title="Close (Esc)" onClick={close}>
        <Icon name="close" width={14} height={14} />
      </IconButton>
    </div>
  );
}

/** Keyboard shortcuts (pulled forward from D8). Pure decision function + a document listener. */
export type Shortcut = "next" | "prev" | "toggle" | "file" | "help" | "comment" | "diff" | "highlight";

const EDITABLE = /^(INPUT|TEXTAREA|SELECT)$/;

function isEditable(el: unknown): boolean {
  const e = el as HTMLElement | null;
  if (!e || !("tagName" in e)) return false;
  return EDITABLE.test(e.tagName) || e.isContentEditable === true || e.getAttribute?.("contenteditable") === "" || e.getAttribute?.("contenteditable") === "true";
}

/** True when a modal dialog (ours or the site's, e.g. Starlight search) is open. */
export function dialogOpen(doc: Document, shadow?: ShadowRoot): boolean {
  if (doc.querySelector("dialog[open], [role=dialog][aria-modal=true]")) return true;
  return !!shadow?.querySelector(".modal-wrap, .viewer-wrap, .dm-wrap");
}

/**
 * Which shortcut does this key event mean? null for anything we must leave alone: typing in inputs/textareas/
 * contenteditable (shadow DOM aware), modifier combos (Starlight search is Ctrl/Cmd+K and "/"), open dialogs.
 */
export function shortcutFor(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "defaultPrevented" | "isComposing"> & { composedPath?(): EventTarget[]; target?: EventTarget | null }, dialog = false): Shortcut | null {
  if (e.defaultPrevented || e.isComposing || dialog) return null;
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const path = e.composedPath ? e.composedPath() : [e.target];
  if (path.some(isEditable) || isEditable(e.target)) return null;
  switch (e.key) {
    case "j":
      return e.shiftKey ? null : "next";
    case "k":
      return e.shiftKey ? null : "prev";
    case "v":
      return e.shiftKey ? null : "toggle";
    case "c":
      return e.shiftKey ? null : "comment";
    case "d":
      return e.shiftKey ? null : "diff";
    case "h":
      return e.shiftKey ? null : "highlight"; // Cmd/Ctrl/Alt+h are returned null above: they stay with the OS and the browser
    case "V":
      return "file";
    case "?":
      return "help";
    default:
      return null;
  }
}

export function installShortcuts(doc: Document, shadow: ShadowRoot, run: (s: Shortcut) => void): () => void {
  const on = (e: KeyboardEvent) => {
    const s = shortcutFor(e, dialogOpen(doc, shadow));
    if (!s) return;
    e.preventDefault();
    run(s);
  };
  doc.addEventListener("keydown", on);
  return () => doc.removeEventListener("keydown", on);
}

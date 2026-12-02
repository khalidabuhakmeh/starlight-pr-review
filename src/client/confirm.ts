/** Inline confirmation: replaces a row of actions with a question and two buttons, in place. No window.confirm. */
import { button, h } from "./dom.js";

export interface InlineConfirm {
  /** The question shown in place of the actions. */
  message: string;
  /** Label of the button that goes ahead. */
  confirmLabel: string;
  onConfirm(): void;
  /** Label of the button that backs out. Default "Cancel". */
  cancelLabel?: string;
  /** Style the confirming button as destructive. Default true. */
  danger?: boolean;
}

/**
 * Hide `actions` and show the question right after it. Cancel (or Escape) restores the actions and returns focus to `returnFocus`.
 * Calling it again while a question is open is a no-op. Returns a function that closes the question without choosing.
 */
export function askInline(actions: HTMLElement, o: InlineConfirm, returnFocus?: HTMLElement): () => void {
  const open = actions.nextElementSibling;
  if (open instanceof HTMLElement && open.classList.contains("inline-confirm")) return () => open.remove();
  const box = h("div", "bar inline-confirm");
  box.setAttribute("role", "alertdialog");
  box.setAttribute("aria-label", o.message);
  const close = () => {
    box.remove();
    actions.hidden = false;
  };
  const yes = button(o.confirmLabel, () => {
    close();
    o.onConfirm();
  }, o.danger === false ? "primary" : "danger");
  const no = button(o.cancelLabel ?? "Cancel", () => {
    close();
    (returnFocus ?? actions.querySelector<HTMLElement>("button"))?.focus();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    no.click();
  });
  box.append(h("strong", "grow", o.message), no, yes);
  actions.hidden = true;
  actions.after(box);
  no.focus();
  return close;
}

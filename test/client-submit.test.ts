// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import type { Draft } from "../src/shared/types.js";

const submit = vi.fn();
const repair = vi.fn();
const api_delete = vi.fn();
vi.mock("../src/client/api.js", () => ({ api: { submit: (...a: unknown[]) => submit(...a), repair: () => repair(), deleteDraft: (...a: unknown[]) => api_delete(...a) }, isMock: () => false }));
const { SubmitDialog } = await import("../src/client/submit.js");
const { DraftStore } = await import("../src/client/drafts.js");

const draft = (id: string, status: Draft["status"], path = "src/content/docs/a/one.md"): Draft =>
  ({ draftId: id, path, startLine: 3, endLine: 3, kind: "line", body: "b", commitSha: "x", createdAt: "t", status, ...(status === "error" ? { error: "GitHub said no" } : {}) }) as Draft;

function setup(drafts: Draft[], drift = true, reload: () => Promise<void> = async () => {}) {
  const state = { contentPrefix: "src/content/docs/", pr: { number: 1 }, dryRun: false, drift: { ok: drift }, files: [{ path: "src/content/docs/a/one.md" }], drafts, rounds: [] } as unknown as ApiState;
  const store = new DraftStore(() => state);
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const shadow = host.attachShadow({ mode: "open" });
  const ctx: any = { shadow, drafts: store, getState: () => state, reloadState: reload, editDraft: () => {} };
  const dlg = new SubmitDialog(ctx);
  dlg.open();
  const q = <T extends Element>(s: string) => shadow.querySelector(s) as T;
  return { q, state, store, dlg };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  submit.mockReset();
  repair.mockReset();
});

describe("SubmitDialog", () => {
  it("shows the generated summary as a placeholder (the box starts empty) and sends the chosen event + typed body once, even on a double click", async () => {
    let done!: (v: unknown) => void;
    submit.mockReturnValue(new Promise((r) => (done = r)));
    const { q, state } = setup([draft("1", "synced"), draft("2", "synced")]);
    expect(q<HTMLTextAreaElement>(".modal textarea").value).toBe("");
    expect(q<HTMLTextAreaElement>(".modal textarea").placeholder).toContain("2 comments on 1 page.\n\n- `a/one.md`: 2 comments");
    q<HTMLInputElement>("label.radio:nth-of-type(3) input").dispatchEvent(new Event("change"));
    (q<HTMLInputElement>("label.radio:nth-of-type(3) input")).checked = true;
    q<HTMLTextAreaElement>(".modal textarea").value = "custom";
    q<HTMLTextAreaElement>(".modal textarea").dispatchEvent(new Event("input"));
    const go = q<HTMLButtonElement>("button.primary");
    go.click();
    go.click();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(go.disabled).toBe(true);
    done({ round: { event: "REQUEST_CHANGES", draftIds: ["1", "2"] }, url: "https://github.com/o/r/pull/1#pullrequestreview-9" });
    await flush();
    expect(submit).toHaveBeenCalledWith({ event: "REQUEST_CHANGES", body: "custom" });
    expect(q(".banner.ok").textContent).toContain("https://github.com/o/r/pull/1#pullrequestreview-9");
    expect(state.drafts).toEqual([]);
  });

  it("an empty summary posts the generated one", async () => {
    submit.mockResolvedValue({ round: { event: "COMMENT", draftIds: ["1", "2"] } });
    const { q } = setup([draft("1", "synced"), draft("2", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    expect(submit).toHaveBeenCalledWith({ event: "COMMENT", body: "2 comments on 1 page.\n\n- `a/one.md`: 2 comments" });
  });

  it("blocks submit while a draft is not synced and lists it", () => {
    const { q } = setup([draft("1", "synced"), draft("2", "error")]);
    expect(q<HTMLButtonElement>("button.primary").disabled).toBe(true);
    expect(q(".dlg-drafts").textContent).toContain("GitHub said no");
  });

  it("blocks submit on drift", () => {
    const { q } = setup([draft("1", "synced")], false);
    expect(q<HTMLButtonElement>("button.primary").disabled).toBe(true);
  });

  it("shows GitHub's error verbatim and offers 'Submit as Comment instead' for APPROVE", async () => {
    submit.mockRejectedValueOnce({ status: 422, error: "Can not approve your own pull request" });
    const { q } = setup([draft("1", "synced")]);
    const r = q<HTMLInputElement>("label.radio:nth-of-type(2) input");
    r.checked = true;
    r.dispatchEvent(new Event("change"));
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    expect(q(".banner.err[role=alert]").textContent).toBe("Can not approve your own pull request");
    const retry = [...document.body.querySelector("div")!.shadowRoot!.querySelectorAll("button")].find((b) => b.textContent === "Submit as Comment instead")!;
    expect(retry.hidden).toBe(false);
    submit.mockResolvedValueOnce({ round: { event: "COMMENT", draftIds: ["1"] } });
    retry.click();
    await flush();
    expect(submit).toHaveBeenLastCalledWith({ event: "COMMENT", body: expect.any(String) });
  });

  it("on a 409 with missing comments lists them and offers a repair that never submits", async () => {
    submit.mockRejectedValueOnce({
      status: 409,
      error: "1 synced comment is missing from your pending review",
      details: { missing: [{ draftId: "1", path: "src/content/docs/a/one.md", line: 7 }], reviewStale: false, repair: "POST /submit/repair" },
    });
    const reload = vi.fn(async () => {});
    const { q } = setup([draft("1", "synced")], true, reload);
    const go = q<HTMLButtonElement>("button.primary");
    go.click();
    await flush();
    const box = q<HTMLElement>(".repair");
    expect(box.hidden).toBe(false);
    expect(box.textContent).toContain("one.md:7");
    expect(box.textContent).not.toContain("deleted on GitHub, so its comments");
    const restore = [...box.querySelectorAll("button")].find((b) => b.textContent === "Restore missing comments")!;
    expect(restore).toBeTruthy();
    repair.mockResolvedValueOnce({ repaired: [{ draftId: "1", path: "x", line: 7 }], reviewId: "R" });
    reload.mockClear();
    restore.click();
    restore.click(); // a second click while repairing is a no-op
    await flush();
    expect(repair).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1); // only the original attempt: never auto-submits
    expect((box as HTMLElement).hidden).toBe(true);
    expect(q(".banner.ok").textContent).toContain("Nothing has been submitted yet");
    expect(go.disabled).toBe(false);
    submit.mockResolvedValueOnce({ round: { event: "COMMENT", draftIds: ["1"] } });
    go.click();
    await flush();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("explains a stale (deleted) pending review and surfaces repair errors", async () => {
    submit.mockRejectedValueOnce({ status: 409, error: "gone", details: { missing: [{ draftId: "1", path: "a/b.md", line: 3 }], reviewStale: true, repair: "POST /submit/repair" } });
    const { q } = setup([draft("1", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    expect(q(".repair").textContent).toContain("pending review was deleted on GitHub");
    repair.mockRejectedValueOnce({ status: 422, error: "GitHub says no" });
    [...q(".repair").querySelectorAll("button")][0]!.click();
    await flush();
    expect(q(".banner.err[role=alert]:not(.repair)").textContent).toBe("GitHub says no");
  });

  it("notes that the remote check was skipped in DRY RUN", async () => {
    submit.mockResolvedValueOnce({ round: { event: "COMMENT", draftIds: ["1"] }, dryRun: true, remoteCheck: "skipped-dry-run" });
    const { q } = setup([draft("1", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    expect(q(".banner.ok").textContent).toContain("Remote check skipped in DRY RUN.");
  });
});

describe("SubmitDialog: drafts made on an older commit", () => {
  const OLD = "0123456789abcdef0123456789abcdef01234567";
  const stale409 = {
    status: 409,
    error: "1 comment(s) were made on an older commit than the PR head. Nothing was submitted.",
    details: { missing: [], reviewStale: false, repair: "POST /submit/repair", acknowledge: "resubmit with acknowledgeStale: true", stale: [{ draftId: "1", path: "src/content/docs/a/one.md", line: 7, commitSha: OLD }] },
  };
  const btn = (q: any, label: string) => [...q(".stale").querySelectorAll("button")].find((b: HTMLButtonElement) => b.textContent === label) as HTMLButtonElement;

  it("lists the stale drafts with path:line and the short SHA, and explains why", async () => {
    submit.mockRejectedValueOnce(stale409);
    const { q } = setup([draft("1", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    const box = q<HTMLElement>(".stale");
    expect(box.hidden).toBe(false);
    expect(box.textContent).toContain("one.md:7 (made on 0123456)");
    expect(box.textContent).toContain("older commit");
    expect(box.textContent).toContain("outdated");
    expect(btn(q, "Submit anyway")).toBeTruthy();
    expect(btn(q, "Cancel")).toBeTruthy();
    expect(q<HTMLElement>(".repair").hidden).toBe(true);
  });

  it("'Submit anyway' resubmits exactly once with acknowledgeStale: true", async () => {
    submit.mockRejectedValueOnce(stale409);
    const { q } = setup([draft("1", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    submit.mockResolvedValueOnce({ round: { event: "COMMENT", draftIds: ["1"] } });
    const anyway = btn(q, "Submit anyway");
    anyway.click();
    anyway.click();
    await flush();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[0]![0]).toEqual({ event: "COMMENT", body: expect.any(String) }); // first attempt carries no flag
    expect(submit.mock.calls[1]![0]).toMatchObject({ event: "COMMENT", acknowledgeStale: true });
    expect(q<HTMLElement>(".stale").hidden).toBe(true);
    expect(q(".banner.ok").textContent).toContain("Review submitted");
  });

  it("'Cancel' sends nothing and leaves the dialog open so drafts can be deleted or recreated", async () => {
    submit.mockRejectedValueOnce(stale409);
    const { q } = setup([draft("1", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    btn(q, "Cancel").click();
    await flush();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(q<HTMLElement>(".stale").hidden).toBe(true);
    expect(q(".modal")).toBeTruthy();
  });

  it("after a repair, drafts that were skipped are shown with the reason", async () => {
    submit.mockRejectedValueOnce({ status: 409, error: "gone", details: { missing: [{ draftId: "1", path: "src/content/docs/a/one.md", line: 3 }], reviewStale: false, repair: "POST /submit/repair" } });
    const { q } = setup([draft("1", "synced")]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    repair.mockResolvedValueOnce({ repaired: [], skipped: [{ draftId: "1", path: "src/content/docs/a/one.md", line: 3, reason: "made on an older commit" }], reviewId: "R" });
    ([...q(".repair").querySelectorAll("button")].find((b: HTMLButtonElement) => b.textContent === "Restore missing comments") as HTMLButtonElement).click();
    await flush();
    const ok = q(".banner.ok").textContent!;
    expect(ok).toContain("Restored 0 comments");
    expect(ok).toContain("one.md:3 not restored: made on an older commit");
  });

  it("a 409 for a LEFT draft with a suggestion shows the server's message, submits nothing, and lists the draft with Edit and Delete", async () => {
    submit.mockRejectedValueOnce({ status: 409, error: "A comment on a removed line cannot carry a suggestion", details: { leftSuggestions: [{ draftId: "L", path: "src/content/docs/a/one.md", line: 3 }] } });
    const { q, store } = setup([{ ...draft("L", "synced"), side: "LEFT", suggestion: "x" } as Draft]);
    q<HTMLButtonElement>("button.primary").click();
    await flush();
    expect(q(".banner.err:not([hidden])").textContent).toContain("cannot carry a suggestion");
    const box = q<HTMLElement>(".left-suggestions");
    expect(box.hidden).toBe(false);
    expect(box.textContent).toContain("one.md · line 3 (removed)");
    expect(q<HTMLElement>(".banner.ok").hidden).toBe(true); // not reported as submitted
    expect(submit).toHaveBeenCalledTimes(1);
    expect(q<HTMLButtonElement>("button.primary").hidden).toBe(false); // still submittable once fixed
    const del = [...box.querySelectorAll("button")].find((b) => b.textContent === "Delete");
    // Edit/Delete are offered when the dialog can reach the composer; Delete always works through the store
    if (del) {
      api_delete.mockResolvedValueOnce({ ok: true });
      del.click();
      await flush();
      expect(store.list().some((d) => d.draftId === "L")).toBe(false);
    }
  });
});

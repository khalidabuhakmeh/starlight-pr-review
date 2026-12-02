// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import type { Draft } from "../src/shared/types.js";

vi.mock("../src/client/api.js", () => ({ api: { submit: vi.fn(), repair: vi.fn() }, isMock: () => false }));
const { SubmitDialog, draftCounts } = await import("../src/client/submit.js");
const { DraftStore } = await import("../src/client/drafts.js");

const d = (kind: Draft["kind"], suggestion?: string): Draft => ({ draftId: Math.random().toString(), path: "src/content/docs/a/one.md", startLine: 1, endLine: 1, kind, body: "b", ...(suggestion !== undefined ? { suggestion } : {}), commitSha: "x", createdAt: "t", status: "synced" }) as Draft;

function open(drafts: Draft[]) {
  const state = { pr: { number: 12, author: "alice" }, viewer: { login: "bob" }, dryRun: false, drift: { ok: true }, files: [], drafts, rounds: [] } as unknown as ApiState;
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const shadow = host.attachShadow({ mode: "open" });
  const dlg = new SubmitDialog({ shadow, drafts: new DraftStore(() => state), getState: () => state, reloadState: async () => {}, writable: () => true } as any);
  dlg.open();
  return shadow;
}

describe("submit dialog copy", () => {
  it("summarises drafts as comments · suggestions · replies", () => {
    expect(draftCounts([d("line"), d("line", "x"), d("file")])).toBe("3 comments · 1 suggestion");
    expect(draftCounts([d("line"), d("reply"), d("reply")])).toBe("1 comment · 2 replies");
    expect(draftCounts([d("line")])).toBe("1 comment");
  });
  it("states who it posts as and whom it notifies, and gives each choice a one-line consequence", () => {
    const sh = open([d("line"), d("line", "x"), d("file")]);
    expect(sh.querySelector(".consequence")!.textContent).toBe("Posts as @bob on #12 · notifies @alice");
    expect(sh.querySelector(".dlg-drafts")!.textContent).toContain("3 comments · 1 suggestion");
    const choices = [...sh.querySelectorAll("label.choice")];
    expect(choices.map((c) => c.querySelector("strong")!.textContent)).toEqual(["Comment", "Approve", "Request changes"]);
    for (const c of choices) expect(c.querySelector("small")!.textContent!.length).toBeGreaterThan(10);
    expect(sh.querySelector(".choice-approve small")!.textContent).toContain("own PR");
  });
  it("has no phase placeholder text, and submitting with 0 drafts stays possible and says it posts only the summary", () => {
    const sh = open([]);
    expect(sh.textContent).not.toMatch(/later phase|\(P2\)|\(P3\)/);
    expect(sh.querySelector(".dlg-drafts")!.textContent).toContain("This posts only the summary");
    expect(sh.querySelector<HTMLButtonElement>(".modal button.primary")!.disabled).toBe(false);
  });
});

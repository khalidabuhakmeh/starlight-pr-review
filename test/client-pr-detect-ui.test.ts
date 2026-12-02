// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { describeCheckout, noPrDetails, renderNoPr, renderSwitchNotice, switchNoticeText } from "../src/client/pr-detect-ui.js";
import type { CheckoutStatus, NoPrDetails } from "../src/shared/api.js";

const details: NoPrDetails = { code: "no-pr", repo: "o/r", branch: "scratch", head: "a".repeat(40), tried: ["PR_REVIEW_PR is not set", "open PRs for commit aaaaaaa: none"], candidates: [] };
const st = (o: Partial<CheckoutStatus> = {}): CheckoutStatus => ({ branch: "other", head: "b".repeat(40), changed: true, pr: { number: 30, headRefName: "other", url: "u" }, reviewing: 12, pinned: false, checkedAt: "t", ...o });

describe("no-PR empty state", () => {
  it("recognizes only the 422 no-pr error", () => {
    expect(noPrDetails({ status: 422, error: "x", details })).toBe(details);
    expect(noPrDetails({ status: 502, error: "x", details })).toBeNull();
    expect(noPrDetails({ status: 422, error: "x", details: { code: "other" } })).toBeNull();
    expect(noPrDetails(undefined)).toBeNull();
  });
  it("shows the reason, the checkout, what was tried and the three ways out", () => {
    const el = renderNoPr(details, async () => {});
    const t = el.textContent!;
    expect(t).toContain("No pull request found");
    expect(t).toContain("branch scratch at aaaaaaa");
    expect(t).toContain("PR_REVIEW_PR is not set");
    expect(t).toContain("open PRs for commit aaaaaaa: none");
    expect(t).toContain("Push the branch and open a PR");
    expect(t).toContain("PR_REVIEW_PR=<number>");
    expect(t).toContain("npx starlight-pr-review <number>");
    expect(el.querySelector("button")!.textContent).toBe("Retry");
  });
  it("detached HEAD wording and ambiguous candidates", () => {
    expect(describeCheckout(null, "c".repeat(40))).toBe("detached HEAD at ccccccc");
    const t = renderNoPr({ ...details, branch: null, candidates: [8, 9], candidateInfo: [{ number: 8, title: "A", base: "main", headRepo: "o/r" }, { number: 9, title: "B", base: "dev", headRepo: null }] }, async () => {}).textContent!;
    expect(t).toContain("#8 A (base main, from o/r)");
    expect(t).toContain("#9 B (base dev)");
    expect(t).toContain("PR_REVIEW_PR=<number>");
  });
  it("Retry runs detection once per click, and is disabled while it runs", async () => {
    let release!: () => void;
    const onRetry = vi.fn(() => new Promise<void>((r) => (release = r)));
    const el = renderNoPr(details, onRetry);
    const b = el.querySelector("button")!;
    b.click();
    b.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(b.disabled).toBe(true);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.disabled).toBe(false);
  });
});

describe("branch switch notice", () => {
  it("no notice when nothing changed, when pinned, on a lookup error, or when the new branch is the same PR", () => {
    expect(switchNoticeText(null, 0)).toBeNull();
    expect(switchNoticeText(st({ changed: false }), 0)).toBeNull();
    expect(switchNoticeText(st({ pinned: true }), 0)).toBeNull();
    expect(switchNoticeText(st({ error: "x", pr: null }), 0)).toBeNull();
    expect(switchNoticeText(st({ pr: { number: 12, headRefName: "x", url: "u" } }), 0)).toBeNull();
  });
  it("another PR", () => {
    expect(switchNoticeText(st(), 0)).toBe("You switched to branch other (PR #30). Reload to review it.");
  });
  it("no PR on the new branch", () => {
    expect(switchNoticeText(st({ pr: null, branch: "scratch" }), 0)).toContain("You switched to branch scratch, which has no open PR");
  });
  it("mentions that unsent drafts are kept for the original PR", () => {
    expect(switchNoticeText(st(), 1)).toContain("Your 1 unsent draft is kept for PR #12.");
    expect(switchNoticeText(st(), 3)).toContain("Your 3 unsent drafts are kept for PR #12.");
  });
  it("detached commit", () => {
    expect(switchNoticeText(st({ branch: null, pr: null }), 0)).toContain("commit bbbbbbb");
  });
  it("has a Reload button that runs once", async () => {
    const onReload = vi.fn(async () => {});
    const el = renderSwitchNotice("hi", onReload);
    el.querySelector("button")!.click();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(el.getAttribute("role")).toBe("status");
  });
});

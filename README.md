# starlight-pr-review

Review documentation pull requests on the **rendered** [Starlight](https://starlight.astro.build) site. Run your docs
site in `astro dev` with a PR checked out, read the changed pages as readers will see them, comment on them, suggest
edits, resolve threads, and sync everything into your own *pending* GitHub review. It is a dev-only plugin plus a CLI
that sets the PR up for you.

![A docs page with the review drawer open beside it: the current change is highlighted on the page and every change in the drawer shows its status](https://raw.githubusercontent.com/khalidabuhakmeh/starlight-pr-review/main/docs/images/review-drawer-light.webp)

## Security model

Reviewing a PR means running it, so read this first.

- **Dev-only.** The plugin does nothing in `astro build` or `astro preview`, and a build guard (`npm run test:build-guard`) checks that no plugin code reaches the output. Set `PR_REVIEW=0` to switch it off in dev too.
- **Loopback-only API.** The review API listens on the dev server's address and stays disabled unless that address is loopback. Every request needs a per-session secret.
- **GitHub access goes through `gh`.** Every GitHub call is a `gh api` call made with your own `gh` login. The plugin never holds, reads or stores a token, and request bodies go to `gh` over stdin.
- **Writes go only to your own pending review.** Comments and suggestions are added to your pending review on the PR. Nothing is submitted until you press Submit review.
- **`--dry-run`.** With `--dry-run` (CLI) or `PR_REVIEW_DRY_RUN=1`, the plugin never writes to GitHub. It does **not** sandbox the PR: the PR's own site code (Astro config, integrations, components) still runs on your machine with your access.
- **Trust gate (CLI).** A PR is trusted when it comes from a branch in the same repository, or when its author is `OWNER`, `MEMBER` or `COLLABORATOR`. Anything else is refused unless you pass `--allow-untrusted-code` and confirm (type the PR number, or set `PR_REVIEW_ALLOW_UNTRUSTED=<number>` when there is no terminal). If the CLI cannot determine trust, it refuses. For an untrusted PR that you allow, `GH_TOKEN` and `GITHUB_TOKEN` are removed from the environment of the processes it starts, but the PR's code can still run `gh` as you. Review outsider PRs in a container or Codespace, or on github.com.
- **Dependencies install with `npm ci --ignore-scripts`.** Install scripts do not run. The PR's `astro.config.*` and integrations still do.

See [SECURITY.md](./SECURITY.md) to report a vulnerability.

## Requirements

- Node.js >= 22
- `astro` ^7.0.2 and `@astrojs/starlight` >=0.41 <1 (peer dependencies of your site)
- The [GitHub CLI](https://cli.github.com) (`gh`), installed and logged in (`gh auth login`)

GitHub Enterprise works through `gh`'s host config (`gh auth login --hostname <host>`). The host comes from `GH_HOST`, else the `origin` remote of your checkout. macOS, Linux and Windows all work natively.

## Quick start

### CLI: review any PR

From a checkout of your docs repository:

```sh
npx starlight-pr-review [pr-number] [--repo owner/name] [--site <dir>] [--dry-run]
```

The PR number is optional. Without it, the CLI finds the open PR of the branch your checkout is on (`gh pr view`, then GitHub's list of PRs with that head branch). On a detached HEAD, or when the branch has no PR, it looks for the open PR whose head is your `HEAD` commit, else the single open PR that contains it (with several, the one whose head branch matches). It prints which PR it picked and why, then continues as below:

```text
Reviewing #12 (open PR for branch feature/x)
```

If it finds none, it stops and lists what it tried, and tells you to pass a number or push the branch and open a PR. It never guesses between several candidates.

It fetches the PR head, adds a throwaway git worktree under `~/.cache/pr-review` (your checkout is never switched or modified), runs `npm ci --ignore-scripts` there, writes a generated `astro.review.config.mjs` that wraps your site's config and loads this package from outside the worktree, then starts `astro dev` on the first free port from 4400 and prints the URL. Open the PR's changed pages and the review UI is there.

| Flag | Meaning |
| --- | --- |
| `--repo owner/name` | Repository that owns the PR. Default: `PR_REVIEW_REPO`, else your `origin` remote. |
| `--site <dir>` | Directory holding `astro.config.*`, relative to the repo root (no `..`, no symlinks). Default: detected in your checkout (current directory, else repo root, else the only first-level subdirectory with a config). |
| `--port <n>` | Dev server port. Default: first free port from 4400. |
| `--refresh` | Re-fetch the PR head and reset the worktree to it. |
| `--dry-run` | The plugin never writes to GitHub (sets `PR_REVIEW_DRY_RUN=1`). See the security model. |
| `--allow-untrusted-code` | Allow a PR that fails the trust gate, after confirmation. |
| `--repo-config-from=pr\|local` | Which copy of the [repo config](#cli-repo-config) to load. Default `pr`. `local` uses the file from your checkout. |
| `--no-repo-config` | Do not load any repo config. |
| `--ignore-lock` | Accepted for compatibility; `astro dev` is always started with `--ignore-lock`. |
| `--print-only` | Print every command without running it. |
| `--clean <n>` | Remove the worktree and fetched ref of PR `n`. |
| `-h`, `--help` | Show help. |

Environment: `PR_REVIEW_REPO` (same as `--repo`), `PR_REVIEW_CACHE` (worktree cache, default `~/.cache/pr-review`), `PR_REVIEW_ALLOW_UNTRUSTED` (confirmation without a terminal), `GH_HOST`. The CLI sets `PR_REVIEW_PR` and `PR_REVIEW_REPO` for the dev server.

<a id="cli-repo-config"></a>
#### Repo config for CLI runs

To give the CLI your adapter without wiring the plugin into `astro.config`, add a file named exactly `starlight-pr-review.config.mjs` (or `.js`, `.mts`, `.ts`) to the site directory. Its default export holds the plugin options the CLI honours, `adapter` and `sidebar`:

```js
// docs/starlight-pr-review.config.mjs
import { myAdapter } from "./src/review/adapter.mjs";

export default {
  adapter: myAdapter,
};
```

The generated `astro.review.config.mjs` imports this file and passes it to `prReview(...)`. If your own `astro.config` already registers the plugin, that registration (and its adapter) still wins and the CLI's stays inert. Other file names are ignored, and two candidate files in one directory is an error.

**This file is code and runs as you**, so it is treated like the PR's own code:

- **Default (`--repo-config-from=pr`):** the PR's copy is used, only when the PR passed the trust gate (same-repo branch, or an `OWNER`, `MEMBER` or `COLLABORATOR` author), or you explicitly allowed it with `--allow-untrusted-code`. A PR that fails the gate is refused before anything is read.
- **`--repo-config-from=local`:** your checkout's copy is used instead, whatever the PR contains. This is the safe choice for an untrusted PR you still want to review: the PR's own file is never loaded. (The PR's `astro.config` and components still run, so keep reading the security model.) The local file is imported in place by absolute file URL, not copied: nothing is written, and its relative imports and packages resolve from your checkout.
- **`--no-repo-config`:** load no repo config at all.
- The CLI always prints the file it uses before starting the server, with its path relative to the repo, which copy it is, and its sha256 (of the file as it was when the CLI resolved it, just before the server imports it): `repo config: docs/starlight-pr-review.config.mjs (PR copy) sha256 <hex>`.
- A symlink at the file or at any parent directory below the checkout or worktree root is refused (system symlinks above the root, such as `/var` or `/tmp`, are not an issue).
- The default export is validated when the server loads it: it must be an object, `adapter` must match the adapter shape (functions where functions are expected, strings for `previewUrl`, `theme.accent`, `client`, and so on) and `sidebar` must be an array. A mistake stops the CLI with an error naming the file and the field. Unknown keys only produce a warning (likely typos).
- `--allow-untrusted-code` also lets the PR's repo config run. Add `--repo-config-from=local` to use your own copy instead.
- Changes to the file in a PR are also listed in the "changes build or runtime code" notice.

### Integration: review your own branch

Add the plugin to Starlight's `plugins` in your site config:

```js
// astro.config.mjs
import starlight from "@astrojs/starlight";
import { starlightPrReview } from "starlight-pr-review";
import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [
    starlight({
      title: "My Docs",
      plugins: [starlightPrReview()],
    }),
  ],
});
```

Run `astro dev` on a branch that has an open PR. The plugin finds the repo from `PR_REVIEW_REPO`, else `gh repo view`, else the `origin` remote. It finds the PR in this order: `PR_REVIEW_PR`; `gh pr view` for the current branch; GitHub's open PRs whose head is the current branch; then, for a detached HEAD or a branch without a PR, the open PR for your `HEAD` commit (`GET /repos/{owner}/{repo}/commits/{sha}/pulls`: the PR whose head is that commit, else the single open PR containing it, else the one whose head branch matches). Set either variable if detection fails, for example `PR_REVIEW_PR=123 npx astro dev`.

If no PR is found, the drawer shows an empty state with the branch or commit, what was tried and how to fix it (push the branch and open a PR, set `PR_REVIEW_PR`, or run the CLI with a number), plus a **Retry** button. Detection runs once per page load and when you press Retry (a "no PR" answer is remembered for 10 seconds), never in a loop.

If you switch branches while the server runs, the drawer notices (a local `git` read every 15 seconds; GitHub is asked once per change) and shows a notice such as "You switched to branch X (PR #Y). Reload to review it." with a **Reload** button. It never switches on its own. Unsent drafts stay with the PR they were written for. With `PR_REVIEW_PR` set (and always with the CLI, which pins the PR) branch changes are not watched. It does nothing in `astro build`.

Running `astro dev` this way is not a dry run. Set `PR_REVIEW_DRY_RUN=1` for one.

If a site registers the plugin itself, the CLI's own registration stays inert and the site's adapter is used.

### Plain Astro integration

Without Starlight's plugin system, the default export is the underlying Astro integration. You lose the sidebar-based section labels unless you pass `sidebar` yourself:

```js
import prReview from "starlight-pr-review";

export default defineConfig({
  integrations: [starlight({ title: "My Docs", sidebar }), prReview({ adapter, sidebar })],
});
```

## Using the review UI

In dev, the Astro dev toolbar gets a **PR Review** app. Turn it on to open the review drawer. By default the drawer floats over the page; **Dock** makes the page reflow beside it.

![The diff modal showing a changed line in a docs page, with Prev, Next and Show on page actions](https://raw.githubusercontent.com/khalidabuhakmeh/starlight-pr-review/main/docs/images/diff-modal.webp)

The drawer also follows the site theme:

![The same review drawer in the dark theme](https://raw.githubusercontent.com/khalidabuhakmeh/starlight-pr-review/main/docs/images/review-drawer-dark.webp)

- **File list.** The drawer lists the PR's changed files, grouped by section, with a status for each: Added, Modified, Renamed, Deleted and so on. Files you have not reviewed sit under *To review*; **viewed** files move to a collapsed *Viewed* group. Mark a file or an individual change as viewed from the list or the floating bar next to the highlighted change.
- **Current change.** The change you are on is highlighted on the rendered page. `j` and `k` move to the next and previous change, across files.
- **Diff modal.** Open a change's source diff (`d`). It has **Show on page** (scrolls to and highlights the rendered result), **Wrap lines**, **Side-by-side**, and `j`/`k` to step through changes.
- **Comments and suggestions.** Comment on a change or on code lines (`c`), or choose **Suggest a change** to propose replacement text. Suggestions become GitHub ```` ```suggestion ```` blocks. Suggestions are not available on removed lines.
- **Threads.** Existing review threads show beside the page. Reply to one, or resolve and unresolve it, when GitHub says you may.
- **Submit.** Review your drafts, write a summary, choose Comment, Approve or Request changes, and submit. Until then everything sits in your pending review.

| Key | Action |
| --- | --- |
| `j` / `k` | Next / previous change |
| `v` | Toggle viewed on the current change |
| `V` | Toggle viewed on the current file |
| `c` | Comment on the current change |
| `d` | Open the diff of the current change |
| `h` | Highlight the current change again |
| `?` | Show keyboard shortcuts |
| `Esc` | Close the open diff, composer or dialog |

Shortcuts are ignored while you type in a field, with Ctrl, Cmd or Alt held, or while a dialog (including Starlight search) is open.

## Customizing for your site

Pass an `adapter` to `starlightPrReview({ adapter })` or `prReview({ adapter })`. Every hook is optional. The full types are in [`src/adapters/types.ts`](./src/adapters/types.ts) and are exported (`PrReviewAdapter`, `ClientAdapter`, `PrReviewTheme`, `SectionLabelContext`, `PreviewUrlContext`).

```ts
import type { PrReviewAdapter, ClientAdapter, PrReviewOptions, PrReviewTheme } from "starlight-pr-review";
```

The runtime exports are the default `prReview` integration and `starlightPrReview`; everything else is internal.

### Server hooks

These run in your Astro config, so they can be plain data or functions.

| Hook | What it does | Default |
| --- | --- | --- |
| `sectionLabel(ctx)` | Label of a section folder in the file list. Return `undefined` to use `ctx.fallback`. `ctx` has `folder`, `name`, `fallback`, `sidebarLabel`, `contentPrefix` and `readFile(path)`, which reads a file at the PR head. | The Starlight sidebar group that autogenerates the folder, else the prettified folder name. |
| `labelCasing` | Casing overrides for folder names, keyed by the folder as on disk. | none |
| `previewUrl` | Where a page is previewed for the PR: a pattern with `{pr}` and `{path}`, or a function of `{ pr, route, path, anchor }`. | none |
| `theme` | `{ accent, font }`, any CSS values. | `var(--sl-color-accent)` and Starlight's font |
| `client` | Path (relative to the project root) or package specifier of a client module, see below. | none |

```js
starlightPrReview({
  adapter: {
    labelCasing: { api: "API", cli: "CLI" },
    sectionLabel: async ({ folder, readFile, fallback }) => {
      const meta = await readFile(`${folder}/_meta.json`);
      return meta ? JSON.parse(meta).title : undefined; // undefined keeps the default
    },
    previewUrl: "https://pr-{pr}.preview.example.com/{path}",
  },
});
```

### Client module

Hooks that run in the browser cannot be serialised, so they live in a module you name with `client`. Its default export is a `ClientAdapter`. It is loaded in the page by the dev integration only.

```js
starlightPrReview({ adapter: { client: "./src/pr-review-client.ts" } });
```

| Hook | What it does | Default |
| --- | --- | --- |
| `hiddenVariantLabel(el)` | If `el` is a variant block (such as a tab panel) that is hidden right now, return the label shown for changes inside it; otherwise `undefined`. | A hidden `[role="tabpanel"]` inside `starlight-tabs`, labelled `In tab <name>`. |
| `observeVariantChanges(onChange)` | Call `onChange` whenever which variant blocks are hidden changes. Return an unsubscribe function. | A MutationObserver on Starlight tab panels' `hidden` attribute. |
| `revealHiddenVariant(el)` | Make the variant block around `el` visible so **Show on page** can highlight it. Must be synchronous. | Clicks the tab that controls the hidden Starlight `<Tabs>` panel. |
| `codeLineSelector` | CSS selector of the rendered lines of a code block. | `".ec-line"` (Expressive Code) |
| `codeLineOffset(totalSourceLines, renderedLineCount)` | How many leading source lines of a code block are not rendered. | `totalSourceLines - renderedLineCount` |

Example: a site with a version picker that hides content for other versions, using a `data-variant` attribute on a wrapper and a `<select id="version-picker">`:

```ts
// src/pr-review-client.ts
import type { ClientAdapter } from "starlight-pr-review";

const select = () => document.querySelector<HTMLSelectElement>("#version-picker");

const adapter: ClientAdapter = {
  hiddenVariantLabel(el) {
    const version = el.getAttribute("data-variant");
    if (!version || version === select()?.value) return undefined;
    return `In version ${version}`;
  },
  observeVariantChanges(onChange) {
    const s = select();
    s?.addEventListener("change", onChange);
    return () => s?.removeEventListener("change", onChange);
  },
  revealHiddenVariant(el) {
    const version = el.closest("[data-variant]")?.getAttribute("data-variant");
    const s = select();
    if (version && s) {
      s.value = version;
      s.dispatchEvent(new Event("change", { bubbles: true }));
    }
  },
};

export default adapter;
```

### Theme tokens

`theme.accent` and `theme.font` set the drawer's `--prr-accent` and `--prr-font`. Anything you leave out follows Starlight (`--sl-color-accent`, `--sl-font`), so light and dark themes work without configuration.

```js
adapter: { theme: { accent: "#7c3aed", font: "Inter, sans-serif" } }
```

## Troubleshooting

- **"GitHub CLI not found" or "not logged in".** Install `gh` and run `gh auth login` (add `--hostname <host>` for GitHub Enterprise). The plugin logs one message and shows it in the panel.
- **"review API DISABLED: dev server is bound to ... (non-loopback)".** The API only runs on a loopback address. Start the dev server without `--host`, or with a loopback `server.host`.
- **"Refusing to run PR": untrusted.** The PR is from a fork and its author is not `OWNER`, `MEMBER` or `COLLABORATOR`. Read the security model, then pass `--allow-untrusted-code` if you accept it.
- **Stale renders.** If a page does not reflect the PR head, delete `.astro/` in the site directory (in the worktree, `~/.cache/pr-review/<owner>-<repo>-pr-<n>/<site>/.astro`) and restart. `--refresh` re-fetches the PR head.
- **Port in use.** The CLI picks the first free port from 4400. With `--port <n>` it exits if that port is taken.
- **Could not resolve the repo or PR.** Pass `--repo owner/name`, or set `PR_REVIEW_REPO` and `PR_REVIEW_PR`.
- **Windows.** The plugin and CLI work natively. The tests create symlinks, so run them with Developer Mode enabled (or as administrator). File modes `0o600`/`0o700` have no effect on Windows; files rely on the default ACLs of your profile or project directory.
- **Leftovers.** `npx starlight-pr-review --clean <n>` removes the worktree and the fetched ref (`refs/pr-review/...`) of a PR.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). To try your changes against a real PR:

```sh
npm run sample -- <pr> --repo owner/name
```

It runs the PR with this repository's plugin source, always in dry-run mode, on port 4401 by default.

## License

MIT. See [LICENSE](./LICENSE).

# Changelog

All notable changes to this project are documented here, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

## [0.2.1] - 2026-12-03

### Changed

- Marking files viewed is faster. A burst of toggles goes to GitHub as one batched request: 10 files take about 1.4 s instead of 4.2 s.
- Viewed toggles are kept until the server confirms them, even if you leave the page. The next page sends anything still pending. If another page or tab changed the same file in the meantime, you get a "not saved" notice and the current state. One change never silently replaces the other.
- In the review drawer, the `old → new` line for a renamed file now uses the full row width. Each path is shortened with a real ellipsis, cut between whole characters. File names stay whole whenever they fit. The full paths are still in the tooltip and in the text screen readers announce.

## [0.2.0] - 2026-12-02

### Breaking

- The package entry now exports only the default integration (`prReview`) and `starlightPrReview` at runtime. The undocumented internal helpers (`CLIENT_ADAPTER_ID`, `TOOLBAR_APP_ID`, `clientAdapterModuleSource`, `computeContentPrefix`, `findWorkspaceRoot`, `resetRegistrations`, `shortPathWarning` and `viteFsPath`) are no longer exported. The adapter types are still exported: `PrReviewOptions`, `PrReviewAdapter`, `ClientAdapter`, `PrReviewTheme`, `SectionLabelContext` and `PreviewUrlContext`.

### Added

- `h` highlights the current change again, on the page and in the diff modal. It doesn't change which change is current, and it opens a hidden tab or collapsed `<details>` first.
- A repo config file for CLI runs: `starlight-pr-review.config.{mjs,js,mts,ts}` in the site directory supplies `adapter` and `sidebar` without touching `astro.config`. It is code, so it follows the trust gate: the PR's copy is used only for trusted PRs (or with `--allow-untrusted-code`). `--repo-config-from=local` uses your checkout's copy instead, and `--no-repo-config` turns it off. The CLI prints which file it uses and its sha256, and an invalid config fails with an error that names the field.
- Drawer groups follow the site's sidebar order when the site uses `starlightPrReview()`.
- Screenshots in the README.

### Changed

- On short viewports (700px tall or less), the drawer header is denser, so the file list starts higher. Progress is shown once.
- Long renames show `old → new` on their own line, with a middle ellipsis that keeps both file names readable.
- Dock no longer depends on Starlight's header markup. It adjusts only real site headers (`header`, `nav` or `role="banner"`) and checks again after each navigation. Announcement and cookie bars are left alone.
- In the diff modal, Tab order follows the layout (toolbar, diff, then composer) when the comment composer is open beside the drawer.

### Fixed

- At the drawer's minimum width, the viewed count and the filter row's "Current page" button no longer clip.

## [0.1.0] - 2026-12-02

First public release.

### Added

- Dev-only Starlight plugin (`starlightPrReview`) and Astro integration (default export) for reviewing documentation pull requests on the rendered site. Nothing is added to `astro build` output.
- `starlight-pr-review` CLI: opens a PR in a throwaway worktree and starts the dev server there with the plugin loaded.
- Comments and suggestions on rendered pages, synced to your own pending GitHub review through the `gh` CLI.
- A review drawer with viewed state, teammates' threads (reply and resolve), image and text previews, and a calm, Starlight-native look in light and dark.
- Loopback-only review API, a trust gate for PRs from outside contributors, and a build guard that keeps the plugin out of production output.
- Site adapter option (`PrReviewAdapter`, `ClientAdapter`, theme) for site-specific behaviour, with exported types.
- Double-registration guard: if a site registers the plugin itself, the CLI's own registration stays inert and the site's adapter is used.
- Defaults to the pull request for the current branch (or the HEAD commit when detached); `npx starlight-pr-review` needs no PR number on a PR branch. Ambiguous matches are listed, never guessed.
- Source diff modal with wrap and side-by-side views, `j`/`k` navigation across changes and files, and "Show on page".
- Current-change highlight in the drawer that follows the page as you read, with keyboard shortcuts acting on the highlighted change.
- All GitHub access goes through `gh`, so GitHub Enterprise hosts work and the plugin never holds a token.
- Native Windows, macOS and Linux support.
- `npm run check:neutral` to keep the package site-agnostic, and `scripts/pack-smoke.mjs`, which installs the packed tarball into a fresh Starlight site with npm and pnpm.

### Requirements

- Node 22 or newer, `astro` 7.0.2 or newer within 7.x, `@astrojs/starlight` 0.41.0 or newer, and the GitHub CLI (`gh`) for GitHub access.

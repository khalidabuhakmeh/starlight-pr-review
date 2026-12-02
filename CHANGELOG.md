# Changelog

All notable changes to this project are documented here, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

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

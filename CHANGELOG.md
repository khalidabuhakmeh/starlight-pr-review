# Changelog

All notable changes to this project are documented here, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

## [0.1.0] - Unreleased

First public release (draft; set the date when publishing).

### Added

- Dev-only Starlight plugin (`starlightPrReview`) and Astro integration (default export) for reviewing documentation pull requests on the rendered site. Nothing is added to `astro build` output.
- `starlight-pr-review` CLI: opens a PR in a throwaway worktree and starts the dev server there with the plugin loaded.
- Comments and suggestions on rendered pages, synced to your own pending GitHub review through the `gh` CLI.
- Rendered-page diffs, viewed state, thread resolution and a review drawer.
- Loopback-only review API, a trust gate for PRs from outside contributors, and a build guard that keeps the plugin out of production output.
- Site adapter option (`PrReviewAdapter`, `ClientAdapter`, theme) for site-specific behaviour, with exported types.
- Double-registration guard: if a site registers the plugin itself, the CLI's own registration stays inert and the site's adapter is used.
- `npm run check:neutral` to keep the package site-agnostic, and `scripts/pack-smoke.mjs`, which installs the packed tarball into a fresh Starlight site with npm and pnpm.

### Requirements

- Node 22 or newer, `astro` 7.0.2 or newer within 7.x, `@astrojs/starlight` 0.41.0 or newer, and the GitHub CLI (`gh`) for GitHub access.

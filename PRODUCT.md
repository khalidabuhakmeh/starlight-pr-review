# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Documentation maintainers reviewing a pull request against a locally running Starlight dev site, inline on the rendered pages.

## Product Purpose
A dev-only Astro/Starlight plugin. A drawer and panel on the dev site list changed files, show text and image diffs, take inline comments and threads, track viewed files, and build a review submission (dry run with `--dry-run`, `PR_REVIEW_DRY_RUN=1`, or always in the local sample).

## Design context (inferred from the brief, not interviewed)
- Starlight-native and neutral: Starlight tokens (`--sl-*`), font `var(--sl-font)`.
- Accent is `--prr-accent`, defaulting to `var(--sl-color-accent)`. Light and dark themes must both work.
- No brand fonts or brand colours.
- Mode: Operate (task UI). Scanability and consistency over expression.

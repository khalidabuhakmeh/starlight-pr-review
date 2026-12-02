# Releasing

Publishing is a manual, maintainer-only step. The repository ships with `"private": true` and version `0.0.0` so nothing
can be published by accident; the steps below flip that deliberately.

## Prerequisites

- An npm account with permission to publish `starlight-pr-review`, with two-factor authentication on.
- Node 22 or newer and a clean checkout of `main` with passing CI.
- `pnpm` on your PATH (the pack smoke test installs the package with both npm and pnpm).

## Before every release

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run check:neutral      # must report 0
node scripts/smoke-dev.mjs
node scripts/pack-smoke.mjs   # packs the tarball and installs it into a fresh Starlight site with npm and pnpm
npm pack --dry-run            # review the file list: dist, src/client, src/shared, src/adapters, src/cli, bin, docs only
```

## Protect `main` and release tags (once, after creating the repository)

The release workflow publishes whatever a `v*` tag points at, so lock down who can create tags and what can reach `main`:

1. **Protect `main`**: Settings → Rules → Rulesets → New branch ruleset targeting `main`. Require a pull request and passing status checks (the CI workflow), and block force pushes and deletions.
2. **Protect release tags**: Settings → Rules → Rulesets → New tag ruleset targeting `v*`. Restrict creations, updates and deletions, with only repository admins on the bypass list.

The publish job also refuses any tag whose commit is not on `main` (`git merge-base --is-ancestor`), so a tag on an unreviewed branch fails before anything is published.

## First publish (0.1.0)

Trusted publishing can only be configured for a package that already exists on npm, so the first version is published by hand.

1. Move the `[Unreleased]` entries in `CHANGELOG.md` under `## [0.1.0] - YYYY-MM-DD` and commit.
2. In `package.json`, remove `"private": true` and set `"version": "0.1.0"`. Commit (`Release 0.1.0`).
3. Log in and publish from your machine:
   ```sh
   npm login
   npm publish --access public
   ```
   (`publishConfig` already sets `access: public` and `provenance: true`. Provenance only works from a supported CI
   provider, so for this one manual publish add `--provenance=false`.)
4. Tag and push: `git tag v0.1.0 && git push origin main v0.1.0`, then create a GitHub release for the tag.
   The release workflow will see that `0.1.0` is already on the registry and skip publishing.

## Set up trusted publishing (once, after the first publish)

On npmjs.com, open the package, then **Settings → Trusted Publisher → GitHub Actions**, and enter:

- Organization or user: `khalidabuhakmeh`
- Repository: `starlight-pr-review`
- Workflow filename: `release.yml`
- Environment: leave empty (the workflow does not use one)

Optionally, under **Publishing access**, require two-factor authentication and disallow tokens. No `NPM_TOKEN` secret is needed.

## Later releases

1. Update `CHANGELOG.md` and bump the version: `npm version 0.1.1 --no-git-tag-version`, then commit (`Release 0.1.1`).
2. Merge to `main` once CI is green.
3. Tag the commit and push: `git tag v0.1.1 && git push origin v0.1.1`. Either pushing a `v*` tag or publishing a GitHub
   release for it starts `.github/workflows/release.yml`.
4. The workflow runs `npm ci`, the tests, typecheck, build, `check:neutral` and the pack smoke test, then checks that the tag
   matches `package.json`, and publishes with `npm publish --provenance --access public` using OIDC.
5. Verify: `npm view starlight-pr-review version` and the provenance badge on the package page.

The publish job only runs in `khalidabuhakmeh/starlight-pr-review`, and it skips a version that is already on the registry.

## If something goes wrong

- A bad version cannot be re-published. Fix forward with a patch release; use `npm deprecate` on the bad one if needed.
- `E404` or permission errors from the workflow usually mean the trusted publisher entry does not match the repository,
  workflow filename or environment exactly.

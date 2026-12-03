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

## One-time repository setup (after creating the repository)

Publishing is locked to reviewed code on `main`, enforced by GitHub and npm rather than by convention:

1. **Protect `main`**: Settings → Rules → Rulesets → New branch ruleset targeting `main`. Require a pull request and
   passing status checks (the CI workflow), and block force pushes and deletions.
2. **Protect release tags**: Settings → Rules → Rulesets → New tag ruleset targeting `v*`. Restrict creations, updates
   and deletions, with only repository admins on the bypass list.
3. **Create the `npm-publish` environment**: Settings → Environments → New environment `npm-publish`. Under
   *Deployment branches and tags*, choose *Selected branches and tags* and allow only the `main` branch. Optionally add
   yourself as a required reviewer to approve every publish.

Why this holds: the release workflow only runs when started from `main` (Actions → Release → Run workflow), so it is
always `main`'s reviewed copy of `.github/workflows/release.yml`. Its publish job deploys to `npm-publish`, which only
`main` may use, and npm's trusted publisher (below) requires that environment. A modified copy of the workflow on any
other branch or tag cannot obtain a token npm accepts. The workflow also refuses a tag that does not exist, does not
point at a commit on `main`, or does not match `package.json`.

## First publish (0.1.0)

Trusted publishing can only be configured for a package that already exists on npm, so the first version is published
by hand.

1. Move the `[Unreleased]` entries in `CHANGELOG.md` under `## [0.1.0] - YYYY-MM-DD`.
2. In `package.json`, remove `"private": true` and set `"version": "0.1.0"`. Merge both through a pull request to `main`.
3. From an up-to-date `main`, log in and publish:
   ```sh
   npm login
   npm publish --access public --provenance=false
   ```
   (`publishConfig` sets `access: public` and `provenance: true`; provenance only works from a supported CI provider, so
   this one manual publish turns it off.)
4. Tag the published commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`. Create a GitHub release for
   the tag with the changelog entry (nothing runs on tags).

## Set up trusted publishing (once, after the first publish)

On npmjs.com, open the package, then **Settings → Trusted Publisher → GitHub Actions**, and enter:

- Organization or user: `khalidabuhakmeh`
- Repository: `starlight-pr-review`
- Workflow filename: `release.yml`
- Environment: `npm-publish` (required; this is what limits publishing to `main`)
- Allowed actions: tick **Allow npm publish**. Entries created after 3 September 2026 allow only `npm stage publish` by
  default, and the workflow runs `npm publish`. npm marks this "not recommended" because staged publishing would require
  a 2FA approval for every version. Here a release already needs an admin-only `v*` tag and the `npm-publish`
  environment, which only `main` can use. If you want the approval step anyway, leave the box unticked and change the
  workflow to `npm stage publish`.

A new trusted publisher entry must complete its first successful publish within 2 days, or it expires and has to be
deleted and created again.

Optionally, under **Publishing access**, require two-factor authentication and disallow tokens. No `NPM_TOKEN` secret is
needed.

## Later releases

1. Update `CHANGELOG.md` and bump the version (`npm version 0.1.1 --no-git-tag-version`) in a pull request. Merge it to
   `main` once CI is green.
2. Tag the merged commit on `main` and push the tag:
   ```sh
   git fetch origin
   git tag v0.1.1 origin/main
   git push origin v0.1.1
   ```
3. Actions → **Release** → **Run workflow**, with *Use workflow from* set to `main` and the tag `v0.1.1`.
4. The workflow checks that the tag exists, points at a commit on `main` and matches `package.json`; runs the tests,
   typecheck, build, `check:neutral` and the pack smoke test on that commit; then publishes it through the
   `npm-publish` environment with `npm publish --provenance --access public`. It skips a version that is already on
   the registry.
5. Create the GitHub release for the tag (`gh release create v0.1.1 --notes "…"`), then verify:
   `npm view starlight-pr-review version` and the provenance badge on the package page.

## If something goes wrong

- A bad version cannot be re-published. Fix forward with a patch release; use `npm deprecate` on the bad one if needed.
- `E404` or permission errors from the workflow usually mean the trusted publisher entry does not match the repository,
  workflow filename (`release.yml`) or environment (`npm-publish`) exactly.
- `E403 ... OIDC permission denied for this action` right after "Signed provenance statement": the trusted publisher
  entry doesn't allow direct publishing. Tick **Allow npm publish** on the entry, save, and re-run the failed job
  (`gh run rerun <run-id> --failed`). No new tag is needed.
- Both jobs are skipped when the workflow is started from a branch other than `main`; start it from `main`.
- "is not on main" or "does not exist": tag the merged commit on `main` (step 2 above) and run the workflow again.

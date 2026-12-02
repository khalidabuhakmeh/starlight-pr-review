# Contributing

## Setup

```sh
nvm use          # Node 22 (.nvmrc)
npm ci           # installs the root package and the examples/* workspaces
npm test         # vitest
npm run typecheck
npm run build    # tsc -p tsconfig.build.json
npm run test:build-guard   # no plugin code in the build output
```

## Layout

- `src/`: the plugin (`server`, `shared`, `markdown`, `client`, `adapters`, `cli`)
- `test/`: vitest suites
- `scripts/`: build guard, browser checks and the neutrality check
- `examples/starlight`: a plain Starlight sample site (a workspace)

## Trying a real PR

```sh
npm run sample -- <pr> --repo owner/name [--port <n>] [--allow-untrusted-code]
```

Needs `gh` installed and logged in. It clones the repo into `.sandbox/`, checks out the PR and runs its site with this
repository's plugin source on port 4401 by default (4321 and 4400 are refused). It always sets `PR_REVIEW_DRY_RUN=1`, so
the plugin never writes to GitHub, but the PR's own site code still runs locally with your access, so the same trust
gate applies. To skip `--repo`, set `SAMPLE_REPO` or put `{ "repo": "owner/name" }` in the gitignored `.sample.local.json`.
Use only repositories you may read; don't commit repository names.

## Example site

`examples/starlight` is a workspace. Run it with `npm run dev -w examples/starlight` and pick a port of your own.

## Browser scripts

`npm run test:layout`, `test:vt` and `test:composer-layout` drive a real browser against a running dev server.
Each takes a base URL, for example `node scripts/vt-scroll.mjs http://localhost:<your-port>`. Use your own port;
the scripts refuse 4321 and 4400.

## Windows

Run the tests with Developer Mode enabled (or as administrator): some suites create symlinks.

## Neutrality check

`npm run check:neutral` keeps the package site-agnostic; it scans tracked files, history and refs, and must pass before a PR.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
Keep changes focused, add tests, and note user-visible changes under `## [Unreleased]` in `CHANGELOG.md`.

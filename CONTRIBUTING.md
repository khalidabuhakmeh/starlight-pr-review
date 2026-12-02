# Contributing

## Setup

```sh
nvm use          # Node 22 (.nvmrc)
npm ci           # installs the root package and the examples/* workspaces
npm test         # vitest
npm run typecheck
npm run build    # tsc -p tsconfig.build.json
```

## Layout

- `src/`: the plugin (`server`, `shared`, `markdown`, `client`, `adapters`, `cli`)
- `test/`: vitest suites
- `scripts/`: build guard, browser checks and the neutrality check
- `examples/starlight`: a plain Starlight sample site (a workspace)

## Example site

`examples/starlight` is a workspace. Run it with `npm run dev -w examples/starlight` and pick a port of your own.

## Browser scripts

`npm run test:layout`, `test:vt` and `test:composer-layout` drive a real browser against a running dev server.
Each takes a base URL, for example `node scripts/vt-scroll.mjs http://localhost:<your-port>`. Use your own port;
the scripts refuse 4321 and 4400.

## Neutrality check

`npm run check:neutral` keeps the package site-agnostic; it scans tracked files, history and refs, and must pass before a PR.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
Keep changes focused, add tests, and note user-visible changes under `## [Unreleased]` in `CHANGELOG.md`.

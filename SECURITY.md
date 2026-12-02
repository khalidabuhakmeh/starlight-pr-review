# Security policy

## Supported versions

The latest 0.x release is supported.

## Reporting a vulnerability

Use GitHub private vulnerability reporting on
[`khalidabuhakmeh/starlight-pr-review`](https://github.com/khalidabuhakmeh/starlight-pr-review)
(the **Security** tab, then **Report a vulnerability**). Don't open a public issue.

## Scope

- Dev-only: nothing from this package may reach `astro build` output.
- Loopback-only: the review API listens on localhost.
- All GitHub access goes through the GitHub CLI (`gh api`), identically on macOS, Linux and Windows, and works with GitHub Enterprise through `gh`'s host config. The plugin never holds the reviewer's token: it is not read, stored or sent by this package.
- Writes go to the reviewer's own pending GitHub review through their `gh` login. Request bodies go to `gh` over stdin, never on the command line.
- The CLI has a trust gate before running a PR's code: same-repository PRs, or authors with `OWNER`, `MEMBER` or `COLLABORATOR` association, are trusted. Anything else needs `--allow-untrusted-code` plus confirmation, and the CLI refuses if it cannot determine trust. For an allowed untrusted PR it removes `GH_TOKEN` and `GITHUB_TOKEN` from the environment of the processes it starts; the PR's code can still run `gh` as the reviewer.
- Dependencies are installed with `--ignore-scripts`.
- The review API stays disabled unless the dev server is bound to a loopback address, and each request needs a per-session secret.
- `--dry-run` (`PR_REVIEW_DRY_RUN=1`, which the contributor sample always sets) only guarantees that the plugin never writes to GitHub. The PR's own site code (Astro config, integrations, components) still runs locally with the reviewer's access; the trust gate is the control for that, not dry-run.
- The CLI refuses to write its generated config or state file through a symlink committed in a PR.

## Windows

The plugin and CLI run natively on Windows. File modes `0o600` and `0o700` (used for review state and temporary body files) have no effect there; those files rely on the default ACLs of the user profile or project directory. Symlink guards also recognise junctions.

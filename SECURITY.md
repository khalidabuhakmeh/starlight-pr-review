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
- Writes go to the reviewer's own pending GitHub review through their `gh` login; the token stays in the dev-server process.
- The CLI has a trust gate before running a PR's code.
- `--dry-run` (and the local sample) only guarantees that the plugin never writes to GitHub. The PR's own site code (Astro config, integrations, components) still runs locally with the reviewer's access; the trust gate is the control for that, not dry-run.
- The CLI refuses to write its generated config or state file through a symlink committed in a PR.

## Windows

The plugin and CLI run natively on Windows. File modes `0o600` and `0o700` (used for review state and temporary body files) have no effect there; those files rely on the default ACLs of the user profile or project directory. Symlink guards also recognise junctions.

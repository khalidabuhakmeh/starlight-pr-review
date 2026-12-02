# starlight-pr-review

> **Pre-release, not yet published.** The API will change.

Review documentation pull requests on the **rendered** [Starlight](https://starlight.astro.build) site. Read a PR in
`astro dev`, comment and suggest edits on the page, and sync everything into your own GitHub *pending* review.

## Requirements

The GitHub CLI (`gh`) must be installed and logged in (`gh auth login`). All GitHub access goes through it, and it behaves the same on macOS, Linux and Windows: if `gh` works, the plugin works. If `gh` is missing or logged out, the plugin logs one message and shows it in the panel instead of failing.

GitHub Enterprise works through `gh`'s own host config (`gh auth login --hostname <host>`). The host is taken from your checkout's git remote; set `GH_HOST` to override it.

## Security model

- **Dev-only.** It never runs in `astro build` output, and a build guard checks that.
- **Loopback-only.** The review API listens on localhost.
- **Writes go to your own pending review.** Comments and suggestions are sent through your `gh` login, to your own pending GitHub review. Nothing is submitted for you.
- **The plugin never holds your token.** Every GitHub call goes through the [GitHub CLI](https://cli.github.com) (`gh api`), so credentials stay with `gh`. They never reach the browser, and the plugin's own process neither reads nor stores them.
- **Trust gate.** The CLI asks for an explicit opt-in before running a PR's code, because that code would run on your machine.

## Customizing for your site

Site-specific behaviour (URL mapping, titles and similar) is supplied through an `adapter` option:
`starlightPrReview({ adapter })`. See [`src/adapters/types.ts`](./src/adapters/types.ts) for the API.

## CLI

```sh
npx starlight-pr-review <pr-number> [--repo owner/name] [--site <dir>] [--port <n>] [--refresh] [--dry-run] [--allow-untrusted-code] [--ignore-lock]
npx starlight-pr-review --clean <pr-number>
```

Run it inside a checkout of a Starlight site. It puts the PR head in a throwaway git worktree, installs dependencies with `npm ci --ignore-scripts`, writes a generated review config that loads this package's integration from outside the worktree, and starts `astro dev` there. Your own checkout is untouched. `--help` lists every flag.

`--dry-run` guarantees only that the plugin never writes to GitHub. It does not sandbox the PR's own site code (its Astro config, integrations and components), which still runs on your machine with your access. The trust gate controls that: PRs from outsiders need `--allow-untrusted-code` plus confirmation.

## Try it

[`examples/starlight`](./examples/starlight) is a plain Starlight sample site.

## Try it locally

```sh
npm run sample -- <pr> --repo owner/name
```

Works for any repo with a Starlight site and open PRs you can read. It clones the repo into `.sandbox/`, checks out the PR, runs the site with this repo's plugin and prints the URL (default port 4401; `--port <n>` to change it). It always runs the plugin in dry-run mode, so the plugin never writes to GitHub. That does not sandbox the PR's own site code (Astro config, integrations, components), which still runs on your machine with your access. PRs from forks or non-collaborators need `--allow-untrusted-code`, because reviewing runs the PR's code.

To skip `--repo`, set `SAMPLE_REPO` or put `{ "repo": "owner/name" }` in the gitignored `.sample.local.json`.

## License

MIT. See [LICENSE](./LICENSE).

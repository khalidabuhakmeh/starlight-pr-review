# starlight-pr-review

> **Pre-release, not yet published.** The API will change.

Review documentation pull requests on the **rendered** [Starlight](https://starlight.astro.build) site. Read a PR in
`astro dev`, comment and suggest edits on the page, and sync everything into your own GitHub *pending* review.

## Security model

- **Dev-only.** It never runs in `astro build` output, and a build guard checks that.
- **Loopback-only.** The review API listens on localhost.
- **Writes go to your own pending review.** Comments and suggestions are sent through your `gh` login, to your own pending GitHub review. Nothing is submitted for you.
- **The GitHub token never reaches the browser.** It stays in the dev-server process.
- **Trust gate.** The CLI asks for an explicit opt-in before running a PR's code, because that code would run on your machine.

## Customizing for your site

Site-specific behaviour (URL mapping, titles and similar) is supplied through an `adapter` option:
`starlightPrReview({ adapter })`. See [`src/adapters/types.ts`](./src/adapters/types.ts) for the API.

## CLI

A `starlight-pr-review` CLI is coming. The `bin` entry is currently a placeholder that exits with status 1.

## Try it

[`examples/starlight`](./examples/starlight) is a plain Starlight sample site.

## Try it locally

```sh
npm run sample -- <pr> --repo owner/name
```

Works for any repo with a Starlight site and open PRs you can read. It clones the repo into `.sandbox/`, checks out the PR, runs the site with this repo's plugin and prints the URL (default port 4401; `--port <n>` to change it). It is **always a dry run**: nothing is written to GitHub. PRs from forks or non-collaborators need `--allow-untrusted-code`, because reviewing runs the PR's code.

To skip `--repo`, set `SAMPLE_REPO` or put `{ "repo": "owner/name" }` in the gitignored `.sample.local.json`.

## License

MIT. See [LICENSE](./LICENSE).

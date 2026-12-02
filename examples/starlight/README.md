# Sample Starlight site

A plain [Starlight](https://starlight.astro.build) site (made from the official template) that exercises every kind of
content a docs review touches: prose, lists, a table, asides, `<Tabs>`, `<Steps>`, `<Card>`s, code blocks with titles
and line markers (one long enough for a PR to change only part of it), a PNG and an SVG, frontmatter
(`title`, `description`, `sidebar.order`), an MDX import and comment, and reference-style link definitions.

It has **no** `starlight-pr-review` wiring on purpose. In CLI mode the package wraps a site's own config at review
time, so nothing is left behind in a docs repo.

The private repo `owner/sandbox` mirrors this site at its root and holds open test PRs
for trying reviews against it.

```sh
npm install   # from the repository root (this folder is an npm workspace)
npm run dev -w starlight-pr-review-example
npm run build -w starlight-pr-review-example
```

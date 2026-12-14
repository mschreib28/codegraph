---
name: npm-publish
description: Version, build, and publish this repo's package (@mschreib28/codegraph) to npm. Use when the user says /npm-publish, "publish to npm", "release a version", "cut a release", or "bump version" while working in the codegraph repo. Handles semver bump, CHANGELOG entry, build, tag, push to the fork, and npm publish.
---

# npm publish

Release `@mschreib28/codegraph` — a maintained fork of `@colbymchenry/codegraph` — to npm.

## Repo facts (do not re-derive)

- Package name and version live in `package.json`; read them from there rather than trusting this file.
- Remotes: `origin` = the fork (`mschreib28/codegraph`, the only remote you push to);
  `upstream` = `colbymchenry/codegraph`; other remotes (e.g. `andreinknv`) are read-only references.
  **Never push branches or tags to anything but `origin`.**
- Releases are cut from `main`. Tags are `v<version>` (latest: check `git tag --sort=-v:refname | head -1`).
- `CHANGELOG.md` is upstream's file: newest first, `## [Unreleased]` on top, release blocks headed
  `## [x.y.z] - YYYY-MM-DD` with `### New Features` / `### Fixes` (see AGENTS.md → Releases for the
  entry style). Fork-only changes go under `[Unreleased]` like any other entry.
- `npm run build` = `tsc` + asset copy + the browser viewer build (`ui/` workspace) into `dist/`.
  There is no `prepublishOnly`, so build manually.
- **The fork publishes the plain root package** (`dist/` + dependencies), not upstream's bundled
  release. Upstream's `.github/workflows/release.yml`, `scripts/build-bundle.sh` and
  `scripts/pack-npm.sh` publish `@colbymchenry/*` packages and GitHub Release bundles. Never run
  them for the fork. Because the package isn't bundled with its own Node, `engines` requires
  Node >=22.13 (built-in `node:sqlite`); keep that floor when merging upstream.
- `ui/package.json` carries the same version as the root (`__tests__/ui-package.test.ts` pins it).

## Step 1 — Pre-flight (abort on any failure, before changing files)

```bash
git fetch origin
git status --porcelain            # must be empty
git branch --show-current         # must be main
git rev-list --left-right --count origin/main...HEAD   # must be "0 0"
npm whoami                        # must succeed; otherwise ask the user to run `npm login`
npm test
```

If anything fails, stop and tell the user what to fix. Don't stash, switch branches, or pull on
their behalf.

## Step 2 — Choose the bump

Ask which semver part to bump unless the user already said:

- **patch** — fixes, internal refactors, small improvements
- **minor** — new MCP tools, languages, or CLI features; backwards-compatible
- **major** — breaking CLI/MCP/API changes

Suggest one based on `git log v<current>..HEAD --oneline` and `[Unreleased]` in the CHANGELOG if present.

## Step 3 — Bump version

```bash
npm version <patch|minor|major> --no-git-tag-version
node -p "require('./package.json').version"
```

This updates `package.json` and `package-lock.json`. Set `ui/package.json`'s `version` to the same
value by hand; the test suite fails otherwise.

## Step 4 — CHANGELOG

Draft the `## [<new-version>] — <today>` entry from `git log v<current>..HEAD`, describing outcomes,
not commit subjects. If an `[Unreleased]` section exists, move its contents under the new heading.
Show the draft and wait for the user to approve or edit it. "skip" is allowed, but say that the
release will have no changelog entry.

## Step 5 — Build and verify the tarball

```bash
npm run build
npm pack --dry-run
```

Check that the pack listing contains `dist/bin/codegraph.js`, `dist/viewer/index.html` and
`dist/extraction/wasm/*.wasm`, and no stray files (`.env`, test fixtures). Stop on build failure.

## Step 6 — Commit, tag, push (fork only)

```bash
git add package.json package-lock.json ui/package.json CHANGELOG.md
git commit -m "Bump version to v<new-version>"
git tag -a v<new-version> -m "v<new-version>"
git push origin main v<new-version>
```

Push only the one new tag by name. **Never** `git push --tags`: the repo holds upstream's tags, and
that command would publish them all to the fork.

## Step 7 — Publish

```bash
npm publish --access public
```

npm may prompt for an OTP. That's expected; let the user complete it and don't try to automate it.
If publish fails after the tag was pushed, don't delete or move the tag. Report the error and
retry `npm publish` once the cause is fixed.

## Step 8 — Confirm

```bash
npm view @mschreib28/codegraph version
```

Report:

```
Published @mschreib28/codegraph@<new-version>
  npm: https://www.npmjs.com/package/@mschreib28/codegraph
  tag: v<new-version> (origin)
```

## Never

- Force-push, amend, or rewrite commits that are already pushed or published.
- `npm unpublish` (use `npm deprecate` if a release is bad, and only when the user asks).
- Push to `upstream` or any non-`origin` remote.
- Run upstream's Release workflow or `scripts/pack-npm.sh`.

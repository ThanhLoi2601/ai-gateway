# Releasing & Versioning Guide

This document defines versioning rules, commit conventions, pre-release checks, automated GitHub Releases, and the hotfix workflow for **Unified AI Provider (`ai-gateway`)**.

---

## 1. Versioning Policy (SemVer 2.0.0)

`ai-gateway` follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) (`MAJOR.MINOR.PATCH`) in **monorepo lockstep**:

- **`MAJOR` (`X.0.0`):** Breaking changes to `/v1/*` or `/admin/*` HTTP contracts, SQLite schema incompatibilities without automatic migration, or dropped Node.js LTS runtime support.
- **`MINOR` (`1.X.0`):** Backward-compatible features, new upstream/inbound endpoints, Web UI views, CLI Bridge capabilities, or deployment tooling.
- **`PATCH` (`1.3.X`):** Backward-compatible bug fixes, security patches, dependency updates, and documentation refinements.
- **Prereleases (`vX.Y.Z-rc.1`, `vX.Y.Z-beta.1`):** Automatically marked as `--prerelease` by `.github/workflows/release.yml`.

### Lockstep Packages

All three workspace manifests **must always carry the exact same SemVer version**:

1. `package.json` (`unified-ai-provider`)
2. `web/package.json` (`web`)
3. `packages/cli-bridge/package.json` (`@ai-gateway/cli-bridge`)

Enforced automatically by `pnpm release:check` (`scripts/release-check.mjs`) on every PR and release tag.

---

## 2. Commit Conventions (Conventional Commits)

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) for clear history and easy `CHANGELOG.md` curation:

```text
<type>(<optional-scope>): <short imperative summary>
```

Common types:
- `feat`: New user-facing or API capability
- `fix`: Bug fix or security hardening
- `docs`: Documentation only (`README.md`, `docs/`, `CHANGELOG.md`)
- `ci`: GitHub Actions workflows or release automation
- `test`: Adding or updating tests and golden fixtures
- `refactor`: Internal restructuring without behavior change
- `chore`: Maintenance tasks (version bumps, tooling, deps)

Examples:
- `feat(openai): add /v1/responses streaming pass-through`
- `fix(linux): align non-root ownership for systemd system units`
- `chore(release): prepare v1.3.0`

---

## 3. Standard Release Process

### Step 1 — Start from a clean, green `main`

```bash
git checkout main
git pull origin main
git checkout -b chore/release-vX.Y.Z
```

### Step 2 — Bump versions across the monorepo

Update `"version"` to `X.Y.Z` in all three files:
- `package.json`
- `web/package.json`
- `packages/cli-bridge/package.json`

Verify lockfile cleanliness:

```bash
pnpm install --frozen-lockfile
```

### Step 3 — Update `CHANGELOG.md`

Following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):
1. Move completed entries from `## [Unreleased]` into a new `## [X.Y.Z] - YYYY-MM-DD` section (UTC / release date).
2. Group entries under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, or `Security`.
3. Keep `## [Unreleased]` at the top for upcoming work.
4. Update the comparison and tag links at the bottom of `CHANGELOG.md`.

### Step 4 — Run full local verification

Every check must exit `0`:

```bash
pnpm release:check
node scripts/release-check.mjs --tag vX.Y.Z
pnpm typecheck
pnpm lint
env -u CODEX_HOME pnpm test
pnpm build
```

> On Windows PowerShell: prefix `pnpm` with `corepack.cmd pnpm`, and clear `CODEX_HOME` before running tests (`Remove-Item Env:CODEX_HOME -ErrorAction SilentlyContinue`).

Preview the exact release notes that GitHub Actions will publish:

```bash
node scripts/release-check.mjs --tag vX.Y.Z --extract-notes
```

### Step 5 — Open PR, merge to `main`, and verify CI

1. Commit your release prep changes (`chore(release): prepare vX.Y.Z`), push the branch, and open a PR targeting `main`.
2. Wait for `.github/workflows/ci.yml` to pass 100% (`pnpm install --frozen-lockfile`, `pnpm release:check`, `bash -n scripts/linux/*.sh`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`).
3. Merge the PR into `main`.

### Step 6 — Cut & push the annotated Git tag

```bash
git checkout main
git pull origin main
git tag -a vX.Y.Z -m "Release vX.Y.Z"
git push origin vX.Y.Z
```

### Step 7 — Automated GitHub Release (`.github/workflows/release.yml`)

Pushing any tag matching `v*.*.*` triggers `.github/workflows/release.yml`, which automatically:
1. Verifies the pushed tag matches the 3 `package.json` files and `CHANGELOG.md` (`node scripts/release-check.mjs --tag "${GITHUB_REF_NAME}"`).
2. Runs full verification (`bash -n scripts/linux/*.sh`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`).
3. Extracts only the `## [X.Y.Z]` section from `CHANGELOG.md` as release notes.
4. Packages the compiled distribution tarball `ai-gateway-vX.Y.Z-dist.tar.gz` and computes `SHA256SUMS.txt`.
5. Publishes the GitHub Release via `gh release create` with attached tarball, checksums, and release notes.

---

## 4. Hotfix Process (`vX.Y.(Z+1)`)

When a critical bug or security issue is found in a released version `vX.Y.Z`:

1. **Branch from the release tag** (or directly from `main` if no unreleased minor features have merged since `vX.Y.Z`):

   ```bash
   git checkout -b hotfix/vX.Y.Z+1 vX.Y.Z
   ```

2. **Implement the minimal fix** with a regression test covering the bug.
3. **Bump patch version** (`X.Y.Z+1`) across all three `package.json` files and add `## [X.Y.Z+1] - YYYY-MM-DD` to `CHANGELOG.md`.
4. **Run full verification** (`pnpm release:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`).
5. **Merge & tag `vX.Y.Z+1`:**
   - If `main` has not diverged, merge the hotfix PR into `main` and push tag `vX.Y.Z+1` from `main`.
   - If `main` already contains `vX.(Y+1).0` work, push tag `vX.Y.Z+1` from the hotfix commit (triggering the release workflow), then cherry-pick the fix commit and `CHANGELOG.md` entry back into `main`.

---

## 5. Automated Checks Reference (`scripts/release-check.mjs`)

`scripts/release-check.mjs` validates:

1. **Version Sync & SemVer:** `package.json`, `web/package.json`, and `packages/cli-bridge/package.json` all exist, parse as valid JSON, contain valid SemVer strings, and match identically.
2. **CHANGELOG Integrity:** `CHANGELOG.md` contains exactly one `## [<version>] - YYYY-MM-DD` heading with a valid calendar date and non-empty release notes body.
3. **Linux Shell Script Line Endings:** Every `scripts/linux/*.sh` file uses LF (`\n`) only with zero CR/CRLF bytes.
4. **Tag Consistency (optional `--tag vX.Y.Z`):** Confirms the Git tag starts with `v` and matches the monorepo version.
5. **Release Notes Extraction (optional `--extract-notes`):** Prints only the target version's Markdown body to `stdout` for `.github/workflows/release.yml`.

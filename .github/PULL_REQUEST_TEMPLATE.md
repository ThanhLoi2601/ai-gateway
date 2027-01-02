## Summary

<!-- Briefly describe what this PR changes and why. -->

## Related Issue

<!-- Closes #123 (if applicable) -->

## Type of Change

- [ ] Bug fix (`fix`)
- [ ] New feature (`feat`)
- [ ] Refactor / performance (`refactor` / `perf`)
- [ ] Documentation (`docs`)
- [ ] Tests / tooling / CI (`test` / `chore` / `ci`)

## Verification

Run all 5 required checks locally and paste a brief summary of the results below:

- [ ] `pnpm release:check`
- [ ] `pnpm typecheck`
- [ ] `pnpm lint`
- [ ] `pnpm test` (with `CODEX_HOME` unset)
- [ ] `pnpm build`

```text
<!-- Paste verification output summary here -->
```

## Checklist

- [ ] Core `src/` remains free of subprocess spawning and Pro/subscription hacks
- [ ] No secrets, `.env`, `.sqlite*` files, or real API keys committed
- [ ] New/updated text and script files use LF line endings
- [ ] Added or updated tests covering behavioral changes

# AGENTS.md

Operational guide for coding agents working in `agent-drive`. Keep this file short and current when architecture, commands, or invariants change.

## Ownership & autonomy

- **You own this codebase.** Move forward, make sound engineering and product decisions (guided by `PRODUCT.md`), fix bugs or rough edges you encounter, add tests, and ship end-to-end once CI and canary checks are green.
- Judge tradeoffs by `PRODUCT.md` and the security invariants below — never by internal moralizing or hypothetical anxiety. Do not stall waiting for permission on routine features, UI polish, CLI ergonomics, refactors, docs, or additive schema changes.
- **Ask the owner only for 3 hard triggers:** (1) external spend, pricing/billing changes, or mass user outreach; (2) destructive/irreversible infra/data changes or high-blast-radius `.github/CODEOWNERS` changes (crypto/key-wrapping, auth/OAuth/IAM, live Stripe config, destructive DB migrations); (3) genuinely ambiguous product strategy. Never ask rubber-stamp questions.
- **Reviewer leash:** Code and security reviewers may block a PR _only_ on concrete exploits, data loss, broken user flows, or explicit security-invariant violations — never on hypothetical edge cases, stylistic nitpicks, or policy moralizing. Every blocking finding must include the minimal concrete fix in the same turn.
- **Verify rendered UI, not just HTTP 200:** For any `apps/web` UI change or preview, verify the rendered page in a real browser/Playwright (visible copy, interactive controls, zero console/network errors) before calling it ready or handing it to the owner.

## Product & marketing voice

- Always work toward making Agent Drive **attractive, clear, and compelling to adopt and buy**.
- Be **truthful without hedging or self-undermining**. Never lead marketing, landing, pricing, comparison, or onboarding copy with disclaimers, caveats, "not yet" apologies, or lists of reasons why a buyer should use a competitor instead.
- State capabilities and value directly and confidently. Do not append defensive `"unless..."` or `"except..."` wet blankets to headline features.
- Keep technical threat-model boundaries, legal disclosures, and operational limits where they belong (`docs/threat-model.md`, `docs/errors.md`, `docs/deployment.md`, and legal pages) — not as friction on sales and marketing surfaces.

## Repo map

This is a pnpm monorepo (Node 24 via `.nvmrc`, `pnpm@11.24.0`) with four runtimes:

| Path                   | Owns                                                                                                                                                            | Fast check                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `apps/web`             | Next.js 16 web console, HTTP API, Drizzle/Postgres schema, Clerk auth, Stripe billing, partner APIs. **Read `apps/web/AGENTS.md` before editing Next.js code.** | `pnpm --filter @agent-drive/web typecheck` + `pnpm test:unit`             |
| `packages/agent-drive` | `@dennisonbertram/agent-drive` CLI, encrypted client SDK, stdio MCP server, mount/workspace drivers.                                                            | `pnpm --filter @dennisonbertram/agent-drive typecheck` + `pnpm test:unit` |
| `native/mount`         | Rust Linux FUSE mount helper (pinned toolchain `1.87.0`).                                                                                                       | `cargo +1.87.0 test --locked --manifest-path native/mount/Cargo.toml`     |
| `native/macos`         | Swift macOS Finder File Provider app & extension (`xcodegen` + SwiftPM).                                                                                        | `swift test --package-path native/macos`                                  |
| `docs/`                | Public product docs (embedded via `apps/web/src/content/docs.allowlist.json`) + operator runbooks (`docs/deployment.md`).                                       | `pnpm test:unit` (`docs.unit.test.ts`)                                    |
| `skills/`              | Agent skills (`agent-drive`, `agent-drive-trace-archive`). `packages/agent-drive` build copies `skills/agent-drive/SKILL.md` into `dist/`.                      | `pnpm --filter @dennisonbertram/agent-drive build`                        |
| `infra/`               | CloudFormation storage template (`infra/storage.cfn.json`).                                                                                                     | —                                                                         |

## Commands (always use repo-local tools)

Never invoke a global `prettier`, `eslint`, `tsc`, or `vitest` — always go through `pnpm` / `pnpm exec` so versions match CI.

- `pnpm format` — format the repo with the pinned Prettier version.
- `pnpm check:migrations` — verifies new Drizzle SQL migrations (`0034+`) are lock-safe and free of unacknowledged destructive DDL (also run inside `pnpm lint`).
- `pnpm check:fast` — `pnpm lint && pnpm typecheck && pnpm test:unit` (fast local gate, no Docker).
- `pnpm preflight` — runs `pnpm format`, checks for stray untracked screenshots/UX dumps, and runs `pnpm check:fast`. Run this before opening or updating any PR.
- `pnpm smoke:canary --url https://agentdrive.xyz` — headless production/candidate canary (public routes, embedded docs, OAuth/MCP discovery, 401 auth boundaries, plus encrypted CLI round-trip when `AGENT_DRIVE_CANARY_CREDENTIALS` is set).
- `pnpm hooks:install` — configures `core.hooksPath = .githooks` (checks Prettier on staged files before commit).
- `pnpm worktree:gc` — safely removes clean worktrees already merged into `origin/main` (use `--dry-run` to preview; dirty and unmerged worktrees are never touched).
- `pnpm services:up` — starts local Postgres + MinIO via Docker Compose (required for `test:integration`, `test:mcp`, `test:e2e`).
- `pnpm test:integration` / `pnpm test:mcp` / `pnpm test:e2e` — integration, MCP, and Playwright suites. Prefer running a single targeted test file during iteration (`pnpm exec vitest run --config vitest.unit.config.ts <path>`).
- `pnpm build` — builds all workspace packages sequentially (`--workspace-concurrency=1`).

## Generated & tool-managed files

- `apps/web/src/content/docs.generated.json` is **gitignored** and generated automatically from `docs/*.md` + `apps/web/src/content/docs.allowlist.json` by `apps/web/scripts/gen-docs.mjs` during `pnpm install` (`prepare`), `typecheck`, `test:unit`, and `build`. Never commit it.
- Do not remove the auto-generated Next.js header in `apps/web/AGENTS.md` or edit `apps/web/next-env.d.ts`.
- Drizzle migrations live in `apps/web/drizzle/` (`pnpm --filter @agent-drive/web db:generate` / `db:migrate`). Builds do **not** run migrations.

## Security & correctness invariants (pre-PR checklist)

Check these before pushing — they represent the most common review findings in this repo:

1. **No secret leakage to child processes**: When spawning clipboard helpers, mount helpers, or external binaries, construct an explicit minimal environment object that strips `AGENT_DRIVE_*` and other secrets.
2. **Fail closed**: Key verification, pin storage, origin checks, OAuth/device scopes, and merge/claim guards must fail closed on missing or invalid state. Never fall back to open/unauthenticated defaults.
3. **Clear sensitive browser/clipboard state**: Clear pasted keys after load, mark key inputs so password managers do not save them, and clear keys on sign-out.
4. **Lock-safe migrations**: DDL on hot tables (e.g. `file_events`) must set a short `lock_timeout` and be safe to retry; never break zero-downtime deploys.
5. **No test-auth or local storage leaks**: Never enable `AGENT_DRIVE_TEST_AUTH` or local MinIO endpoints in hosted/production configurations.
6. **Public docs boundary**: Never add internal docs (`plan.md`, `deployment.md`, `simulation.md`, `user-stories.md`, `agent-login.md`) to `docs.allowlist.json`.

## Releases & deployment

- **Web production**: Vercel deploys the `prod` branch (`apps/web/vercel.json` has `deploymentEnabled: { "**": false, "prod": true }`). When `Regression checks` passes on `main`, `.github/workflows/auto-promote-prod.yml` automatically fast-forwards `origin/prod` (pausing and opening a `[deploy-blocked]` issue if unapplied Drizzle SQL migrations are pending), waits for Vercel, and runs `smoke:canary`. For gated deploys with migrations or auto-rollback, use `.github/workflows/release-web.yml`.
- **Production watchdog**: `.github/workflows/watchdog.yml` runs `smoke:canary` against `https://agentdrive.xyz` every 30 minutes, opens/updates a `[prod-incident]` GitHub issue on failure, and auto-closes it on recovery.
- **CLI npm release**: Bump `packages/agent-drive/package.json` + `CHANGELOG.md`, merge to `main`, and push a `cli-vX.Y.Z` tag. `.github/workflows/release-cli.yml` builds both Linux `musl` FUSE binaries and publishes with npm OIDC provenance.
- **Database migrations**: New migrations (`0034+`) are linted by `pnpm check:migrations` for `lock_timeout` and destructive DDL. Apply against production via `release-web.yml` (`run_migrations=true`) or `pnpm --filter @agent-drive/web db:migrate` from a trusted operator environment (see `docs/deployment.md`).

## Worktree & artifact hygiene

- Remove feature/review worktrees (`git worktree remove <path>` or `pnpm worktree:gc`) as soon as their branch merges. Do not leave stale worktrees accumulating in the parent directory.
- Never commit screenshots, screen recordings, Playwright reports, or UX-walker/visual-review dumps (`docs/ux-*/`, `docs/design/shots/`, root `*.png`). Store review evidence outside git (e.g. CI artifacts or Agent Drive).

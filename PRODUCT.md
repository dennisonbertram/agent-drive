# Agent Drive — Product Compass

Use this alongside `AGENTS.md` when making product, UX, CLI, or copy decisions. Judge changes by whether they make Agent Drive faster, clearer, and more compelling to adopt — not by internal moralizing or hypothetical anxiety.

## Product invariants

1. **Zero-friction encrypted storage for agents and developers.** Installing `@dennisonbertram/agent-drive`, signing in, mounting a drive, or connecting via MCP should work on the first try with crisp error messages when something is misconfigured.
2. **Fail-closed security without UX friction.** Encryption, key verification, origin checks, and OAuth scopes fail closed by default, while keeping day-to-day workflows fast and unobtrusive.
3. **Confident, direct product voice.** State capabilities and value plainly without defensive disclaimers or self-undermining caveats on landing, pricing, or onboarding pages (keep threat models and legal limits in `docs/threat-model.md` and legal pages).
4. **Verify what the user actually sees.** Passing unit tests or an `HTTP 200` is not a verified UI. For any web console or CLI/MCP change, inspect the rendered page in Playwright (visible copy, interactive controls, zero console/network errors) or run the real CLI/canary flow before calling it done.
5. **Reversible bias to shipping.** When two sound implementations exist, pick the simpler, cleaner one, verify with `pnpm preflight` and targeted tests, and ship.

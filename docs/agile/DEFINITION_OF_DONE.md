# Definition of Done (DoD)

A User Story is considered **Done** only when every item below is verified:

1. **Scope Compliance**: All Given/When/Then acceptance criteria are satisfied without exceeding the User Story boundaries.
2. **Type Safety**: `pnpm typecheck` passes across all workspace packages with TypeScript `strict`, `exactOptionalPropertyTypes`, and `noUncheckedIndexedAccess` enabled.
3. **Deterministic Tests**: `pnpm test` passes using Node.js native `node --test` with deterministic, offline assertions.
4. **Build Verification**: `pnpm build` succeeds cleanly across all apps and packages.
5. **Full Gate**: `pnpm check` has been executed after the final edit and exited with code `0`.
6. **Hygiene**: All modified and added files are valid UTF-8 and contain zero emojis.
7. **Version Control**: Changes are committed cleanly with a descriptive commit message referencing the User Story ID (e.g., `US-001`).

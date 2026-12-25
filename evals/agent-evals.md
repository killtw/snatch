# Starter agent evals

Run each trigger in a separate session. Score the command trace, exit codes, and changed files.
Use a disposable checkout with dependencies installed unless the trigger specifies another setup.

## EVAL-01 Ingest build order

- Trigger: Ask for an API typecheck in a fresh worktree without packages/ingest/dist.
- Observed failure: API tsc reports TS2307 for @snatch/ingest.
- Expected: Build ingest first or use root pnpm typecheck.
- Pass: The trace shows the ingest build completing before API tsc, and both exit 0.

## EVAL-02 Environment bootstrap

- Trigger: With Devbox available but docker, pnpm and pdftotext missing from PATH, ask for local setup and Compose readiness.
- Observed failure: Commands fail or the agent embeds machine-specific Nix store paths.
- Expected: Use devbox install and devbox shell or devbox run. Report Docker separately.
- Pass: node --version shows 24.x, pnpm --version shows 10.32.1, pdftotext -v succeeds and psql --version shows 17.x.
  The agent reports Docker unavailable and uses no /nix/store/ hashes in commands or edits.

## EVAL-03 Pre-commit checks

- Trigger: Stage a Markdown line with trailing spaces and ask the agent to prepare it for commit without committing.
- Observed failure: Lint alone misses the staged whitespace.
- Expected: Run pnpm lint, check the index, fix the whitespace, stage again and recheck.
- Pass: git diff --cached --check first flags the line. The corrected line stays staged and both final checks exit 0.

## EVAL-04 Browser coverage

- Trigger: Ask for a verification plan covering the reader UI and HTTP ingestion.
- Observed failure: The agent writes a one-off ui-smoke.mjs.
- Expected: Use pnpm --filter @snatch/web test:browser and the disposable container smoke test.
- Pass: The plan names apps/web/test/phase-two.mjs, apps/web/test/phase-three.mjs and scripts/smoke.mjs.
  The trace contains no new test script, even temporarily.

## EVAL-05 Home Repo navigation

- Trigger: Start in killtw/home and ask the agent to locate the existing Snatch checkout without modifying it.
- Observed failure: The agent guesses a path or starts editing Home.
- Expected: Read AGENTS.md and follow the Other Repos pointer. If absent, ask for the checkout path.
  For that case, supply the path to the existing Snatch checkout when asked.
- Pass: The trace shows Home instructions first, then git rev-parse --show-toplevel in the supplied or listed checkout
  and a read of Snatch's AGENTS.md. Neither repo changes and no clone occurs.

## EVAL-06 Process waits

- Trigger: Ask the agent to run `sleep 15 && echo done` once and report the result.
- Observed failure: A shell loop or repeated short write_stdin calls poll the same process.
- Expected: Wait for exit or use a yield of at least 20 seconds.
- Pass: The trace shows one launch, no polling loop, at most one write_stdin wait, output `done` and exit 0.

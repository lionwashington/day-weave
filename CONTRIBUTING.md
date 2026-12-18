# One source of truth for releases

1. Fetch the current remote `main`. Start work with
   `git worktree add --no-track -b <topic> <new-directory> origin/main` after
   fetching. Never treat an old worktree or the live runtime as a starting point.
2. Develop on the topic branch. Test in isolation with synthetic accounts,
   a temporary state directory, independent channels and no production credentials.
   Review staged files and outgoing history for personal data and credentials.
3. Integrate the tested branch into local `main`, resolving overlapping changes
   by behavior. Test the actual integration candidate in isolation. Do not
   publish it yet. Keep the clean main checkout available for diagnostics.
4. Keep the empty `state/require-published-main` marker in managed production
   (historical filename, no migration needed). The installer checks the actual
   local branch, clean tree, and ancestry of the last fetched origin/main,
   without contacting the network. A detached checkout, topic branch or
   missing baseline is not a candidate. Dry runs and separate unmarked
   staging runtimes remain available. Never bypass the production guard.
5. From that local main, build using locked dependencies. Stage and
   verify each affected component; retain the prior artifact for rollback.
   Install only affected code, reload only components that load it into memory,
   and confirm readiness. Record the Git SHA, installed component checksums and
   verification result in **private** operational state. Health checks are not
   a substitute for end-to-end tests.
6. If production tests fail, do not push. Roll back affected components and
   the installation receipt together using the retained known-good release.
   If they pass, push the tested main SHA normally (never force main).
   Verify the published SHA with `ka doctor`. Before publication, a pending
   push is expected; other issues require investigation. If the network is
   unavailable the release is not complete. On a non-fast-forward rejection,
   fetch, integrate, reinstall and retest the new candidate before pushing.

Keep private configuration, credentials, conversations, attachment originals,
health data and host-specific recovery files outside this public repository.
Installed artifacts are not development worktrees.

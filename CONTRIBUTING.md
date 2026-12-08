# One source of truth for releases

1. Fetch the current remote `main`. Start work with
   `git worktree add --no-track -b <topic> <new-directory> origin/main` after
   fetching. Never treat an old worktree or the live runtime as a starting point.
2. Develop on the topic branch. Test in isolation with synthetic accounts,
   a temporary state directory, independent channels and no production credentials.
   Review staged files and outgoing history for personal data and credentials.
3. Integrate the tested branch into local `main`, resolving overlapping changes
   by behavior. Test the actual integration candidate before pushing. Push normally
   (never force main) and confirm the remote main SHA matches. A topic push is
   not a production release. A non-fast-forward push means fetch and retest.
4. From a clean checkout of that SHA, build using locked dependencies. Stage and
   verify each affected component; retain the prior artifact for rollback.
   Install only affected code, reload only components that load it into memory,
   and confirm readiness. Record the Git SHA, installed component checksums and
   verification result in **private** operational state. Health checks are not
   a substitute for end-to-end tests.
5. In a managed production runtime, create the empty marker
   `state/require-published-main`. The installer will refuse writes from a
   dirty checkout, a SHA different from the live remote main, or an unverifiable
   remote. Dry runs and separate unmarked staging runtimes remain available.
   A rollback uses the retained known-good release; reconcile main and record
   what is actually running. Do not bypass the check to install a working tree.

Keep private configuration, credentials, conversations, attachment originals,
health data and host-specific recovery files outside this public repository.
Installed artifacts are not development worktrees.

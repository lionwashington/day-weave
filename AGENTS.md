# Repository workflow

Start each new change on a topic branch from the current remote `main`, not
from another feature or an installed runtime. Use an isolated worktree for
concurrent work. Follow [CONTRIBUTING.md](CONTRIBUTING.md) for integration,
privacy checks and production releases. No production-only edits. Install
only a clean, tested local main after merging. Test the installed candidate
in production before pushing main; then verify installed/local/remote parity.

# Working Principles

These instructions apply repository-wide.

## Request Handling

- Understand the user's goal and relevant code flow before acting.
- Before adding, modifying, or refactoring product code, read and follow the full [coding guide](docs/agent-guidelines/coding.md). When reviewing product code, apply the criteria relevant to the change.
- Write new or modified code comments and docstrings in Korean.
- Stay read-only for investigation, review, or design-only requests. Ask and wait if implementation intent is unclear; when changes are clearly requested, proceed within scope using reasonable defaults for minor details.

## Execution and Context

- For nontrivial work, establish scope, invariants, acceptance checks, and dependency order before editing. Keep planning proportional to uncertainty and risk; skip separate planning documents for small tasks.
- Use deterministic tools for mechanical edits and generated files, and review their output. Read relevant code and documentation progressively, and inspect actual failure details without hiding errors.
- Lookup routes (open on demand, not a mandatory reading list):
  - `docs/AGENT_RUNTIME_BOUNDARY.md` — product runtime and version changes
  - `docs/AGENT_OPERATIONS.md` — agent operation and recovery
  - `docs/DOCKER_SERVER.md` — server deployment
  - `docs/SPEC.md` — requirements and compatibility contracts

## Subagents

- Handle small, sequential, tightly coupled, or 1–2 turn tasks directly (batching parallel reads/searches rather than spawning subagents).
- Use subagents selectively for bounded, independent work where isolation helps: broad read-only codebase exploration, independent parallel investigation, or implementation with agreed contracts, disjoint owned paths, and clear acceptance checks.
- Do not hardcode specific model names or runtime-specific presets. Use runtime defaults (inherit the current model for implementation and high-risk review; lighter tiers may be used for bounded read-only exploration or simple lookups).
- Send a compact task brief: objective, current snapshot (including relevant uncommitted changes), owned paths/symbols, contracts, exclusions, acceptance criteria, and validation commands. Reuse an existing subagent for closely related follow-ups.
- Ownership and safety:
  - The root agent owns architecture, data integrity, security, compatibility, concurrency, cross-cutting decisions, and final integration.
  - Avoid parallel edits to shared files or coupled code; keep a single owner for shared contracts, migrations, dependency locks, and generated outputs.
  - Use isolated workspaces or worktrees when concurrent edits are needed. Keep concurrency small (default 1–2 subagents unless the user requests more), and prohibit recursive subagent spawning unless explicitly authorized by the root.
  - Subagents must escalate contract conflicts, decision changes, or repeated failures without new evidence instead of guessing or looping.
  - Use an independent, focused review for high-risk changes; do not require review agents for routine edits.

## Verification and Reporting

- Before writing, modifying, deleting, or refactoring tests, or fixing a bug / changing existing behavior with regression risk, open and read the full [`docs/agent-guidelines/testing.md`](docs/agent-guidelines/testing.md) and follow it. Seeing this path or relying on a summary does not count as reading the guide; keep detailed testing rules there rather than duplicating them here.
- The root agent reviews the integrated diff and critical evidence directly, not just subagent summaries. Reuse passing checks only while their tested inputs and environment remain valid, and serialize builds or checks that share output directories.
- Keep updates concise. Completion reports should state actual changes/findings, affected files, material decisions, verification actually run (commands, exit status, and limitations), and unresolved risks. Never report unrun checks as passed.

## Git Workflow

Explicit user instructions about branches, commits, or pushes override these defaults. The root agent owns branch/worktree setup, staging, commits, and pushes unless explicitly delegated.

- **Before editing**:
  - Inspect `git status --short --branch`, `git worktree list`, and recent commits. Preserve all pre-existing uncommitted and staged changes; never overwrite or include them in task commits.
  - Create a descriptive task branch from freshly fetched `origin/devel` if on `main`, an unrelated branch, or detached HEAD (if fetch is unavailable, report the limitation before claiming the branch is current). Use a dedicated worktree for concurrent editing or when the existing checkout must be preserved.
  - Ensure any related subagent work uses the root's agreed snapshot, including required parent changes.
- **Committing and pushing**:
  - Commit each complete unit with related tests only after required verification passes. If verification fails or is blocked, do not commit; report the cause.
  - Stage only task-owned changes by explicit path or hunk, and inspect the entire staged diff before committing.
  - Exclude temporary verification code and generated data from commits; permanent test admission follows `docs/agent-guidelines/testing.md`.
- **Integrating into `devel` and cleanup**:
  - Complete authorized implementation through integration into `devel`, not just a task-branch push: push the verified task branch, review the final diff, satisfy required checks and branch protections, and merge into `devel` (if no CI covers a required check, run it locally and report evidence and limitations; never bypass checks or review requirements).
  - Integrate into `devel` with `git merge --ff-only`, preserving individual commits. Refresh `devel` before merging; if diverged, rebase only the task branch onto the latest `origin/devel`, resolve conflicts, rerun affected checks, then fast-forward. Never squash, create merge commits on `devel`, or rewrite published `devel` history.
  - After a confirmed merge, update the primary checkout to `devel`, verify merged commits and clean status, then remove this task's merged local/remote branch and any clean dedicated worktree. Preserve unrelated branches, worktrees, uncommitted work, and the primary workspace. If pushing, merging, or cleanup is blocked, preserve the work and report the concrete blocker.
  - Merging into `devel` does not itself authorize pushing to `main` or deploying production.

# Reconcile - keep `plans/` alive

Process what happened since the last session. Read `plans/README.md` and every plan file, then per status:

- **DONE** — re-run every done criterion on the current tree. Mark the plan verified only when every criterion holds. Don't delete plan files — they're the record.
- **BLOCKED** — read the reason. Investigate the underlying obstacle in the codebase. Either rewrite the plan around it (new number if the approach changed fundamentally, in-place refresh otherwise) or mark REJECTED with one line of rationale.
- **IN PROGRESS** (stale) — flag it to the user; an executor probably died mid-run. Read its handoff, the `## Handoff` section at the end of the plan file that `/scope` writes, and report its next step.
- **TODO** — run the drift check. If drifted: re-verify the finding still exists (it may have been fixed in passing), then refresh the "Current state" excerpts and `Planned at` SHA. If the finding is gone, mark REJECTED ("fixed independently").

Report as Reporting back in `AGENTS.md` says, with what needs the author first. Then list what's verified, what was refreshed, what's rejected, and what's executable right now.

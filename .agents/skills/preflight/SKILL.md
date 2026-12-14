---
name: preflight
description: "Check tools, connections, permissions and budget before a task starts, from the same context the task will run in, so no permission prompt appears halfway and no unattended run fails on setup. Use when the user types /preflight, before any unattended run, and before a task that needs other machines, mounted drives, secrets or downloads."
disable-model-invocation: true
---

# Preflight

A setup problem found before a task costs one line of output. Found halfway through, it costs a
failed run or a prompt the author must answer. This skill finds those problems first.

**The rule behind it: permissions belong to the process that does the work.** An operating
system grants network, folder and drive access per app, per account and per sandbox. A check
counts only when it runs in the same context as the task: started by the same app or terminal,
as the same user, inside the same sandbox, with the same allowed tools. A check that passes in
another context proves nothing about the task.

## When to run it

- Before every unattended run, both while the author is present and again as the run's first
  step.
- Before a task that reaches another machine, reads a mounted drive, needs a secret, or
  downloads anything.
- Before a long task, so that a check that already fails is known before the task starts.

## Steps

1. **List what the task needs** in a needs file, `preflight.json`, beside the plan or in the
   task's temp folder. Start from `references/needs-example.json`, read `references/needs.md`
   for what each key checks, and keep only what the task uses.
2. **Run the probe from the task's own context.** Use the same launcher the task will use. When
   a job runner starts the task, the runner runs the probe the same way, with the same
   environment, sandbox and allowed tools. In a project that `skills-setup` set up, the skill's
   folder is `.agents/skills/preflight`:

   ```bash
   node .agents/skills/preflight/scripts/preflight.mjs preflight.json --mode attended
   ```

3. **Run it attended first, while the author is present.** Checks marked `[present]` may raise
   a permission prompt, so they run first. The author answers each prompt, and you run the
   probe again. To see these checks without running anything, add `--list`.
4. **Fix every FAIL line** with the fix printed under it, then run the probe again. Install
   every tool before the run: a run may not be allowed to download. A fix that only the author
   can make, such as a permission or a secret, goes under Needs you with its exact step.
5. **Record three results in the plan**: the gate's result on the untouched tree, the usage
   reading, and the probe's first line. That line names the context the probe passed in. A
   gate that fails before the task is a known failure, not the task's fault. Set
   `"allowFail": true` only after it is recorded.
6. **Unattended, run it again as the run's first step** with `--mode unattended`, and with
   `--usage-used <percent>` when the needs file lists `usage`. A window with no reading fails.
   Start the task only on exit 0. On exit 1, stop, and put the FAIL lines in the report. A
   failed preflight is not retried without a fix.

The probe prints one line per check, `PASS`, `WARN`, `FAIL` or `SKIP`, and a `fix:` line under
each failure. Its last line says `ready` or `blocked`. It exits 0 when nothing blocks, 1 when a
check failed, and 2 when the needs file or the arguments are wrong. Its first line names the
context: the user and the app at the top of the process tree.

## Platform notes

Every platform has its own prompts, settings and fixes, and the probe's `fix:` lines name the
usual ones. Read the note for the machine that does the work in two cases. The first is while
you prepare a task that a scheduler, a job runner or a headless run will start. The second is
when the `fix:` line under a failure does not solve it.

- macOS: `references/macos.md`

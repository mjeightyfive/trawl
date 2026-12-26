---
name: preflight
description: "Check tools, connections, permissions and budget before a task starts, from the same context the task will run in, so no permission prompt appears halfway and no unattended run fails on setup. Before an unattended run it also finds every delete and command that would stop it, and has you ask the author about each first. Use when the user types /preflight, before any unattended run, and before a task that needs other machines, mounted drives, secrets or downloads."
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

**The chat is part of the run.** A run is unattended when the author leaves it to work alone, at
any time and for any length. The chat that starts the jobs, reads their results and writes the
report runs unattended too, and one popup in it stops everything after that point. So the probe
also checks the chat's mode and its ask rules, and getting a run ready is your job, not the
author's: ask for what only they can change before they leave, and never say that a run needs
nothing more until the probe passes.

## When to run it

- Before every unattended run, both while the author is present and again as the run's first
  step.
- Before a task that reaches another machine, reads a mounted drive, needs a secret, or
  downloads anything.
- Before any task of more than a few steps, without being asked. The author may leave at any
  moment, so every such task may turn into an unattended run. `references/handle-leave-stop.md` says
  what a run then handles alone, what it leaves for the author, and when it stops.

## Steps

1. **List what the task needs** in a needs file, `preflight.json`, beside the plan or in the
   task's folder, `~/Dev/scratch/<project>/<task>/`. Start from `references/needs-example.json`,
   read `references/needs.md` for what each key checks, and keep only what the task uses.
2. **For an unattended run, find its deletes and blocking commands, and ask the author.** A
   run that nobody watches cannot answer a prompt, and a refused delete or command stops its
   work halfway. Read the plan and the briefs, and list in the needs file what the run will
   delete (`deletes`), the run's permissions (`permissions`), and the briefs to scan
   (`briefs`), as `references/blocking.md` says. The probe then fails on each one that would
   stop the run: the guard or the permissions refuse it, or it needs a yes it does not have. Put
   every such item to the author in one message before the run, with one question each: allow
   it in the brief, or change the plan so the run does not need it? Record their words, change
   the brief, the launcher and the needs file to match, and run the probe again. A shell delete
   needs no question: the probe asks the delete guard, and its answer is final. Never start the
   run with an item open, and never settle one by banning deletes or commands in the brief
   without asking. In the same message, ask about every choice the plan or a brief leaves
   open, such as a new app or command that the author did not name. Give the options with a
   pro and a con each, recommended first, and write the answers into the brief.
3. **Run the probe from the task's own context.** Use the same launcher the task will use. When
   a job runner starts the task, the runner runs the probe the same way, with the same
   environment, sandbox and allowed tools. In a project that `skills-setup` set up, the skill's
   folder is `.agents/skills/preflight`:

   ```bash
   node .agents/skills/preflight/scripts/preflight.mjs preflight.json --mode attended
   ```

4. **Run it attended first, while the author is present**: once through the launcher, for the
   jobs, and once straight from the chat, for the chat. A launcher that clears the environment
   hides the chat, and the probe then warns that it found none. The probe reads the chat's mode
   from its log, which names a mode only when the author sends a message. When the app has a tool
   that reports the mode now, such as `get_session` with `self`, pass its answer:
   `--chat-mode auto`. Never pass a mode from memory. Checks marked `[present]` may raise a
   permission prompt, so they run first. The author answers each prompt, and you run the probe
   again. To see these checks without running anything, add `--list`.
5. **Fix every FAIL line** with the fix printed under it, then run the probe again. Install
   every tool before the run: a run may not be allowed to download. A fix that only the author
   can make, such as a permission or a secret, goes under Needs you with its exact step.
6. **Record three results in the plan**: the gate's result on the untouched tree, the usage
   reading, and the probe's first line. That line names the context the probe passed in. A
   gate that fails before the task is a known failure, not the task's fault. Set
   `"allowFail": true` only after it is recorded.
7. **Unattended, run it again as the run's first step** with `--mode unattended`, and with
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

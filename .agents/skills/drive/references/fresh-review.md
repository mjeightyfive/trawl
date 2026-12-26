# Fresh review

Verifying in `AGENTS.md` asks for a fresh agent to check a change. Read this before you start
one. It says which model reviews which change, and what its brief holds.

## Which model reviews the change

- Code logic, security and changes to checks get a strong agent, on the Standard tier or
  above, and on another model family where the tool offers one.
- A mechanical change, such as a rename, a file move, formatting, generated output or a text
  edit, skips the fresh agent only when a check that could fail covers it. The report names
  that check.
- Any other change that is only text, such as docs, policy prose or a plan, gets an agent on
  the Mechanical tier, Haiku 5.5 in Claude Code. It must run every command example in the diff
  that the rules in `AGENTS.md` allow, and report each result or why it did not run.
- When unsure, review on the Standard tier.

## What the brief holds

- The author's own messages for this task, word for word. The reviewer first says whether the
  author asked for each new app, background job, hook, setting or command, or chose it from
  options. One they did not ask for or choose blocks the change, unless an unattended run lists
  it for their review.
- The diff of the task's own paths, new files included, and the criteria. Never the worker's
  conclusion.
- The `REVIEW.md` items whose trigger the diff matches.
- An instruction to read any changed check first.
- For a change that is only text, an instruction to run every command example in the diff
  that the rules in `AGENTS.md` allow, and to report each result or why it did not run.
- An instruction to say what each run should show before it runs, including a run that settles
  a disagreement between two agents.
- An instruction never to kill a real process with a signal that writes a crash report, such as
  SIGSEGV, SIGABRT or SIGEMT. On macOS, a crash report can show a pop-up on the author's screen.
  To test how a caller handles such a crash, have the command exit with the code a shell gives
  for it: 128 plus the signal's number. Check first that nothing turns that code back into a
  signal.

## When two agents disagree

Settle whether something works by a run, such as a test, a benchmark or a screenshot. Write its
expected result down first. Never settle it by a third opinion.

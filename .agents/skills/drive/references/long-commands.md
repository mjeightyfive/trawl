# Long commands

The agent logs its own work through the runner by default. It asks the author to paste output,
or for a file path, only for output it cannot produce or read itself, such as a command only the
author may run.

A command that may run longer than two minutes, or longer than the tool's own time limit, runs
in the background through the runner, with a time limit of its own. The runner keeps a status
file beside the log, so a run that stalls or is cut off is reported within minutes.

## How do I start a long command?

Start the runner in the background with the tool's own feature, such as a background command in
Claude Code, and give it `--timeout`:

```bash
node .agents/skills/drive/scripts/run-log.mjs --timeout 1800 --name build -- npm run build
```

`scripts/run-log.mjs` is in this skill's folder (in a project that `skills-setup` set up,
`.agents/skills/drive/scripts/run-log.mjs`). Set the time limit from the estimate: the
likely run time, doubled. When the limit passes, the runner stops the command's whole process
group and prints `TIMEOUT <name> after <duration> <log path>`, then the last lines of output. It
exits with code 124. A timeout is always printed.

## How do I give the command a file as standard input?

Put `--stdin <file>` before the runner's `--`. The command reads the file's exact bytes.
The runner rejects unreadable files, directories and named pipes before starting the command.
Without `--stdin`, the command receives no input, even if you redirect input to the runner.

The runner keeps the file contents out of the command header and status file. If the command
prints any of the input, that output appears in the log.

## How do I check on it?

Ask the runner at the run's estimated end, and every few minutes after:

```bash
node .agents/skills/drive/scripts/run-log.mjs status --name build
```

It prints one line for the newest run of that name, or for every name when `--name` is left out:

- `RUNNING <name> <elapsed>, last output <ago> ago <log path>` — the run is going.
- `STALLED <name> no output for <ago> <log path>` — no output for longer than `--stall`
  seconds (300 by default), or the runner's process is gone with no exit code. The tool may
  have cut it off.
- `ORPHANED <name> command <pid> still running, runner gone <log path>` — the tool stopped the
  runner, but the command still runs and may still write files or hold ports. The runner does
  not stop it; decide whether to wait for it or end it.
- The run's `PASS`, `FAIL` or `TIMEOUT` line — the run has ended.

Report a stall or a timeout as soon as it is found, in one line: the command, its last output
line from the log, and the next action.

## What is in the status file?

While a command runs, `<log>.status.json` beside the log holds `pid` (the runner), `childPid`
(the command), `startedAt` and `lastOutputAt`. The runner writes it at most once every 5
seconds. When the command ends, the file gains `exitCode` and `endedAt`. A run whose runner is
gone while its command still runs shows as `ORPHANED`; `clean` keeps it.

## How do I clean up?

When the task ends, delete the logs and status files of every run that has ended:

```bash
node .agents/skills/drive/scripts/run-log.mjs clean
```

Runs that are still going stay. To run a program that is itself named `status` or `clean`, put
`--` before it.

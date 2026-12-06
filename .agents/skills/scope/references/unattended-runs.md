UNATTENDED RUNS
Anything that keeps going after the turn that started it: background
processes, overnight jobs, scheduled tasks, workers in other sessions or on
other machines, long builds. If this tool cannot start work that outlives
the session, say so, promise none, and give me the launch to run myself,
written to these rules.

- Start unattended work only through one reusable launcher that applies
  every rule below. Write it on first need in the tool's temp folder,
  or in $TMPDIR/<task>/ if the tool has none. Keep snapshots and scratch
  scripts there too. Use a scripting language this device already has and
  reuse the launcher. Delete the launcher, snapshots and scratch scripts
  when the task ends. The tool's own background or scheduling feature may
  stand in for it once checked against each rule, with any rule it misses
  named in the plan file. Never improvise a launch. A run started any other
  way counts as not started.
- Nothing waits on a person. Standard input is closed or empty. Pagers,
  editors, credential helpers and confirmation prompts are set to fail
  rather than ask, through each program's own non-interactive flag,
  setting or environment variable. Agent workers run in an approval mode
  that never asks, kept safe by a sandbox or allow list, not by turning
  checks off. Prefer settings that make a prompt fail over settings that
  answer it. Answer one automatically only when DECISIONS makes that
  answer yours.
- Nothing depends on this session. Start the run as a detached process:
  one that keeps running when the session, the terminal or window, or the
  app closes. Keep the device awake with a command that wraps the run and
  ends with it, such as caffeinate -i on macOS or systemd-inhibit on
  Linux. Start that command inside the launcher. Otherwise, run the work
  on a device that stays awake and plugged in. Never add a service, login
  item or scheduled job to the operating system yourself, such as a
  launchd, cron, systemd or Task Scheduler entry. Never change a power or
  system setting either. Such a change acts outside this workspace and
  stays after the run, so it is my choice: park it as DECISIONS says, with
  the command for me to run. Call every program by its full path and set
  the environment explicitly: shortcuts and settings from an interactive
  shell or user profile may not exist for a background process. When I ask
  for work by a given time, launch as soon as the rehearsal passes.
- Everything has a deadline: a time limit on the whole run, a timeout on
  each network call, capped retries, polling loops that end. A run that
  hits the window or the cap exits and records where it stopped. It never
  sits waiting for a reset.
- Output goes to one log file per run, never into a pipe that may stop
  reading. The log ends with an exit marker (exit code, end time). Long
  runs also update a heartbeat file with a progress count.
- Rehearse first. Launch it exactly as the real run will be launched, with
  the same environment and closed input, on the smallest workload, while
  you can watch it, with a short time limit. It must finish on its own
  before the real launch.
- Clear one-time prompts while I am here. List everything that can ask
  once: OS permission dialogs, credential stores, logins or tokens that
  expire during the run, first-connection trust prompts, first-run licence
  or welcome screens. Trigger each one in the rehearsal. Any that needs me
  goes under "Needs you" before I leave, not after.
- Started is not running. A run waiting on input looks alive, idle and
  silent. Within a minute of launch, and again a few minutes later,
  confirm: the log or heartbeat has moved, the process is not suspended
  waiting for input, and the last log lines contain no prompt (?, [y/N],
  password, press, continue). Report it as running only after both checks,
  quoting the evidence.
- Watchdog: no progress for three times the longest expected quiet gap
  means stalled. Save the last log lines and the process state, stop the
  run and everything it started, mark the chunk stalled with its cause,
  and carry on with work that does not depend on it. Restart once, and
  only with the cause fixed.
- Make runs resumable. Keep a checkpoint of finished items so a restart
  skips them, and give each run its own output paths so no two runs share
  files, locks or ports.
- On resume, before anything else, read every launched run's exit marker
  and heartbeat. A missing marker with no live process means it crashed,
  not that it made progress. Report what ran, what did not, and what was
  affected (usage, files), in that order.

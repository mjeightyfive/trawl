Vendored from https://github.com/cursor/plugins/tree/main/pstack/skills/create-verification-skill at 398a4386fc82 (MIT, Lauren Tan).
The rest of pstack is not installed; skills.json records why.

Local changes:

- The generated skill goes in `.agents/skills/verify-<app>/`, not `.cursor/skills/`. The line that names it in `AGENTS.md`, outside the generated blocks, is printed for the author to add, since the manifest does not know it.
- Evidence names only what this app's proof captures and where it goes; screenshots follow the Verifying policy.
- Step 5 keeps the map current in the same diff as the feature change, instead of pointing at `maintain-verification-skill`, which ships its corrections as a pull request.
- Step 1 ends by proposing the toolset to the author: gate, driver, and what stays in CI, as options. Nothing is built before the choice.
- The driver owns its instance: its own port, a refusal when the port is taken or a build is running, run state in a temp folder, and a doctor that checks the build it serves.
- Journeys are keyed by sub-feature ID and run one at a time; the helper prints one line per step.
- Every feature carries an empty, error or interrupted journey, and every journey is seen to fail once on purpose.
- `references/web.md` adds two web probes, offered with the toolset: dark-mode snapshots from one load, and hit targets with a shrink-only baseline.
- The author field moves out of the frontmatter; the licence notice above carries it.
- Renamed `drive`, short to type. The skill it generates keeps the name `verify-<app>`.
- Fixing a failing journey stops after three rounds, as the Verifying policy says.
- The runner is named by this skill's folder, not by `.agents/skills/drive/`, so the skill also works when it comes from the Claude Code plugin.
- The gate runs through `scripts/run-log.mjs`, which prints one line and keeps the full output in a log. A failed drive step prints those log paths and the last 20 lines of each. The proposed gate sets each tool to print only its failures.
- A failed run prints the last 20 lines, or `--lines <n>`. The runner refuses every git and gh command, because a tool's deny rules cannot see a command it wraps. It names a log from the command, it prunes only finished logs of that name, and a stop signal ends the whole process group.
- The generic advice on launching, waiting until ready, stopping and keeping proof is cut: stable handles, kill by process group, "ready means usable", the CLI/TUI launch note, the generic harness recipes, the evidence list in the interview, and the generic half of the proof standards. One sentence sends that practice to Claude Code's built-in `run` skill, or to the agent's own know-how in other tools. Missing-asset scaffolding, the empty data dir, side effects, mocks and the dry-run check stay, in shorter form, because no other file states them.
- The generated skill's description starts "Launches and drives <app>", so Claude Code's built-in `run` skill picks it instead of improvising a launch. `test/drive-description.test.mjs` checks the wording.
- Rules that repeat the Verifying policy point to it instead: what the gate and CI hold, reading the logs before asking the author, the screenshot widths, themes and folder, the empty, error and interrupted journeys, never weakening a journey, and the three rounds of fixes.
- A project set up with `skills-setup` that wants the runner's old exception, a read of a failed CI run's log, or the direct edit to `AGENTS.md` back keeps it in its own `.agents/overwrites/drive/OVERWRITES.md`, which `init` and `update` apply.
- The runner takes `--timeout`, keeps a status file beside each log, and answers `status` and `clean`, so a long command runs in the background and a stall shows within minutes. `references/long-commands.md` describes it, and one line in step 1 points to it.
- A log counts as finished when its status file says the run ended, so a command that prints a line like the exit marker is not pruned while it runs. A folder named `<name>-latest.log` is left alone: the log stays in the chosen folder, with no latest pointer.
- A run counts as live while its runner or its command is alive, so `clean` and pruning keep the log of a command whose runner was killed, and `status` prints `ORPHANED` for it. The runner never stops such a command; the agent decides.
- Pruning is tested to delete the status file beside each log it deletes.
- `references/long-commands.md` documents `childPid` and `ORPHANED`, and its examples use `node .agents/skills/drive/scripts/run-log.mjs`, the path from a project's root.
- The git and gh refusal tells the agent to print every git or gh command that is not read-only, as Non-negotiable in `AGENTS.md` says, instead of inviting a remote write on the author's yes.
- The fresh-review brief tells the reviewer never to kill a real process with a crash-type signal. On macOS, a crash report can show a pop-up.
- The runner accepts `--stdin <file>` to pass a readable regular file to the command as standard input. It still ignores input by default.

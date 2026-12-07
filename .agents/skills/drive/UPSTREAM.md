Vendored from https://github.com/cursor/plugins/tree/main/pstack/skills/create-verification-skill at 398a4386fc82 (MIT, Lauren Tan).
The rest of pstack is not installed; skills.json records why.

Local changes:

- The generated skill goes in `.agents/skills/verify-<app>/`, not `.cursor/skills/`, and is named in `AGENTS.md` outside the generated blocks, since the manifest does not know it.
- Evidence covers the widths and themes of the Verifying policy, and screenshots stay in the task's temp folder until the task is done.
- Step 5 keeps the map current in the same diff as the feature change, instead of pointing at `maintain-verification-skill`, which ships its corrections as a pull request.
- Step 1 ends by proposing the toolset to the author: gate, driver, and what stays in CI, as options. Nothing is built before the choice.
- The driver owns its instance: its own port, a refusal when the port is taken or a build is running, run state in a temp folder, a doctor that checks the build it serves, and cleanup by process group.
- Journeys are keyed by sub-feature ID and run one at a time; the helper prints one line per step.
- Every feature carries an empty, error or interrupted journey, and every journey is seen to fail once on purpose.
- `references/web.md` adds two web probes, offered with the toolset: dark-mode snapshots from one load, and hit targets with a shrink-only baseline.
- The author field moves out of the frontmatter; the licence notice above carries it.
- Renamed `drive`, short to type. The skill it generates keeps the name `verify-<app>`.
- Fixing a failing journey stops after three rounds, as the Verifying policy says.
- The runner is named by this skill's folder, not by `.agents/skills/drive/`, so the skill also works when it comes from the Claude Code plugin.
- The gate runs through `scripts/run-log.mjs`, which prints one line and keeps the full output in a log. A failed drive step prints those log paths and the last 20 lines of each. The proposed gate sets each tool to print only its failures.
- A failed run prints the last 20 lines, or `--lines <n>`. The runner refuses git and gh apart from `gh run view <number> --log-failed`, because a tool's deny rules cannot see a command it wraps. It names a log from the command, it prunes only finished logs of that name, and a stop signal ends the whole process group.

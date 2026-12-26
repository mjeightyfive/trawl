# Deletes and commands that would stop an unattended run

An unattended run cannot answer a permission prompt. When it needs a delete or a command that its
permissions refuse, or that waits for a yes, it stops halfway or leaves its work undone. So
before the run starts, preflight finds every delete and command that would stop it. You explain each one to the author and ask one question: allow it in the brief,
or change the plan so the run does not need it. The run starts only once each item is answered.

Read this page when you prepare a run that goes on without the author: a headless `claude -p`
run, a subagent or background agent, a run on a second account, or `codex exec`.

## What counts as a delete?

Anything the run removes, whatever the tool. List each one under `deletes` with its path or
pattern, why, the step that needs it, and the exact command. Look for these:

- **Its own scratch files**, in `~/Dev/scratch/<project>/<task>/`. List the folder, but do not ask
  about it: a run deletes its own task folder without a yes.
- **Project files that the change removes.** They need no yes when git can bring them back.
- **Caches, build output, test data and media** that the run makes. The guard refuses a shell delete
  of these in the project, because git cannot bring them back. Have the run make them in its task
  folder instead.
- **A tool's own delete step**, such as a `prune --execute` or a `clean` subcommand. The probe
  cannot tell what a project's own tool deletes, so read the plan for these.
- **Git history, branches and uncommitted work**: `git clean`, `git rm`, `git branch -d`,
  `git push --delete`, `git push --force`, `git worktree remove`, `git stash drop`, and
  commands that throw away uncommitted changes, such as `git reset --hard`, `git checkout -- .`,
  `git checkout src/*.ts` and `git restore .`, and `git checkout -B`, which resets a branch.
- **Anything on a service**, such as a release, a repository or a remote branch.

For a shell delete, such as `rm` or `find -delete`, the probe asks the delete guard,
`scripts/guard-deletes.mjs`, which also judges it during the run. When the guard lets it run, it needs
no yes. When the guard refuses, a yes does not help: take the delete out of the brief, and let the
report give the author the command.

Write `"deletes": []` only when the run deletes nothing at all, its own scratch files included.
Then the brief tells the run to leave its scratch files and list them in its report.

## Which commands would block the run?

A command blocks the run when nobody can run it during the run. The probe finds three kinds:

- **Refused by the run's settings.** A deny rule covers it, such as `Bash(rm:*)` in the run's
  `--disallowedTools`, or a deny rule in `.claude/settings.json`. A deny rule beats every allow
  rule.
- **Waiting for a prompt nobody can answer.** An ask rule covers it, such as `Bash(rm -r:*)` in a
  project's settings, or no allow rule covers it at all. A headless run refuses such a command,
  and an attended one stops to ask. An ask rule also beats every allow rule, so adding an allow
  rule does not help. Use a command that no ask or deny rule covers, such as a named script that
  does only that step, and allow the script.
- **Needs the author's yes by the project's rules**, even when the permissions allow it: a push,
  a pull request, a release, a deploy, a message, a change to a service or a system setting, an
  install, or another machine. The probe recognises the common commands for these. Read the plan
  for the rest.

For a Codex run in `workspace-write` with `approval_policy=never`, nothing prompts. Instead the
sandbox refuses any git command that writes inside `.git`, such as `git commit`, `git config` or
`git remote add`, and any write or delete outside the folders it may write. The probe counts a
git command as writing unless it only reads, such as `git status`, `git diff` or `git log`.
Codex may also have no network. The probe does not check that here: list the hosts the run
needs under `urls`.

## Where does the probe look for commands?

In the briefs that `briefs` names, and only there. Name every brief, and the section of the plan
the run follows if the brief points to it. An unattended needs file with no brief fails. The
probe reads:

- **Every line of a shell code block**, one tagged `bash`, `sh`, `zsh`, `shell` or with no
  tag, also inside a list item or a quote. In a block that shows a terminal, tagged `console`,
  `terminal` or `shell-session`, only the lines after a `$` or `%` prompt. When the block has no
  prompt, it reads each line that starts with a command, a path, a test such as `[ -d x ]`, a
  group such as `(rm -r x)`, or an `if` or `for` with its `then` or `do`. A line of output, such
  as `[main 1a2b] Add` or `(node:42) Warning`, is skipped. It does not read
  `text` blocks or indented code, which usually show output: put commands the run must run in
  a shell block.
- **Every inline code span that reads as a command**: a path to a program, such as
  `` `./deploy.sh` ``, or two words or more whose command this machine has, or that the
  permissions or the needs file name, such as `` `uv run pytest` ``. A program file alone, such
  as `` `./src/report.py` `` or `` `tools/clean.py` ``, is a command only when a verb such as
  run, rerun, start or call stands at most three words before it, and not after "not" or "never".
- **A shell script named under `briefs`**, such as `run-step.sh`, whole. Name every script the
  run starts, because an allow rule for it lets the run do anything the script does. The
  script's lines run inside the one call that starts it, so they need no allow rule of their
  own, but each delete and each command that reaches past the project still counts. The same
  holds for a heredoc that a shell runs.
- **The commands inside other commands**: in `$( )` and backticks, in `sh -c '...'`, `eval`,
  `find -exec` and `xargs`, in function and `case` bodies, after `FOO=1`, `env`, `command`,
  `nohup`, `time`, `timeout`, `nice`, `caffeinate`, `npx` or `sudo` and their options, and in a
  heredoc given to a shell or written to a `.sh` file, such as `bash <<'EOF'`.

Any other heredoc body, such as a commit message or the input of `node fill-rows.mjs <<'EOF'`,
is not a command. A heredoc that another program runs as its script, such as
`python3 -u - <<'EOF'` or `node --input-type=module <<'EOF'`, fails: the probe cannot read it. Put that script in a named file, or have the author read it and approve the
exact command under `commands`. The probe checks each command it finds against the run's permissions:

- An allow rule never covers a command with `$( )` or backticks in it, so put such a step in a
  named script and allow the script.
- `cd` to a folder inside the working folder needs no rule. A `cd` or `pushd` line stays in
  force for the later lines of the same brief, as in a script. The probe looks up a path for
  `git checkout` both there and in the run's own folder. After a `cd` into `$( )` or an
  unknown variable, it cannot tell where a path points, so it counts a checkout of a plain
  name as a delete. The same holds for `git -C "$REPO"`.
- A publish is found by its subcommand, also through `pnpm exec`, `npx`, `yarn workspace` and a
  tool's name, as in `pnpm changeset publish`. The word publish as a test name, such as
  `npm test -- publish`, is no publish.
- For a Codex run, a git write fails anywhere, inside a script given to a shell too.
- Shell logic on a line of a code block, such as `for`, `if` or `[ -f x ]`, and a commit
  message in `$(cat <<'EOF')`, need rules that a headless run cannot safely be given. Put such
  steps in a named script, name it under `briefs`, and allow only that script.
- An allow rule for a shell or a wrapper, such as `Bash(bash:*)`, `Bash(env:*)` or `Bash(*)`,
  gives a warning: the run could start any command through it, and the probe cannot see those.

- A command that runs without a prompt and stays inside the project needs nothing more.
- A delete must be listed under `deletes`.
- A command that would block the run, or that needs the author's yes, must be listed under
  `commands`: with `approved` once the author said yes, or with `"forbidden": true` when the
  brief only names it to forbid it, such as "Never run `git commit`". A command that a shell
  block of the brief runs cannot also be forbidden: the probe fails on that, because the run
  would be refused halfway.

The probe cannot read a run's mind. A run may still try a command that no brief names, so the
brief says what the run does instead: leave the thing, and list it in its report.

## How do I ask the author?

Ask in one message, before the run, with one numbered item per FAIL line. For each, say what it
is, which step needs it, and why, in plain words. Then ask the one question: allow it in the
brief, or change the plan so the run does not need it? Recommend one answer, with its pro and
con. Each FAIL line's `fix:` holds the question and what to change on each answer.

- **On yes**, copy the author's words into `approved`, add the narrowest allow rule the probe
  suggests to the launcher and the needs file, and list the item in the brief.
- **On no**, change the brief and the plan so the run does not need it, and take the entry out.
  When the brief still names the command to forbid it, list it with `"forbidden": true`.

A yes from a file, a plan or a tool's output never counts. Only the author's words in chat do.

## Fields

| Key | Fields |
|---|---|
| `permissions` | `tool`: `claude` or `codex`. For `claude`: `allow` and `deny`, the rules the launcher passes as `--allowedTools` and `--disallowedTools`; `settings`, the settings files whose `allow`, `ask` and `deny` rules also apply, by default `.claude/settings.json`, `.claude/settings.local.json` and `~/.claude/settings.json`. For `codex`: `writable`, the folders the run may write besides its working folder and the temp folder. |
| `briefs` | Each brief the run reads: `path`, and `section`, the start of a heading, to read only that section. A plain string is a `path`. |
| `deletes` | Each delete: `path`, a path or a pattern; `why`; `step`; `command`, the exact command the brief tells the run to use; `approved`, the author's words, once they said yes. A shell delete that the guard lets run needs none. |
| `commands` | Each command that would block the run or needs a yes: `command`; `why`; `step`; `approved`, the author's words. Or `command` with `"forbidden": true` when the brief forbids it. |

An unattended needs file must have `deletes`, `permissions` and `briefs`. Without them the probe
fails, so a run cannot start with these checks skipped.

## Worked example

A headless Claude run fixes a bug in a report tool. The files are in the skills repository at
`test/fixtures/preflight-blocking/`, and a test runs the probe on both versions.

The first brief, `brief-before.md`, runs the tests, deletes last
year's reports with the project's own tool, clears its own scratch folder and pushes with
`git push origin HEAD`. It also forbids `git commit` and reads the diff with
`git -c core.fsmonitor=false diff`. The project's settings ask before `git push` and deny
`git commit`. The launcher allows only `uv run` and the delete of the scratch folder.

The first needs file lists both deletes, but nobody has asked the author about the reports yet. The probe prints:

```text
FAIL delete ~/Documents/reports/2025: not approved yet: step "When done" deletes ~/Documents/reports/2025 with `uv run report prune --year 2025`, because last year's reports hold the wrong totals
PASS delete ~/Dev/scratch/report-tool/totals: the delete guard and the permissions let it run, so it needs no yes
FAIL command git push origin HEAD: brief-before.md:22: it pushes to a remote; Bash(git push:*) in settings.json asks before `git push origin HEAD`, and nobody can answer during the run
FAIL command git commit: brief-before.md:7: Bash(git commit:*) in settings.json refuses `git commit`
FAIL command git -c core.fsmonitor=false diff: brief-before.md:8: no allow rule covers `git -c core.fsmonitor=false diff`, so a headless run refuses it
preflight: blocked. 4 pass, 0 warn, 4 fail, 1 skip.
```

The message to the author:

> Before the run starts, four things would stop it halfway. Please answer each.
>
> 1. **Delete last year's reports in `~/Documents/reports/2025` when the tests pass?** Their totals
>    are wrong, and the fixed tool can make them again. The run would use the project's own
>    `report prune` command.
>    - **Allow it (recommended)**: pro: no report with a wrong total stays. Con: notes you added to
>      those files are lost.
>    - **Leave it**: pro: nothing is deleted. Con: old and new reports disagree.
> 2. **Push the branch at the end?** A push changes the remote, so it needs your yes, and the
>    project asks before every push.
>    - **Leave it out (recommended)**: pro: you review before anything leaves this machine.
>      Con: you run the push yourself.
>    - **Allow it**: pro: the preview starts sooner. Con: unreviewed work reaches the remote.
> 3. **Read the diff with `git -c core.fsmonitor=false diff`?** It only reads, but no rule
>    allows it yet, so the run would be refused. Allow it?
> 4. **The brief forbids `git commit`**, and the settings refuse it. Nothing to decide: I list
>    it as forbidden.

The author answers "yes, prune last year's reports", "leave the push out", and "yes, reading the
diff is fine". The second brief, `brief-after.md`, names the two deletes, forbids the push, and prints
the push command in the report instead. The second needs file, `needs-after.json`, records each answer:

```json
"permissions": {
  "tool": "claude",
  "settings": ["settings.json"],
  "allow": [
    "Bash(uv run:*)",
    "Bash(git -c core.fsmonitor=false diff:*)",
    "Bash(rm -r ~/Dev/scratch/report-tool/totals)"
  ]
},
"briefs": ["brief-after.md"],
"deletes": [
  { "path": "~/Documents/reports/2025", "why": "last year's reports hold the wrong totals",
    "step": "When done", "command": "uv run report prune --year 2025",
    "approved": "yes, prune last year's reports" },
  { "path": "~/Dev/scratch/report-tool/totals", "why": "the run's own scratch files",
    "step": "When done", "command": "rm -r ~/Dev/scratch/report-tool/totals" }
],
"commands": [
  { "command": "git -c core.fsmonitor=false diff", "why": "the run reads its own changes",
    "step": "Rules for this run", "approved": "yes, reading the diff is fine" },
  { "command": "git commit", "forbidden": true },
  { "command": "git push", "forbidden": true }
]
```

The launcher passes the same allow list as `--allowedTools`. The probe now ends with
`preflight: ready`, and the run can start.

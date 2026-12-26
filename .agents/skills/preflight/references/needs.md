# What each key of a needs file checks

Read this when you write or change a needs file.

The probe refuses a needs file with an unknown key or field, or a value of the wrong type, with
exit 2. A typo can then never drop a check and let the task start.

| Key | Check | Fields |
|---|---|---|
| `tools` | Each tool is on the PATH at `min` version or later, or its `command` exits 0. | `name`; `min`, a version in quotes such as `"3.12"`; `version`, the flag that prints it, `--version` by default; `command`, a list of words, used instead of `min`, `version` and `host`; `host`, to check on that machine; `install`, the fix to print. A plain string is a `name`. |
| `ssh` | Each host answers a non-interactive SSH login (`BatchMode`) within 5 seconds. | `host`; `lan: true` for a host on the local network. A plain string is a `host`. |
| `urls` | Each URL answers an HTTP request within 10 seconds. List every host a download needs. | `url`; `lan: true`. A plain string is a `url`. |
| `volumes` | Each folder or mounted drive can be listed, and one file in it can be read. Seeing it is not enough. An empty folder warns, and an empty one under `/Volumes` fails. | `path`. A plain string is a `path`. |
| `secrets` | Each secret file exists, is yours, and no other user can read it; or each variable is set. The value is never read. | `path` or `env`, one of them. A plain string is a `path`. |
| `disk` | The disk holding `path` has `minGB` free. | `minGB`; `path`, `.` by default. A plain number is `minGB`. |
| `files` | Each file is not open in any process and has no `-wal` or `-journal` file beside it, so a copy is consistent. | `path`; `host`, to check on that machine. A plain string is a `path`. |
| `git` | The branch is checked out, each ref resolves, and with `clean: true` the tree has no uncommitted changes. | `repo`, `.` by default; at least one of `branch`, `refs` and `clean`. |
| `gate` | The repository's gate command passes on the untouched tree. | `command`; `cwd`; `timeoutMinutes`, 20 by default; `allowFail`. A plain string is a `command`. The probe stops every process the command started when the command ends, at the time limit, or when the probe itself is stopped. The command runs without a terminal, so it cannot ask for input. |
| `usage` | The window's used share, plus the task's `estimateHigh`, plus the `reserve`, stays under 100 %. | `name`; `tool`, the tool whose window it is, such as `"Codex"`, which `steps` needs; `estimateHigh`; `reserve`, 8 by default. The used share comes from `--usage-used`, from `command` and `pattern`, or from `usedPercent`; set only one of the last two. `pattern` is a regular expression with one group around the number. The group must capture a plain decimal, such as `40` or `40.5`; anything else counts as no match. `fullPattern`, a regular expression: when the output of `command` matches it, the window is full, whatever share it prints or `--usage-used` gives. The command then runs even with `--usage-used`, and `fullPattern` needs `command`. `timeoutSeconds` is the time limit for `command`, 120 by default, and cannot be set with `usedPercent`. As with the gate, every process the command started is stopped with it. A `command` that exits non-zero, runs past that limit or cannot start gives no reading, whatever it prints. So does a reading outside 0 to 100. `usedPercent` takes a number from 0 to 100, and `--usage-used` a plain decimal such as `40` or `40.5`. `usedPercent` is a fixed reading that goes stale, so prefer the other two. `--usage-used` sets only the first window, so each later window needs `command` and `pattern`. A window with no reading fails under `--mode unattended` or `run.unattended`, and warns otherwise. |
| `run` | An unattended run has a hard end and an end a few minutes after its final report. The chat that starts it is in Auto mode, no ask rule covers a delete, and the other ask rules are named: an ask rule shows a popup in Auto mode too. | `deadlineMinutes`; `idleExitMinutes`; `unattended: true` checks it without `--mode unattended`. |
| `sleep` | The machine will not sleep during the run. Unattended runs check it always. | `true`. |
| `model` | The model and effort are the ones the role tables in `.agents/skills/scope/references/estimates.md` give this step. It fails, naming the table's answer, when they differ, unless `authorAsked` is true, or when the tables give the tool no model for the step. When Codex is missing, its fallback needs no Codex window. Otherwise one window must be full or report an explicit limit. The check counts one step of the preferred route. Unknown usage alone cannot authorise a fallback. | `tier`: `deep`, `standard` or `mechanical`; `role`: `plan`, `review` (the one review of a Deep plan) or `execute`; `tool`, such as `"Codex"`; `attempt`, 1 by default, and 3 for a step that failed twice; `name`, such as `"gpt-6.2-sol"`; `effort`, such as `"medium"`, left out when the table gives none; `authorAsked: true` only when the author asked for this model by name. `node .agents/skills/scope/scripts/pick-model.mjs` prints the answer. |
| `steps` | Changes the `usage` check: each window whose `tool` is the model's tool needs at least the steps times the table's cost per step. That cost is a share of a week, so in a 5-hour window it is a floor, and a larger `estimateHigh` wins. | A whole number from 1. Needs `model`, and a `usage` window with the model's `tool`. With `model`, a `model` or `usage` tool that the tables do not list is refused. |

| `permissions` | What the run may run: the rules a command is checked against. Needed by `briefs`, `deletes` and `commands`. | `tool`: `claude` or `codex`; for `claude`, `allow` and `deny` (its `--allowedTools` and `--disallowedTools`) and `settings`, the settings files whose rules also apply; for `codex`, `writable` folders. `blocking.md` explains each. |
| `briefs` | Each command a brief names runs without a prompt and stays inside the project, or is listed under `deletes` or `commands`. | `path`; `section`, the start of a heading, to read only that part. A plain string is a `path`. |
| `deletes` | The delete guard lets each shell delete run: in the task's own scratch folder, or a project file git can bring back. A delete by a project's own tool is approved by the author. The permissions let each command run. Unattended, the key is required: `[]` says the run deletes nothing. | `path`, `why`, `step`, `command`; `approved`, the author's words. |
| `commands` | Each command that would block the run, or that needs the author's yes, is approved and allowed; or it is forbidden, and the permissions refuse it. | `command`; `why` and `step`; `approved`, the author's words; or `forbidden: true` alone. |

An unattended run needs `deletes`, `permissions` and `briefs`, and fails without them. Read
`blocking.md` for what to look for, how to ask the author, and a worked example.

For Codex on ChatGPT Pro, estimate the share of the week and put the weekly
window first, as in `needs-example.json`. On Plus, estimate the share of
five hours and put that window first. Supply both patterns with the same
command. Preflight checks the week on both plans and skips the 5-hour
check when Pro reports only a week.

## What if the author asks for a model by name?

Set `"authorAsked": true` inside `model` only for an explicit request. Omit it
otherwise. Any other value exits with code 2. Preflight accepts the requested
name and effort, shows the usual table choice and checks that the tool is on
PATH. The request needs no proof that the preferred tool has run out. It
picks the model only: a step the tables refuse, such as Deep execution in
Codex, still fails.

Usage checks still run. When the requested model or effort differs, put the
task's high estimate in each matching usage window's `estimateHigh`. Preflight
uses it directly, even with `steps`. Without it, the estimate is unknown: a
warning when attended, and a failure when unattended or when the reserve alone
fills the window.

## How does preflight check a Deep planner?

Preflight expects Opus 5.6 High in Claude Code. Set `model.name` to
`Opus 5.6` and `model.effort` to `high`. Astra in Codex fails unless
`authorAsked` is true, because it plans only when the author names it.

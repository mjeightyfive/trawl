EXECUTORS IN OTHER TOOLS
This file says how a session starts an executor that runs in another tool,
such as a Codex model on ChatGPT Pro 5x, and how it checks the work. Read it
before such a step. <scope> is this skill's folder: .agents/skills/scope in
a project that skills-setup set up. <drive> is the drive skill's folder.

WHEN
Hand a step over when the executor that fits it in the role table in
estimates.md runs in another tool.
- Never put a model of this tool in its place just because it is easier to
  start. Do that only when the other tool is missing, or its limits have run
  out as LIMITS says. Then take the next row that fits, and say so in one
  line.
- The role table still decides who runs a step. Codex can reach the
  network, so a step does not stay here only because it needs it. Codex
  searches the web with its built-in search tool. A run started with
  -s workspace-write can also install and download, because its shell has network
  access. Both need two settings in `~/.codex/config.toml`:
  `web_search = "live"`, and `network_access = true` under
  `[sandbox_workspace_write]`. Without them, a step that needs the
  network runs here.

ANNOUNCEMENTS
Announce each Codex handoff, even for the same model, and each local model
change before it happens. Give the reason for a change. For example:

Step 1 — gpt-6.2-sol Medium in Codex will check the inputs.

Step 2 — gpt-6.2-sol Medium in Codex will generate the model tables.

Step 3 — Opus 5.6 Medium in Claude Code will build because Codex is full.

Report a different actual model as soon as you see it. The status line covers
unchanged local steps. For example, a local review on the same model needs no announcement.

LIMITS
Check for the codex executable on PATH before probing. When it is missing,
use the Claude route. An installed tool with unreadable usage has unknown
capacity. Only a confirmed full window or explicit limit proves exhaustion.
ChatGPT Pro has a weekly window. Plus has a 5-hour and a weekly window.
- Read the available windows with `node <scope>/scripts/codex-usage.mjs`. It asks Codex for
  the used share and reset time of each, and costs no tokens.
- The Codex plan has run out when the line ends with "; limit reached: <type>",
  such as "; limit reached: primary", or when a window's used share, plus
  the step's high estimate for that window, plus the reserve from WINDOW
  in estimates.md, reaches 100%.
- Estimate a Codex step as a share of the week on Pro or of five hours on Plus. Until three
  measured rows exist, it is a guess, as CALIBRATION ROWS in estimates.md says.

BEFORE THE RUN
Check the tool and the limits from this session, the context that will
start the run.
- Run the picker for each step:
  `node <scope>/scripts/pick-model.mjs --tier <tier> --role execute --tool <tool> --attempt <n>`.
  Put its answer in the needs file's `model` key, and the number of steps in
  `steps`. When the author's tool order and the picker disagree, the conflict
  goes under Needs you before the run starts. Never settle it by guessing.
  Attempts 1 and 2 use the initial route. From attempt 3 pick the retry
  for Standard. Deep execution always stays in Claude Code.
  Deep and Mechanical keep their original route. Omit effort at launch and in the
  needs file when the picker returns null. For execution, preflight checks
  whether one step of the preferred route still fits.
- Run preflight as UNATTENDED RUNS in SKILL.md says, with a needs file that
  lists, besides the step's own needs:
  ```json
  {
    "tools": [{ "name": "codex", "install": "npm install -g @openai/codex" }],
    "run": { "unattended": true, "deadlineMinutes": 30, "idleExitMinutes": 3 },
    "model": { "tier": "standard", "role": "execute", "tool": "Codex",
               "attempt": 1, "name": "gpt-6.2-sol", "effort": "medium" },
    "steps": 1,
    "permissions": { "tool": "codex", "writable": [] },
    "briefs": ["<temp>/prompt.md"],
    "deletes": [],
    "usage": [
      { "name": "Codex weekly window", "tool": "Codex", "estimateHigh": 3,
        "command": "node <scope>/scripts/codex-usage.mjs",
        "pattern": "^codex usage(?: plan \\S+)?: .*weekly window ([0-9.]+)% used",
        "fullPattern": "^codex usage(?: plan \\S+)?: .*; limit reached: \\S+$" },
      { "name": "Codex 5-hour window", "tool": "Codex", "estimateHigh": 10,
        "command": "node <scope>/scripts/codex-usage.mjs",
        "pattern": "^codex usage(?: plan \\S+)?: .*5-hour window ([0-9.]+)% used",
        "fullPattern": "^codex usage(?: plan \\S+)?: .*; limit reached: \\S+$" }
    ]
  }
  ```
  List under deletes what the step will delete, and name the brief in
  briefs, as .agents/skills/preflight/references/blocking.md says. Codex cannot write
  .git or outside its writable folders, so a git write or an outside delete
  stays here, after the run. Ask me about each item preflight lists before
  the launch, and write my answers into the brief.
  Put the step's own high estimate for each window in estimateHigh, and
  the run's time limit in deadlineMinutes. On Pro keep the week first.
  On Plus put the 5-hour window first. Pass that first reading to
  --usage-used. A `codex` known only as an alias fails the tools check.
- Write the first reading into the stage row as its before value, and note
  the starting revision and changes with the baseline command below.
- Write the prompt to prompt.md in the task's temp folder, as PROMPTS FOR
  OTHER SESSIONS says: the tier line, the plan file and the steps to run,
  the files it may touch, its done check, when to stop, and "Do not commit,
  stage, switch branches or push."
  Replace the sentence asking Codex to state its model and effort with
  these two. "The command that started you sets the model and effort. The
  session that started you checks both in Codex's session files, so do
  not stop to confirm them."
  Codex cannot see its model's name, so the usual line makes it stop
  before any work.
- Add three lines for Codex's sandbox and the fresh review.
  "Run every git command as git -c core.fsmonitor=false, so a monitor
  error does not read as a change."
  "When the full test suite fails only on tests the sandbox blocks,
  such as process lookup or localhost, list them and go on: the session
  that started you runs it again."
  "Do not start sub-agents, and leave the fresh review that AGENTS.md
  asks for to the session that started you: it runs one on another model
  family."

Before each launch, retry or resume, run the checker from the repository
root. Give each turn its own temporary folder outside the checkout.
Use that folder for <temp> in the baseline, runner and check commands.
The runner reads the brief from --stdin. The final - tells Codex to read
it from standard input.

```bash
node <scope>/scripts/check-executor.mjs baseline --baseline <temp>/before.json --model <model> --effort <effort> --sandbox workspace-write --cwd <repo> --allow <path>
```

Use the picker's model and lower-case effort. Match --cwd and --sandbox to
the command below. Repeat --allow for each repository-relative file or
directory. End a directory with / to include its contents. With no --allow,
no changes are permitted. For a draft use read-only and omit --allow.
For each resume use this baseline instead.

```bash
node <scope>/scripts/check-executor.mjs baseline --baseline <temp>/before.json --thread <thread-id> --model <model> --effort <effort> --sandbox workspace-write --cwd <repo>/plans --allow plans/<plan>.md --allow plans/README.md
```

The baseline saves HEAD, the index and fingerprints of changed and untracked
files. Only a resume takes --thread. It also records the end of the existing
session under CODEX_HOME (default ~/.codex) and checks the prior turn ended.
Continue only after saved (exit 0). Use a new file each time.

PLANNER RUNS
Run the picker with --role plan and --tier standard or deep. Without
--tool it returns the preferred route, Opus 5.6 High in Claude Code. With
--tool Codex it returns Astra, which plans only when the author asks for
it by name. Check LIMITS before launching it. Use the selected model and
effort for both launch and resume.

Use Fable 5.2 only when the author asks for it by name too. For either
model, then set model.authorAsked to true in the preflight needs file.
Use PLAN IN CLAUDE CODE in prompts.md. The same planner drafts, receives
the answers and edits only the plan and index. Send the one Deep review
back to that planner.

In Codex use PLAN IN CODEX in prompts.md. Start the read-only draft
through the runner.

```bash
node <drive>/scripts/run-log.mjs --timeout 1800 --name codex-plan-draft --stdin <temp>/prompt.md -- codex exec --json -m <model> -c model_reasoning_effort=<effort> -c approval_policy=never -s read-only -C <repo> -o <temp>/draft.md -
```

Check the draft as AFTER THE RUN says. Keep its thread ID. Read the
questions and ask the author in one round. Save the resume prompt with
the answers in <temp>/answers.md. Take the resume baseline and resume
the same thread by ID.

```bash
node <drive>/scripts/run-log.mjs --timeout 1800 --name codex-plan-write --stdin <temp>/answers.md -- codex exec -C <repo>/plans -s workspace-write -c approval_policy=never resume -m <model> -c model_reasoning_effort=<effort> --json -o <temp>/plan-report.md <thread-id> -
```

For both resumes, only plans/ may be writable in the project. Limit edits
to the plan and index. After each turn, follow AFTER THE RUN and inspect
the plan and index in Claude Code.

To send review findings, save the brief in <temp>/findings.md and take
a fresh resume baseline with the same thread ID.

```bash
node <drive>/scripts/run-log.mjs --timeout 1800 --name codex-plan-review --stdin <temp>/findings.md -- codex exec -C <repo>/plans -s workspace-write -c approval_policy=never resume -m <model> -c model_reasoning_effort=<effort> --json -o <temp>/review-report.md <thread-id> -
```

THE RUN
Start every Codex step and retry from this chat through the runner with
the tool's background feature. Use the absolute repository path, the
picker's model and lower-case effort, and a separate report for each run.

```bash
node <drive>/scripts/run-log.mjs --timeout 1800 --name codex-step-3 --stdin <temp>/prompt.md -- codex exec --json -m <model> -c model_reasoning_effort=<effort> -c approval_policy=never -s workspace-write -C <repo> -o <temp>/codex-step-3.md -
```

Set --timeout to twice the likely run time, or 1800 seconds until measured.
Watch the run as long-commands.md in the drive skill says. Never add
--dangerously-bypass-approvals-and-sandbox or request a sandbox wider
than workspace-write.

AFTER THE RUN
Check every turn from the repository root. Use the unique timestamped
log path the runner printed. Keep the adjacent .status.json file in place.
Never use a shared log pointer.

```bash
node <scope>/scripts/check-executor.mjs check --baseline <temp>/before.json --log <run.log>
```

The checker reads the top-level thread.started event in that log and
compares it with --thread on a resume. It finds the session by ID across
dates. It matches the new task_started ID to turn_context and task_complete,
checks permissions and compares the final report with the CLI event.
It finds each sub-agent's session file and checks its own model, effort
and permissions. It skips the history copied from the parent.
Keep the -o file separately. The checker prints one line.

- complete (0) gives the thread ID and turn ID. Read this turn's -o report,
  inspect the diff and run the independent checks below.
- running (1) means wait and check again within the original deadline
  of 30 minutes or the run's own. At expiry report unfinished and stop.
- failed (2) gives a command or turn failure or a mismatch. Report the
  actual model, effort or permissions and apply the retry order below
  only when safe.
- unexpected change (3) means HEAD, staging or a path outside the
  allowance changed. Stop and inspect it.
- unknown (4) means evidence is missing, inconsistent or unfamiliar.
  Stop and investigate before accepting any work.

Never start a replacement while the original command may still edit files.

- Run the gate here, outside Codex's sandbox, then the fresh review that
  Verifying in AGENTS.md asks for, on a model of another family than the
  executor's.
- Read the limits again. Fill in the stage row: actual % of the same
  window, run time, tool Codex, the model, subscription and run type.
- A step that fails its check goes back once to the same executor, with the
  failure. After two failed tries it goes to the retry row of the role
  table. Deep has no retry row: start a fresh Opus 5.6 High agent with the
  brief and both failures.

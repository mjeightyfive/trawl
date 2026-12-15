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
  --write can also install and download, because its shell has network
  access. Both need two settings in `~/.codex/config.toml`:
  `web_search = "live"`, and `network_access = true` under
  `[sandbox_workspace_write]`. Without them, a step that needs the
  network runs here.

ANNOUNCEMENTS
Announce each Codex handoff, even for the same model, and each local model
change before it happens. Give the reason for a change. For example:

Step 1 — gpt-6.3-astra Medium in Codex will check the inputs.

Step 2 — gpt-6.3-astra Medium in Codex will generate the model tables.

Step 3 — Opus 5.5 Extra High in Claude Code will plan because Codex is unavailable and Fable has no included allowance.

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
  for Standard or Deep. Deep execution always stays in Claude Code.
  Mechanical keeps its original route. Omit effort at launch and in the
  needs file when the picker returns null. For execution, preflight checks
  whether one step of the preferred route still fits.
- Run preflight as UNATTENDED RUNS in SKILL.md says, with a needs file that
  lists, besides the step's own needs:
  ```json
  {
    "tools": [{ "name": "codex", "install": "npm install -g @openai/codex" }],
    "run": { "unattended": true, "deadlineMinutes": 30, "idleExitMinutes": 3 },
    "model": { "tier": "standard", "role": "execute", "tool": "Codex",
               "attempt": 1, "name": "gpt-6.3-astra", "effort": "medium" },
    "steps": 1,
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
  Put the step's own high estimate for each window in estimateHigh, and
  the run's time limit in deadlineMinutes. On Pro keep the week first.
  On Plus put the 5-hour window first. Pass that first reading to
  --usage-used. A `codex` known only as an alias fails the tools check.
- Write the first reading into the stage row as its before value, and note
  `git status --short` and `git rev-parse --short HEAD`.
- Write the prompt to prompt.md in the task's temp folder, as PROMPTS FOR
  OTHER SESSIONS says: the tier line, the plan file and the steps to run,
  the files it may touch, its done check, when to stop, and "Do not commit,
  stage, switch branches or push."
- Add two lines for Codex's sandbox, which can block git's file system
  monitor, process lookup and servers on localhost:
  "Run every git command as git -c core.fsmonitor=false, so a monitor
  error does not read as a change." and "When the full test suite fails
  only on tests the sandbox blocks, such as process lookup or localhost,
  list them and go on: the session that started you runs it again."

PLANNER RUNS
Run the picker with --role plan and --tier standard or deep. Without
--tool it returns the preferred route. Check LIMITS before launching it.
An explicit --tool shows that tool's route. Use the selected model and
effort for both launch and resume, including xhigh for Codex Extra High.

If Codex is missing or full, pick --tool "Claude Code". Standard uses
Opus 5.5 High. For Deep, pass --account <current-id> --reading <file>
--estimate-high <percent> --reserve <percent> from a fresh Claude usage
reading as preflight/references/needs.md describes. Check again immediately
before launch and after any account change. Without proof of included Fable
capacity, report the limitation and use Opus 5.5 Extra High. Never infer
access from a plan name, model list or credits, buy usage or try a paid call.
Use PLAN IN CLAUDE CODE in prompts.md. The same planner drafts, receives
the answers and edits only the plan and index. Send the one Deep review
back to that planner.

In Codex use PLAN IN CODEX in prompts.md. Omit --write for the draft or
use -s read-only with the CLI.
Keep the exact thread ID from the launch or the CLI's thread.started
event with --json. Use the CLI from the start if the plugin cannot return it.

Read the draft and questions from the completed turn as AFTER THE RUN
describes. Ask the author in one round. Resume by ID through the runner
with plans/ as the writable working directory. For example, use this
command after the runner's -- separator.

  codex exec -C <repo>/plans -s workspace-write -c approval_policy=never resume -m <model> -c model_reasoning_effort=<effort> -o <temp>/plan-report.md <thread-id> - < <temp>/answers.md

Limit edits to the plan and index. Check the writable roots and the diff.
For Deep review findings, repeat the resume command with the findings as
input. Read each turn's own -o report or matching task_complete event,
then check the plan and index in Claude Code.

THE RUN
Start Codex from this chat, by the first route this session has. Take the
model and the effort from the picker, the effort in lower case: low, medium,
high or xhigh.
- The Codex plugin for Claude Code. When the agent list has
  codex:codex-rescue, start that agent with this prompt:
  `--write --wait --cwd <repo> --model <model> --effort <effort> Read <temp>/prompt.md and follow it.`
  --write gives Codex write access; without it the run is read-only.
  --cwd is the absolute path of the repository the plan works in. Without
  it Codex runs in this session's folder, and reads the wrong files when
  the plan is in another repository.
  --wait only asks for a run in the foreground. The agent's Bash call can
  still move to the background after about three minutes. The agent then
  answers before Codex ends, with words such as "not finished". That
  answer is not Codex's report: wait for Codex as AFTER THE RUN says,
  before checking anything. Leave the plugin's review gate off: it spends
  the Codex allowance on every stop.
- The Codex CLI. Without the plugin, start Codex through the runner, with
  the tool's background feature:
  ```bash
  node <drive>/scripts/run-log.mjs --timeout 1800 --name codex-step-3 -- codex exec -m <model> -c model_reasoning_effort=<effort> -c approval_policy=never -s workspace-write -C <repo> -o <temp>/codex-step-3.md "Read <temp>/prompt.md and follow it."
  ```
  Set --timeout to twice the likely run time, and to 1800 until the
  executor's run time is measured. Check on it as long-commands.md in the
  drive skill says. Codex's report is in the -o file.
- Never add --dangerously-bypass-approvals-and-sandbox, and never ask for a
  sandbox wider than workspace-write.

AFTER THE RUN
Check the work here as if a stranger wrote it.
- First make sure Codex has ended: the run's log, the newest file under
  ~/.codex/sessions/YYYY/MM/DD/, has an event_msg line of type
  task_complete. Until it has, Codex may still be editing files.
- When the agent answered before that line was written, wait for it in a
  shell command run in the background, with a deadline of 30 minutes or
  the run's own. Past the deadline, report the run as unfinished and stop
  there, since Codex may still be editing files.
- Codex's final report is that line's payload.last_agent_message. Read it
  there when the agent answered early; with codex exec it is also in the
  -o file.
- The same log has a turn_context line naming the model, effort and sandbox_policy Codex
  really used. A run on any other model is reported, and its work is
  checked as that model's.
- `git rev-parse --short HEAD` is unchanged, and `git status --short` shows
  only the step's paths beside the ones dirty before the run.
- Run the gate here, outside Codex's sandbox, then the fresh review that
  Verifying in AGENTS.md asks for, on a model of another family than the
  executor's.
- Read the limits again. Fill in the stage row: actual % of the same
  window, run time, tool Codex, the model, subscription and run type.
- A step that fails its check goes back once to the same executor, with the
  failure. After two failed tries it goes to the retry row of the role
  table.

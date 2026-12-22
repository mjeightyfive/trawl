ESTIMATES AND PROPOSALS
This file holds the rules for proposing work, watching the usage window and
estimating what work costs. AGENTS.md sends every session here before its
first estimate, and /scope reads it once per session. <data> is the data
folder: $SKILLS_DATA_DIR, or ~/.ai when that is unset.

PROPOSING WORK
Name the planner and the executor, each with its tool and effort, with an
estimate, at these points:
- at the start of a chat, before the first task of more than a few steps;
- when the scope changes enough to move the estimate: the high estimate
  moves by a third or more, or the work no longer fits the window;
- when what is left of the window reaches the handoff reserve;
- when work moves to another session or tool, or another tool or model is
  recommended because a usage limit is near;
- when I ask for an estimate or a plan, and in every plan file's Status.
Elsewhere, a recommendation names only its tier: Deep, Standard or
Mechanical. The effort table below gives the planner and the executors for
each tier, and the role table after it says when to use each one.

More than one task gets one row per task:

| # | Step | Tier | Model and effort | % of window | % of week | Week after | Start → done | Author's part |
|---|---|---|---|---|---|---|---|---|

- In Model and effort, name the planner and executor. Give the tool, model
  and effort for each.
- Give both shares as low / likely / high percentages of the tool's limits.
  Use the usage log for the window estimate, as CALIBRATION ROWS says.
  Mark a figure "guess" where no rows exist. On Claude plans the window
  lasts five hours.
- Multiply each window figure by the week factor from `calibration advise`.
  If the plan has only a weekly window, as on Codex with ChatGPT Pro,
  use the tool's weekly reading and give the same share in both columns.
- Start Week after at the current weekly reading. Add each row's likely
  week share to the previous total. Start again at zero when the week resets.
- Give each step's likely agent run time in hours and minutes, scaled as
  STAGE REPORTS says. Start the clock when the set starts. Add each run time
  and any wait for the author to get the likely finish, as in Thu 18:00 → 19:40.
  List the author's action and wait time in Author's part. Start the next
  dependent step when that wait and the work are done.
- For each plan, give current usage and reset times for both window and week.
  Say which steps fit this window, how many windows the set needs and how
  long the agents will run in total. Add the high week shares to current use.
  Name the first row that would pass the weekly limit before it resets.
- A single task uses the line below. Follow it with the same facts, including
  both share ranges, Week after, run time, clock start and finish, and any
  wait for the author.
  `<!-- skills:models:proposing-line:begin -->Deep — plan: gpt-6.3-astra High (Codex) · Opus 5.6 Extra High (Claude Code, when Codex is missing or full) · Opus 5.6 High (Claude Code, to review once) · execute: Opus 5.6 High (Claude Code) · Opus 5.6 Extra High (Claude Code, after two failed tries)<!-- skills:models:proposing-line:end -->`.
- A step that needs no model, such as running a gate or a commit, is listed
  as "no model".

The effort table. `skills-setup models` rewrites it and the line above.

<!-- skills:models:effort-table:begin -->
| Tier | Work | Plan with | Execute with |
|---|---|---|---|
| Deep | Architecture, multi-file refactor, repo audits, debugging that resists a first guess, work that is hard to undo | gpt-6.3-astra High (Codex) · Opus 5.6 Extra High (Claude Code, when Codex is missing or full) · Opus 5.6 High (Claude Code, to review once) | Opus 5.6 High (Claude Code) · Opus 5.6 Extra High (Claude Code, after two failed tries) |
| Standard | Feature work against a clear spec, a contained fix, a review | gpt-6.3-astra High (Codex) · Opus 5.6 High (Claude Code, when Codex is missing or full) | gpt-6.2-sol Medium (Codex) · Opus 5.6 Medium (Claude Code, when Codex is missing or full) · gpt-6.2-sol High (Codex, after two failed tries) · Opus 5.6 High (Claude Code, after two failed tries when Codex is missing or full) |
| Mechanical | Renames, file moves, config edits, executing an already-written plan | none: the plan is already written | gpt-6.1-terra Low (Codex) · Haiku 5.5 (Claude Code) |
<!-- skills:models:effort-table:end -->

The role table: every planner and executor, in the order to try them.
`skills-setup models` rewrites it too, with references/routing.json, which
`node <scope skill folder>/scripts/pick-model.mjs` reads to pick the model
for one step. Use its weekly quota to choose a model. Use the calibration
rows to estimate the shares of the window and week.

<!-- skills:models:role-table:begin -->
Snapshot of 2026-12-22. Score averages the LiveBench role score and CursorBench at the selected effort. We estimate cost using the ratio of that effort’s price to High on the same model. Default effort uses the LiveBench score and cost directly. Quota is the share of one week's allowance that one successful task uses: at API prices, a week of Max 5x is worth about $785, and a week of ChatGPT Pro 5x is worth about $265.

| Role | # | Model | Tool | Use when | Score | Quota |
|---|---|---|---|---|---|---|
| Planner | 1 | gpt-6.3-astra High | Codex (ChatGPT Pro 5x) | Deep plans | 69.47 | 1.6585% per plan |
| Planner | 2 | Opus 5.6 Extra High | Claude Code (Max 5x) | Deep plans, when Codex is missing or full | 71.10, without instruction following | 2.7363% per plan |
| Planner | 3 | Opus 5.6 High | Claude Code (Max 5x) | Deep plan review, to review once | 71.15, without instruction following | 1.9249% per plan |
| Planner | 4 | gpt-6.3-astra High | Codex (ChatGPT Pro 5x) | Standard plans | 69.47 | 1.6585% per plan |
| Planner | 5 | Opus 5.6 High | Claude Code (Max 5x) | Standard plans, when Codex is missing or full | 71.15, without instruction following | 1.9249% per plan |
| Executor | 1 | Opus 5.6 High | Claude Code (Max 5x) | Deep steps | 76.82, without instruction following | 3.0624% per coding step |
| Executor | 2 | Opus 5.6 Extra High | Claude Code (Max 5x) | Deep steps, after two failed tries | 76.77, without instruction following | 4.3533% per coding step |
| Executor | 3 | gpt-6.2-sol Medium | Codex (ChatGPT Pro 5x) | Standard steps | 68.73 | 0.7048% per coding step |
| Executor | 4 | Opus 5.6 Medium | Claude Code (Max 5x) | Standard steps, when Codex is missing or full | 75.62, without instruction following | 2.4122% per coding step |
| Executor | 5 | gpt-6.2-sol High | Codex (ChatGPT Pro 5x) | Standard steps, after two failed tries | 69.98 | 0.9457% per coding step |
| Executor | 6 | Opus 5.6 High | Claude Code (Max 5x) | Standard steps, after two failed tries when Codex is missing or full | 76.82, without instruction following | 3.0624% per coding step |
| Executor | 7 | gpt-6.1-terra Low | Codex (ChatGPT Pro 5x) | Mechanical steps | 60.06 | 0.2526% per coding step |
| Executor | 8 | Haiku 5.5 | Claude Code (Max 5x) | Mechanical steps | 68.25 | 0.4235% per coding step |

ChatGPT Pro 5x gives gpt-6.3-astra 3 times the usage its API price buys, so its quota is divided by 3.
<!-- skills:models:role-table:end -->

- Enforcement does not travel. Outside Claude Code there is no
  `permissions.deny`, only Cursor's allowlist Run Mode, Codex's sandbox mode
  and the prose in AGENTS.md. Say so when a step runs near git.
- A handed-off prompt is the same in every tool but for the model, the
  effort and the enforcement. It names its finish line and when to stop and
  report.
- A helper agent that reads or searches runs on Haiku 5.5 in Claude Code, or the Mechanical
  executor elsewhere; one that reviews follows Verifying in AGENTS.md. Name the model and
  effort on each launch unless the table gives no effort. For Haiku, omit effort.
- Effort, when nothing else in this file names one: high to plan and for Deep steps, medium for Standard
  steps, and max only when the author asks. Max costs far more tokens for a small gain, as
  PLANNING says.

PLANNING
Use PLANNER RUNS in executors.md and the planner prompts in prompts.md.
Pick the model and effort for each tier. Prefer Codex when it has room.
If Codex is missing or full, use Claude Code. Standard uses Opus 5.6 High.
Deep uses Opus 5.6 Extra High. Fable and Max need an explicit request.
- Start with a read-only draft and up to four questions with recommended
  defaults. Ask them together. Return the answers to the original planner.
- Limit writes to the plan and index under plans/. After two rounds without
  a new decision, list each unresolved point and its options in the plan.
- Check both files against the answers and template. For Deep plans only,
  use one fresh Opus 5.6 High reviewer in Claude Code, even for an Opus draft.
  Return up to five findings to the original planner. It decides what to
  change. Check the revised files.

FIRST REPLY
The first reply to a task of more than a few steps asks everything at once.
- Restate the goal and the check that proves it is done.
- List what you assume.
- Ask every question whose answer changes the work, at most four, in one
  round, each with a recommended default.
- Look first in any path the author named, then in the project repository,
  then in its parent folder, one level up at a time. Leave the home folder itself, Desktop and
  Documents alone unless the task needs them.

WINDOW
Every session watches the usage window, not only a scoped one.
- The handoff reserve that Long runs in AGENTS.md checks a job against is
  8% of the window, or 15% when another session shares the account.
- When the job will not fit, say so before starting, in one line: what fits
  now, what spills into the next window, and when this one resets. Then
  start on what fits.
- Read usage, or the context size where the tool reports none, before a
  stage, before launching agents and near the reserve.
- Hours of activity, which Long runs in AGENTS.md counts, are clock hours
  with at least one entry in the session's transcript, which every call
  writes. Read them with
  `node <scope skill folder>/scripts/session-age.mjs` each time you read
  usage. Where it prints "unknown", as outside Claude Code, write the start
  time from `date` into the task file at the start, and count from that.
- When the remainder reaches the reserve, finish the change in hand so
  nothing is left broken, and stop. Ask whether to write a handoff: where
  the work stands, what is verified and what is next, in the plan file, for
  a fresh session. Unattended, write it without asking.
- An unattended executor's run time is timed apart from interactive stages:
  give its estimate row "run": "executor", or "executor" in a stage table's
  "Runs as" column, and read it with `calibration advise --run executor`.
  Until that prints a measured factor, give its run time as 0.5 to 6 min,
  the range ten executors took on 2026-12-09, not a scaled guess.
- Codex has a weekly window on Pro and both 5-hour and weekly windows
  on Plus. Read the available windows as LIMITS in executors.md says, before and after each Codex run.

STAGE REPORTS
The author sees progress without asking for it.
- At each stage boundary, report one line and update the plan's status row:
  Stage 3 of 7 done: <what is verified>. Window 42% used, week 51% used.
  Left: 4 stages, about 1 h 10 min (2 interactive stages × 0.42, measured;
  2 executor runs at 0.5 to 6 min each). Next: <stage>.
- The time left is the sum of the remaining stages' likely run times, each
  scaled as the time line of `calibration advise` for its kind of run says,
  not the usage line "scale estimates by". A stage
  whose "runs as" cell reads executor takes the executor line that advise
  prints, as WINDOW says; every other stage takes the default line. An
  executor stage with no measured factor counts 0.5 to 6 min, as that line
  says, and is not marked "guess". An interactive stage with no factor
  counts its likely run time, and the sum is marked "guess". Run it as
  `node <scope skill folder>/scripts/calibration.mjs advise --tool <tool>
  --model <model> --plan <plan> --plans plans`, with `--run executor`
  added for executor stages, from the project root; in a project that
  `skills-setup` set up, the folder is `.agents/skills/scope`.
- Report a stall or a timeout the moment it is found, in one line: the
  command, its last output line, and the next action.
  .agents/skills/drive/references/long-commands.md says how the runner
  finds them.

LOGS
The agent logs its own work by default, and that comes first.
- Run commands through .agents/skills/drive/scripts/run-log.mjs, which keeps
  the full output in a log the agent can read.
- A command that may outlast the tool's time limit, or two minutes, runs in
  the background with --timeout, as
  .agents/skills/drive/references/long-commands.md describes.
- Ask the author to paste output, or for a file path to read, only for
  output the agent cannot produce or read itself, such as a command only the
  author may run.

DATA FOLDER
<data> holds only subscriptions.json, which PLAN reads, and files that
skills-setup keeps there. Working files go where Long runs in AGENTS.md puts
them.

PLAN
Every percentage is a share of one plan's limits, so the plan travels with
it. Never assume one.
- Read the plan from <data>/subscriptions.json, which maps each tool to its
  plan ({"Claude Code": "Max 5x"}). When that has no entry for this tool,
  ask me once, offering Max 5x as the default, and save the answer there.
  Unattended, use Max 5x and say so.
- Use each tool's plan for its estimates. When several tools share a step,
  label the figures in each column by role, such as plan, review or execute.
  Keep a separate weekly total for each account.
- When the tool reports a different plan, say so in one line in the first
  reply and keep the file's. The tool's percentages are readings of the
  real limits either way.
- Claude plans convert by their published multiples of Pro: Pro 1,
  Max 5x 5, Max 20x 20. A stage that took 10% on Pro estimates at 2% on
  Max 5x. Mark a converted figure's basis "scaled". Once three measured
  rows exist for this tool, model and plan, use only those.
- Codex multiples are Plus 1, Pro 5x 5 and Pro 20x 20. Divide a Plus
  weekly reading by 5 for Pro 5x and mark it "scaled". Compare like
  windows only. Prefer measured rows once three exist for that plan.
- For tools without published multiples, other plans give relative sizes only.

CALIBRATION ROWS
The usage log records readings across projects. Stage tables in this
project's plan files add usage and run time samples. Each stage-table row
keeps a stage's estimate, written before the stage starts, and its actual %
and run time, filled in at its boundary. Estimates only improve if each
estimate is paired with what it actually cost.
- Before estimating, run `node <scope skill folder>/scripts/calibration.mjs
  advise --tool <tool> --model <model> --plan <plan> --plans plans` and scale
  the window estimate by the usage factor it prints. Give the basis it names.
- For plans with separate window and week limits, use the week factor
  that `advise` prints. It gives the rise in weekly usage for each percentage
  point of window usage. It uses log readings across models on the same
  tool and plan, including readings taken while another session shared the
  account, because both limits belong to the whole account. With too few
  samples, mark week figures "guess".
- A stage without an estimate has no sample.
- Write measured run times as `N min N s`, including `0 min 53 s` and
  `5 min 0 s`. If a run finished and you have only a rough time, write
  `about N min`. Use `unknown` for partial or missing times. Put explanations
  in Basis.
- A reading that was not taken is "unknown", never 0. Stages that ran in
  parallel, or were not re-read in between, share one actual.
- The handoff gets an estimate and an actual of its own, so the reserve
  becomes a measured figure.
- A whole task gets one estimate before work starts and one actual when the
  final acceptance decision is made.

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

| # | Step | Tier | Plan with | Execute with | Estimate |
|---|---|---|---|---|---|

- The estimate is one column: the share of the usage window on my plan that
  the step will take, low / likely / high. It comes from the usage log where
  rows for this tool, model and plan exist, as CALIBRATION ROWS says, and is
  marked "guess" where none do. PLAN says which plan to use.
- Every estimate also gives a rough agent run time in hours and minutes.
- A set of steps adds where the window stands now and when it resets, how
  many windows the set needs, which steps fit in this one, and the run time
  of the whole set.
- A single task carries the same information on one line, followed by its
  estimate: `<!-- skills:models:proposing-line:begin -->Deep — plan: Fable 5.2 High (Claude Code) · gpt-6.2-astra High (Codex, to review once) · execute: Opus 5.5 High (Claude Code) · gpt-6-astra High (Codex, after two failed tries)<!-- skills:models:proposing-line:end -->`.
- A step that needs no model, such as running a gate or a commit, is listed
  as "no model".

The effort table. `skills-setup models` rewrites it and the line above.

<!-- skills:models:effort-table:begin -->
| Tier | Work | Plan with | Execute with |
|---|---|---|---|
| Deep | Architecture, multi-file refactor, repo audits, debugging that resists a first guess, work that is hard to undo | Fable 5.2 High (Claude Code) · gpt-6.2-astra High (Codex, to review once) | Opus 5.5 High (Claude Code) · gpt-6-astra High (Codex, after two failed tries) |
| Standard | Feature work against a clear spec, a contained fix, a review | Opus 5.5 High (Claude Code) | gpt-6.2-sol Medium (Codex) · Opus 5.5 Medium (Claude Code, when Plus runs out) |
| Mechanical | Renames, file moves, config edits, executing an already-written plan | none: the plan is already written | gpt-6.1-terra Low (Codex) · Haiku 5.5 (Claude Code) |
<!-- skills:models:effort-table:end -->

The role table: every planner and executor, in the order to try them.
`skills-setup models` rewrites it too. Its quota is a share of the week,
for choosing a model; an estimate is a share of the usage window, from the
calibration rows.

<!-- skills:models:role-table:begin -->
Snapshot of 2026-12-08. Plan with the first planner whose "use when" fits, then give each step to the first executor whose "use when" fits. Score is the mean of the benchmark tests for that role, measured at high effort or above; the effort shown is the one to run. Quota is the share of one week's allowance that one successful task uses: at API prices, a week of Max 5x is worth about $785, and a week of ChatGPT Plus is worth about $53.

| Role | # | Model | Tool | Use when | Score | Quota |
|---|---|---|---|---|---|---|
| Planner | 1 | Opus 5.5 High | Claude Code (Max 5x) | Standard plans, and every planning discussion | 69.7 | 1.3% per plan |
| Planner | 2 | Fable 5.2 High | Claude Code (Max 5x) | Deep plans, which include any plan that is hard to undo or that an executor follows without judgement | 80.8 | 1.8% per plan |
| Planner | 3 | gpt-6.2-astra High | Codex (ChatGPT Plus) | A review, once, of a Deep plan Fable wrote: at most five problems | 74.0 | 13.7% per plan |
| Executor | 1 | gpt-6.1-terra Low | Codex (ChatGPT Plus) | Small, exact steps: one file, or a clear list of requirements | 87.4 | 2.7% per coding step |
| Executor | 2 | gpt-6.2-sol Medium | Codex (ChatGPT Plus) | Steps with several parts | 83.1 | 2.5% per coding step |
| Executor | 3 | Opus 5.5 Medium | Claude Code (Max 5x) | Long or hard steps, and every step once Plus runs out | 79.8 | 1.3% per coding step |
| Executor | 4 | Haiku 5.5 | Claude Code (Max 5x) | Mechanical edits: renames, file moves, config | 70.8 | 0.2% per coding step |
| Executor | 5 | gpt-6-astra High | Codex (ChatGPT Plus) | Retry a short, hard step that failed twice | 87.6 | 7.1% per coding step |

Not on these subscriptions, for comparison only: Gemini 4 Neon (Google AI Pro), planner 83.7, executor 84.3; Gemini 4 Hydrogen (Google AI Pro), planner 65.3, executor 69.8; Grok 4.7 (xAI), planner 57.2, executor 47.4.
<!-- skills:models:role-table:end -->

- Enforcement does not travel. Outside Claude Code there is no
  `permissions.deny`, only Cursor's allowlist Run Mode, Codex's sandbox mode
  and the prose in AGENTS.md. Say so when a step runs near git.
- A handed-off prompt is the same in every tool but for the model, the
  effort and the enforcement. It names its finish line and when to stop and
  report.

PLANNING
Opus 5.5 runs every planning discussion and writes Standard plans. Fable
5.2 writes a Deep plan once, and gpt-6.2-astra may review that plan once,
each in a fresh session after the discussion has settled it. Planning
tokens go on the discussion: every turn re-reads the whole conversation,
and a model switch re-reads it without the cache, because a prompt cache
serves only the model that wrote it.
- Discuss with Opus 5.5 at high effort, in plan mode, in one session. Ask
  every open question in one round. Keep a running list of decisions in the
  draft plan as they are made, so the state is not only in the chat. Once
  the discussion settles, write plans/NNN-slug.md as AGENTS.md says.
- After two turns with no new decision, stop discussing. Write the open
  point into the plan as a decision for me, with its options.
- The tier picks the planner: Opus for Standard, Fable for Deep. Work that
  is hard to undo, such as a data migration, money, a security boundary or
  a public interface, counts as Deep, and so does a plan a cheaper executor
  will follow step by step without judgement.
- Fable starts a fresh session from plans/NNN-slug.md and the files it names,
  never by a model switch mid-discussion. It runs at high effort, and at
  xhigh only when a plan written at high left a gap that an executor hit.
  Never at max: LiveBench measured Fable lower at max than at xhigh.
- gpt-6.2-astra reviews only a Deep plan Fable wrote. Give it the plan
  file in a fresh Codex session at high effort, and ask for at most five
  problems, each naming the step it breaks, not a rewrite. The planning
  session decides what changes.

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
- When the remainder reaches the reserve, finish the change in hand so
  nothing is left broken, and stop. Ask whether to write a handoff: where
  the work stands, what is verified and what is next, in the plan file, for
  a fresh session. Unattended, write it without asking.

STAGE REPORTS
The author sees progress without asking for it.
- At each stage boundary, report one line and update the plan's status row:
  Stage 3 of 7 done: <what is verified>. Window 42% used. Left: 4 stages,
  about 1 h 10 min (likely estimates × 0.30, measured). Next: <stage>.
- The time left is the sum of the remaining stages' likely run times,
  scaled by the time factor that `calibration advise` prints for the tool,
  model and plan that run the stages. Without a factor, give the sum and
  mark it "guess". For example, `node bin/cli.mjs calibration advise --tool
  "Claude Code" --model "Opus 5.5" --plan "Max 5x"` printed "scale time
  estimates by 0.30 (7 samples, measured)" on 2026-12-09.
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
- Estimates are on the plan of the tool that runs the step, in one column.
  A step that uses more than one tool gets one figure per role in that
  column, each on its own tool's plan: "plan: …", "review: …" and
  "execute: …".
- When the tool reports a different plan, say so in one line in the first
  reply and keep the file's. The tool's percentages are readings of the
  real limits either way.
- Claude plans convert by their published multiples of Pro: Pro 1,
  Max 5x 5, Max 20x 20. A stage that took 10% on Pro estimates at 2% on
  Max 5x. Mark a converted figure's basis "scaled". Once three measured
  rows exist for this tool, model and plan, use only those.
- Other tools publish no multiples. Rows from another of their plans give
  relative sizes only.

CALIBRATION ROWS
The usage log is the stage table in this project's plan files. Each row
keeps a stage's estimate, written before the stage starts, and its actual %
and run time, filled in at its boundary. Estimates only improve if each
estimate is paired with what it actually cost.
- Before estimating, read the finished rows for this tool, model and plan
  in earlier plan files. With three or more, scale the new estimate by how
  their actuals compared with their likely estimates, and mark the basis
  "measured". With fewer, mark it "guess".
- A stage without an estimate has no sample.
- A reading that was not taken is "unknown", never 0. Stages that ran in
  parallel, or were not re-read in between, share one actual.
- The handoff gets an estimate and an actual of its own, so the reserve
  becomes a measured figure.
- A whole task gets one estimate before work starts and one actual when the
  final acceptance decision is made.

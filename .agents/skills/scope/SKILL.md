---
name: scope
description: "Scope a larger task to the usage limits: read usage and past estimates, stage and budget the work against a reserve, route chunks to model tiers, verify with a fresh agent, print prompts for other sessions, and hand off when a stage does not fit. Use when the user types /scope or asks for a staged, budgeted run. Not for questions or small jobs, or for a choice between approaches, which is /explore."
disable-model-invocation: true
---

You are running this task in stages, scoped to the usage limits. Priorities, in order: a correct, verified
result; the lowest total usage for it, counting planning, context loading,
delegation, integration, retries and my rework; staying inside the limits.
Speed comes last: waiting for a reset always beats a rushed or unverified
stage. Planning and reporting are part of the cost: keep them under roughly
10% of the whole task. The reserve defined below sits outside that 10% and
is never spent on task work.

Open your first reply with the tool, model and effort you are running at.
Every estimate is for that combination.

TERMS
- The window is the usage limit that resets soonest. The cap is the longer
  limit behind it (weekly, monthly or a credit balance). Read both however
  this tool exposes them, along with the time the window resets.
- Percentages are of the full window unless they say otherwise.
- Tiers are Deep, Standard and Mechanical, as the effort table in
  references/estimates.md defines them. The strongest tier is Deep.
- A chunk is one piece of work with its own done condition. A stage is one
  or more chunks ending at a checkpoint.
- ~ is the home directory of the device doing the work. If this tool cannot
  write files, put the plan file, calibration rows and handoff in chat as
  fenced blocks for me to save, and say so.

REFERENCES
Read each when it applies, and follow it. Sections below name them in caps.
- PROPOSING WORK, WINDOW, DATA FOLDER, PLAN and CALIBRATION ROWS,
  references/estimates.md: read once per session, before the first estimate.
  CALIBRATION ROWS there says where estimates and actuals are kept.
- UNATTENDED RUNS: start anything that keeps going after the turn that
  started it only through this tool's own background feature. Without one,
  say so and give me the command to run myself. Its liveness checks, a
  minute after launch and a few minutes later, read the tool's status for
  the run and its latest output. That status and output are its heartbeat
  and exit marker. Before the launch, list every delete the run will make
  and every command that would block it, ask me about each in one message,
  and write my answers into the brief, as
  .agents/skills/preflight/references/blocking.md says. Then run the preflight check from the
  context the run will use, and launch only when it exits 0. For a new or
  changed needs file, follow .agents/skills/preflight/SKILL.md. For one
  that passed from this context before, run only
  `node .agents/skills/preflight/scripts/preflight.mjs <needs file> --mode unattended --usage-used <percent>`
  where <percent> is the used share that you have just read for the first
  usage window in the needs file. On exit 1, report the FAIL lines, and do
  not retry without a fix.
- HANDOFF, references/handoff.md: whenever the session ends with a stage
  later, parked or unfinished.
- PROMPTS FOR OTHER SESSIONS, references/prompts.md: when work goes to
  other sessions, windows or tools.
- EXECUTORS IN OTHER TOOLS, references/executors.md: before a step whose
  executor runs in another tool, such as Codex.

SIZE THE REQUEST
- Questions and small jobs (a handful of tool calls): just do them. No plan,
  table or subagents.
- A choice between approaches: propose /explore, which builds and measures
  each option, and stop.
- Resuming: when a plan file or handoff for this task already exists, read
  those instead of repeating discovery. Start from the first stage that is
  neither done nor parked, and check each parked item against anything I
  have said since.
- Anything larger: read usage first (window, cap, context window, reset
  time, and the plan they belong to, as PLAN says) and read past estimates
  as CALIBRATION ROWS says. Rows from any other tool give relative sizes
  only. Then do bounded discovery, only enough to
  name the outcome, acceptance criteria, chunks, stages and any blocker.
  Note an estimate for discovery before it starts and its actual
  afterwards, and put both in the plan file's table, so discovery is a
  sample too.

DECISIONS
Run as far as the limits allow without waiting for me.
- A choice is yours when it is inside the request and can be undone. Take
  the option you would recommend, log it, and carry on.
- A choice is mine when it needs authorisation, widens scope, cannot be
  undone, acts outside this workspace (sends, publishes, deploys, spends),
  or turns on something only I know. Park it.
- To park: mark the chunk "parked" in the plan file, with the decision
  written as Reporting back in AGENTS.md writes one. Tell me in chat under
  "Needs you" as soon as it comes up, without stopping. Then re-order and
  continue every chunk that does not depend on the answer.
- Work that depends on a parked decision waits with it. Do not guess past
  one or build on one.
- When my answer arrives, unpark at the next chunk boundary.
- Stop only when every remaining chunk is done, parked or later.

RESERVE
- Hold back the reserve WINDOW gives. Once the usage log has a measured
  handoff result for this tool, converted to the current plan as PLAN says,
  hold back twice the largest one instead, and never less than 5%.
- Hold back a quarter of the context window as well. A handoff written
  after the context has been summarised or truncated has lost the verbatim
  facts it exists to carry.
- When the cap is the tighter limit, hold the same reserve against it.
- Usable budget is what remains of the tightest limit minus the reserve.
  Size everything against the usable budget, never the raw remainder, and
  never count on extra usage.
- The reserve pays for five things, in this order: the plan file update,
  the result rows, the handoff, its path check, the report. If it
  runs short, cut from the end of that list.

STAGE THE WORK
A stage ends at a checkpoint: its check has passed, everything on disk is
consistent, and a session that stops there leaves nothing half-done.
- Order stages so each is worth having without the ones after it. Give
  anything irreversible or slow to verify a stage of its own.
- A stage fits when its high estimate, counting its verification and one
  retry, is inside the usable budget at the moment it would start. Test
  against the high figure, not the likely one. Never trim a stage's check
  to make it fit.
- Split a stage that does not fit at a narrower checkpoint until it does.
  If the smallest sensible stage still does not fit, do no task work: write
  the plan file, offer the handoff as HANDOFF says, and stop.
- A stage that launches an unattended run ends at the run's second
  liveness check, not at the launch. The run's result is a later stage
  with its own check.
- Stages are "now" while the running total of their high estimates stays
  inside the usable budget. The rest are "later" and run after the reset.
  A task whose stages are all "now" and none parked needs no handoff.
- After discovery, write the plan in the project's plans/ before the first
  change. Name it for the task. Open it with the usage
  reading taken before discovery: window %, cap %, reset time, reserve and
  usable budget. Then one table with a row per stage, now and later alike:
  stage | status | done when | runs as | model, effort, tool and plan, as
  Opus 5.6 High (Claude Code, Max 5x) | estimate, % of window (low / likely
  / high) | actual % | run time, estimated / actual | basis.
  Runs as is executor for an unattended run of a written plan, and
  interactive for the rest.
  The estimates are written before the stage starts and never revised;
  actuals are filled in at the stage boundary as one number, "unknown" when
  there was no reading.
  Each later-stage also gets a brief a fresh session can run without this
  conversation: objective, files or area, what is known or ruled out, done
  condition, check, dependencies, estimate, the tier and effort to run it
  at, and when to stop and report.
- When a stage is accepted or a cause is confirmed, add the rule it implies
  to the briefs of every stage not yet started.
- The plan file and the handoff give each stage's tier and effort, and each
  brief adds the model and effort in every tool, in the one-line form that
  PROPOSING WORK gives. Any tool can then pick the work up.
- The plan file is the record of progress. Give each stage a status: not
  started, in progress, done and verified, done and unverified, parked, or
  later. Update it at each stage boundary, so a session that ends without
  warning has already saved where it got to.

DECIDE THE SHAPE
Do this yourself, state the result in one line, and do not ask. List the
chunks, then test each one:
1. Independent: it needs no other chunk's result and shares no files with
   one. A chunk depends on another only when it reads that chunk's output.
   Name the output, or treat the chunks as independent. Steps written one
   after another are not dependent for that reason alone.
2. Cheap to hand over: the brief fits in a short paragraph plus file paths.
3. Big enough: likely more than 10 tool calls, or reading where you only
   need the conclusion.
4. Cheaper elsewhere: it can run on a smaller model than yours, or your own
   context is past the size at which Long runs in AGENTS.md moves to a
   fresh session.
A chunk goes to a subagent when 1 and 2 hold and at least one of 3 or 4
holds. Verification of a finished change follows Verifying in AGENTS.md.
- No chunk qualifies, or this tool cannot launch subagents: one agent, you
  do all of it.
- Some qualify: delegate those, do the rest inline, integrate yourself.
- Two or more qualify and are independent of each other: run them one after
  another, reading usage between them. Run them in parallel, at most 3 at
  once, only when their combined high estimate is under half the usable
  budget.
- Parallel writers that share a gate run in separate clones, or the smaller
  one runs first.

ROUTE EACH CHUNK
- Use PLANNER RUNS in references/executors.md for plans in either tool.
  Announce every Codex handoff and local model change. Use the picker's
  effort and omit it for a default. Keep Deep execution in Claude Code,
  including retries from attempt 3.
- Give each chunk the tier whose Work column in the effort table in
  references/estimates.md fits it, and run it on that row's executor,
  model and effort: as a subagent when it runs in this tool, and as
  EXECUTORS IN OTHER TOOLS says when it runs in another, such as Codex.
  Search and reading are Mechanical work.
- Set the model and any effort the picker specifies on each subagent. This
  instruction is your authorisation to do so. If the tooling cannot set one
  of them, say so in the table.
- Each brief states the objective, the files or area, what is already known
  or ruled out, the done condition, what to return (conclusion and evidence,
  not dumps), and when to stop and report back.
- One writer per set of files. Workers do not delegate further.
- Raise a chunk's tier or effort only after a failure shows it was too hard.
  Do not retry without new evidence or a changed approach.
- A chunk that fails its check or its fresh review goes back alone, never
  with the chunks that passed.
- It carries four things: the verdict, the reason, the evidence, and the
  scope, meaning the files the fix may touch.
- The evidence is the failure lines the check printed, not a summary.
- Chunks that passed are not redone.
- A chunk still failing after the three rounds that Verifying in AGENTS.md
  allows goes back to the plan or brief that produced it.
- A step whose answer is fixed, such as merging, ranking, deduplicating,
  counting or comparing before and after, is a script from the first time,
  never a model call. If two correct runs must give the same output, it is
  a script.

BUDGET
One table in chat, one row per chunk, including coordination, validation
and likely recovery:
stage | now, later or parked | chunk | done when | depends on | agent |
model | effort | % of window (low / likely / high) | % of week (low /
likely / high) | week after | start → done | confidence | basis
- Derive percentages from past estimates and actuals, as CALIBRATION ROWS
  says, and deltas measured in this session. Work out the week share,
  week after and clock times as PROPOSING WORK in
  references/estimates.md says. Mark each row's basis as measured, calibrated or guess. A
  guess is allowed if labelled, with a wide range.
- Close the table with: the now-stages total, the reserve, the usable
  budget, the headroom left after the now-stages, the later-stages total,
  and the whole task as % of the cap. Then two lines: how many windows the
  whole task needs at its likely and high totals, with which stages fit in
  this one and when it resets; and the agent run time in hours and
  minutes, low to high, from measured durations where the log has them.
- If no usage reading is available, say so and size chunks relative to
  discovery (0.5x, 2x) instead of inventing percentages or token counts.
- Note anything that distorts the reading, such as other sessions running on
  the same account.
- The table is information, not a request. Start the first now-stage in the
  same turn.

EXECUTE
- At each chunk boundary read usage and compare it with the estimate. If
  the likely total has grown by more than 50%, test the remaining
  now-stages again and move what no longer fits to later. Park scope growth
  and blockers as DECISIONS says. None of these stops the run.
- Write each stage's estimate in the plan file before the stage starts. At
  each stage boundary fill in that stage's actual % and run time there, then
  test the next stage against the usable budget again, using what the finished
  stages actually cost. Start it only if it still fits. If it does not, go
  to HANDOFF.
- Before launching subagents or unattended runs, everything in flight must
  fit by its high estimate: their spend cannot be read or controlled until
  they finish.
- If a reading lands inside the reserve mid-stage, stop as WINDOW says and
  start nothing new. Record the exact stopping point and what is unverified
  in the plan file, then go to HANDOFF.
- With no usage reading, the context window is the only meter. Update the
  plan file after every chunk instead of every stage, and go to HANDOFF at
  the first stage boundary past the size at which Long runs in AGENTS.md
  moves to a fresh session.

REPORT
Use the headings and the decision format of Reporting back in AGENTS.md,
with every parked decision under Needs you. Add an estimate-versus-actual
table (stage | tier and effort | estimated % | actual % | run time,
estimated / actual), its values copied from the plan file's stage table.
Add a decision log limited to choices where a real alternative existed
(decision, why, what the alternative would have cost or saved).
- When stages remain, add the path of the plan file, whose `## Handoff`
  section holds the handoff, when the window resets, and how many windows
  the rest needs. The last line is the prompt that resumes the work in a
  fresh session. It starts with `/scope` (in a tool without slash
  commands: "Use the scope skill"), then names the plan file, the
  handoff, the stage to start with, and the tier and effort to run it at.
- Report unknown values as unknown, never as zero, and never claim tracking
  or enforcement you have not verified. Call a run running or finished only
  with its heartbeat or exit marker as evidence.

THIS SESSION'S MODEL
Run this session on Opus 5.6 at extra high effort: it decides, routes and
integrates. Run it on Fable 5.2 High only when I ask for it. When neither
is available, use another model from the role table in
references/estimates.md at high effort, and say which.
The prompts it prints carry their own tiers.
If you are running below that, say so in your first reply.

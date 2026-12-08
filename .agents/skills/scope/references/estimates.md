ESTIMATES AND PROPOSALS
This file holds the rules for proposing work, watching the usage window and
estimating what work costs. AGENTS.md sends every session here before its
first estimate, and /scope reads it once per session. <data> is the data
folder: $SKILLS_DATA_DIR, or ~/.ai when that is unset.

PROPOSING WORK
Name the model and the effort in every tool, not only the one you are in,
with an estimate, at these points:
- at the start of a chat, before the first task of more than a few steps;
- when the scope changes enough to move the estimate: the high estimate
  moves by a third or more, or the work no longer fits the window;
- when what is left of the window reaches the handoff reserve;
- when work moves to another session or tool, or another tool or model is
  recommended because a usage limit is near;
- when I ask for an estimate or a plan, and in every plan file's Status.
Elsewhere, a recommendation names only its tier: Deep, Standard or
Mechanical. The effort table below gives the model and effort for each tier
in each tool.

More than one task gets one row per task, with a column for every tool:

| # | Step | Tier | Claude Code | Cursor | Codex | Estimate |
|---|---|---|---|---|---|---|

- The estimate is one column: the share of the usage window on my plan that
  the step will take, low / likely / high. It comes from the usage log where
  rows for this tool, model and plan exist, as CALIBRATION ROWS says, and is
  marked "guess" where none do. PLAN says which plan to use.
- Every estimate also gives a rough agent run time in hours and minutes.
- A set of steps adds where the window stands now and when it resets, how
  many windows the set needs, which steps fit in this one, and the run time
  of the whole set.
- A single task carries the same information on one line, followed by its
  estimate: `<!-- skills:models:proposing-line:begin -->Deep — Opus 5.5 High · Cursor: Opus 5.5 High · GPT-5.6 Sol High · Grok 4.7 High · Codex: gpt-6.2-astra High<!-- skills:models:proposing-line:end -->`.
- A step that needs no model, such as running a gate or a commit, is listed
  as "no model".

The effort table. `skills-setup models` rewrites it and the line above.

<!-- skills:models:effort-table:begin -->
| Tier | Work | Claude Code | Cursor | Codex |
|---|---|---|---|---|
| Deep | Architecture, multi-file refactor, repo audits, debugging that resists a first guess | Opus 5.5 High | Opus 5.5 High · GPT-5.6 Sol High · Grok 4.7 High | gpt-6.2-astra High |
| Standard | Feature work against a clear spec, a contained fix, a review | Opus 5.5 Medium | Opus 5.5 Medium · GPT-5.6 Sol Medium · Grok 4.7 Medium | gpt-6.2-sol Medium |
| Mechanical | Renames, file moves, config edits, executing an already-written plan | Opus 5.5 Low · Haiku 5.5 | Grok 4.7 Fast · Opus 5.5 Low · GPT-5.6 Sol Low | gpt-6.2-sol Low |
<!-- skills:models:effort-table:end -->

- Enforcement does not travel. Outside Claude Code there is no
  `permissions.deny`, only Cursor's allowlist Run Mode, Codex's sandbox mode
  and the prose in AGENTS.md. Say so when a step runs near git.
- A handed-off prompt is the same in every tool but for the model, the
  effort and the enforcement. It names its finish line and when to stop and
  report.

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

DATA FOLDER
<data> holds only the usage log (usage-calibration.jsonl), subscriptions.json
and skills-consumers. Working files go where Long runs in AGENTS.md puts
them.

PLAN
Every percentage is a share of one plan's limits, so the plan travels with
it. Never assume one.
- Read the plan from <data>/subscriptions.json, which maps each tool to its
  plan ({"Claude Code": "Max 5x"}). When that has no entry for this tool,
  ask me once, offering Max 5x as the default, and save the answer there.
  Unattended, use Max 5x and say so.
- Estimates are on that one plan, in one column. When the tool reports a
  different plan, say so in one line in the first reply and keep the
  file's. The tool's percentages are readings of the real limits either
  way.
- Claude plans convert by their published multiples of Pro: Pro 1,
  Max 5x 5, Max 20x 20. A stage that took 10% on Pro estimates at 2% on
  Max 5x. Mark a converted figure's basis "scaled". Once three measured
  rows exist for this tool, model and plan, use only those.
- Other tools publish no multiples. Rows from another of their plans give
  relative sizes only.

CALIBRATION ROWS
<data>/usage-calibration.jsonl is the usage log, shared by every repo, tool
and session. Estimates only improve if each estimate is paired with what it
actually cost, so a sample is two rows joined by id. Write them only through
the script, which fixes the keys, checks the types and refuses a bad row:
  node "<this skill's folder>/scripts/calibration.mjs" <command>
Replace the folder placeholder with the path to the scope skill. Run it with
--help for every command, every key of a row and an example of each.
- Before estimating, run advise --tool <tool> --model <model> --plan <plan>.
  Scale the new estimate by what it prints and copy the basis it names.
- Before a stage starts, append its estimate row with
  add estimate --json '<row>', copied from the plan file, and keep the id
  it prints. A stage without an estimate gets no estimate row, and its
  sample is lost.
- At the stage boundary, append its result row with
  add result --json '<row>', covering that id. Stages that ran in parallel,
  or were not re-read in between, get one result covering all of them. A
  reading that was not taken is "unknown", never 0.
- The handoff gets an estimate and a result of its own, so the reserve
  becomes a measured figure.
- A whole task gets one estimate before work starts and one result, with
  the savings object, when the final acceptance decision is made.

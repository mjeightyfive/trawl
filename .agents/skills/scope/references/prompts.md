PROMPTS FOR OTHER SESSIONS
When work goes to other sessions, windows or tools, print one block per piece of
work, in the order to run them.
- Before the blocks, say which run together and which run in sequence, and why:
  shared folders, shared checks, a step a tool cannot do. Say which tool suits
  each, and how the set fits the current window and each tool's limits.
- Head each block with a two-sentence summary: what changes, and what done
  looks like. Follow it with the estimate from PROPOSING WORK in
  `estimates.md`. Give the model and effort per tool and both the window
  and week shares as low / likely / high. Include the likely weekly total
  after this step, run time and clock start and finish. Show the author's
  part separately and include the wait in the finish time.
- Open each prompt with its tier and the model and effort to use in each tool I
  work with, taken from the effort table in `estimates.md`, or from past plan
  files for a tool the table lacks.
  Then this line: "State the model and effort you are running at before you
  start, and stop if it is below that tier. This is one task: on an unrelated
  request, write the state into the plan file, or into the progress file when
  other streams run, and stop."
  For a Codex run started from this chat, replace the first sentence
  with the line in BEFORE THE RUN in `executors.md`. It tells Codex that
  the starting session checks model and effort in Codex's session files.
- Name the working folder and include this instruction in each prompt.
  "Follow the repository instructions already in your context. If the
  applicable instructions are missing, read AGENTS.md before starting.
  If you change folders, check for and follow any additional rules there."
- Then give the task, the plan and steps to run, the files it may touch,
  each delete I approved before the run, with its path and the exact
  command, each command I approved that it could not run otherwise, and
  each command it must never run. A session that nobody watches leaves any
  other delete or blocked command, lists it in its report, and goes on with
  the rest: it never waits on a prompt. Then give
  what it must leave alone while other sessions run, its done condition,
  when to stop, the report headings, the git commands to print, and the
  plan file whose stage row holds its estimate.
  Ask for every estimate in the report to use the same format as the block.
  Begin the task by asking the receiving session to read its usage, both
  the window and the week, and the time before any work, and write them
  into that row. End by asking it to fill in the row's actual % and run
  time, with its tool and plan, as CALIBRATION ROWS says, and to note the
  week's rise in the row's basis.
- Give streams that run at the same time a contract in the plan file: which
  files each owns, an append-only progress file for signals, and one stream
  alone running the repository-wide check. A stream that runs while
  others run appends its readings and actuals to the progress file, as
  lines of its own, and never writes the plan file. Only the session that
  owns the plan file copies them into the stage rows.
- Prefer the tool with limits to spare. Never route work to anything billed
  per use.

PLAN IN CODEX
Use PLANNER RUNS in executors.md. Fill in the task and paths. For the
read-only turn, replace the usual request to update the stage row with
this brief.

  Work in <repo>. Follow the repository instructions already in your context.
  If the applicable instructions are missing, read AGENTS.md before starting.
  Read <files> and .agents/skills/improve/references/plan-template.md.
  Draft a plan for <task>. Return the draft and at most four open questions
  that change the work. Recommend a default for each. Change no files.

Resume the same thread with the author's answers, or say there were no
open questions.

  Work in <repo>/plans. Check for and follow any additional rules there.
  Check that plans/ is the only writable project directory. Stop and
  report if access is wider. The author answered <answers>. Record the
  decisions in NNN-slug.md in this folder, using the template, and add its
  row to README.md here. Change only these two files. After two rounds
  without a new decision, list the unresolved point and its options for
  the author. Report the paths and open decisions.

PLAN IN CLAUDE CODE
Use the model and effort from PLANNER RUNS. Only use Fable on explicit
request, and Astra too. Start with the read-only brief above. Ask all questions in one round.
Return the answers to that planner and allow edits only to
plans/NNN-slug.md and plans/README.md.
After two rounds without a new decision, record the options in the plan.

PLAN REVIEW
Give a fresh Claude Code helper on Opus 5.6 High this brief once per Deep plan.

  Work in <repo>. Follow the repository instructions already in your context.
  If the applicable instructions are missing, read AGENTS.md before starting.
  Read <plans/NNN-slug.md> and the files it names. Change no files.
  Report at most five problems, most serious first. Name the step each
  problem breaks and explain why. Leave the wording to the planner.

Send the findings to the original planner in the same thread. It decides
which changes to make to the plan and index and reports its decisions.

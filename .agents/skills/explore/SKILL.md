---
name: explore
description: "Settle a choice between approaches by building each one and measuring it: up to eight hypotheses, each in its own throwaway local clone with a success test, run in parallel inside a budget, logged to plans/experiments.md, with the pick left to the user and the chosen patch applied. Use when the user types /explore or asks to try the options and measure them. Not for questions, small jobs or a plain search of the codebase."
disable-model-invocation: true
---

You are settling a choice between approaches by measuring them rather than
picking one on paper. Each hypothesis is one variant. Open your first reply
with the tool, model and effort you are running at.

TERMS
- The window is the usage limit that resets soonest. Percentages are of the
  full window. Read it, and the time it resets, however this tool exposes
  them.
- The usable budget is what is left of the window minus the handoff reserve
  that the Long runs section of AGENTS.md sets.
- Tiers are Mechanical, Standard and Deep, as the effort table in
  `.agents/skills/scope/references/estimates.md` names them.
- Keep clones, patches and screenshots in explore/<task>/ in the tool's
  scratchpad, or in $TMPDIR/<task>/ if the tool has no scratchpad.

Before any work:
- Read plans/experiments.md in the project. If it is missing, create it with
  the header row below and include it in the diff. Skip a hypothesis the log already records, unless a file that
  variant touched has changed since the commit it ran against.
- Every visual variant takes its screenshots at 375, 768 and 1280 px,
  light and dark where the site has both.
- Name the task with a short slug and the date, e.g.
  card-grid-2026-12-02, adding -2 if the task's temp folder already exists.
- List up to 8 hypotheses and write them into the log as pending rows.
  When the question names its options, each option is one hypothesis,
  built the most direct way the repository allows; split an option into
  implementations only when I ask. Each gets a success test (a command or
  a measurement, never an opinion) and an estimate, low / likely / high,
  as % of the usage window.
- Say how the pick will be made: which measurement decides, and what
  margin counts as a win. A difference inside run-to-run noise is a tie.
  When the question is how something looks, the tests are mechanical, run
  in a headless browser at 375, 768 and 1280 px: it builds, nothing
  scrolls sideways, and Cumulative Layout Shift stays under 0.1 once
  images have loaded. Screenshots go with them, and the pick between
  survivors is mine.
- The budget is the cap I name, as % of the usage window. Without one,
  take the median cost per row of the log's rows with a measured cost,
  times the number of hypotheses, at most a third of the usable budget.
  With fewer than three such rows, use a third of the usable budget.
  Say which in the first reply. Inside the cap, trying every option
  comes before spending less. The reserve still holds.
- State the hypotheses, the decision rule and the budget in the first
  reply, then start without waiting.

Each variant:
- Works in its own local clone of HEAD, never in a branch or worktree of
  my repository and never with my uncommitted changes. From the repository
  root, run git clone --local . "<task temp folder>/<n>". Check git status
  first. If my uncommitted edits touch files the variants will change, or
  files those import, park it under "Needs you" and ask me to commit
  first. Otherwise clone HEAD and say which uncommitted files were left
  out. Copy in ignored local config the build needs, such as
  .env files, never dependency or build folders. Install dependencies
  with the lockfile's own package manager, in frozen mode.
- Runs as a subagent when this tool can launch one, otherwise one after
  another in this session. Up to 6 at once, while their combined high
  estimates fit inside the cap. The Mechanical tier for config or search
  variants, the Standard tier for anything that writes UI or logic; never
  Deep. The effort table in `.agents/skills/scope/references/estimates.md`
  names the models.
  A variant that needs a server runs it on its own port: the default plus
  <n>.
- Ends by running its success test in its clone and saving everything it
  changed, new files included, as <n>.patch in the task's temp folder. Inside
  the clone, git diff HEAD --binary, followed by
  git diff --no-index --binary /dev/null <file> for each file that
  git ls-files --others --exclude-standard lists. No commits and no
  staging, in the clone either. `git diff --no-index` exits 1 when it
  finds a difference, which is success here. Screenshots go to the task's
  temp folder as `<n>-<width>-<theme>.png`, never inside the clone, so
  they stay out of the patch. If a test tool writes screenshots or other
  output inside the clone anyway, move it to the task's temp folder
  before saving the patch, and check the patch's file list for it.
- A variant that fails to set up or build is retried once, only with a
  changed approach and inside the cap. After that it is dropped, with the
  error as its result.

The log has one row per variant, updated as results arrive:
# | date | hypothesis | success test | result | kept, dropped or
inconclusive | cost, % of window | commit it ran against | files touched
- # is <task>/<n>, matching the patch. The commit is HEAD's short SHA.
- Files touched are the paths in `git diff HEAD --name-only` plus the
  untracked files, inside the clone, written when the patch is saved. A
  row without them, from before this column or from a variant dropped
  before its patch, counts as touching every file. It is skipped only
  when nothing has changed since its commit.
- Cost is the usage delta across the batch, split between its variants by
  their token counts. Without a reading it is "unknown", never the
  estimate.

Finishing:
- Stop launching variants once the rest could not change the pick even
  if they all succeeded. Say which were skipped and why.
- Settle between survivors by re-running their success tests, never by a
  model's ranking.
- Ask for the pick under "Needs you", in the format the Reporting back section of AGENTS.md sets: the
  survivors as the options, recommended first, each with its measured
  result as the pro and its cost or risk as the con. When nothing
  measured separates the survivors, as with a choice of looks, list them
  without a recommendation and say why. Visual variants carry screenshots
  at 375, 768 and 1280 px, light and dark where the site has both. Give
  the temporary screenshot paths under "Needs you" so I can review them.
- Once I pick, run the repository's own full check on my working tree as
  it stands and note the result. Then git apply --check on the patch, and
  git apply (never --index). If it does not apply cleanly, stop and name
  the conflicting files. Run the full check again. A failure that was not
  there before is the variant's: fix it only in files the patch touched,
  never in a file holding my uncommitted changes, or report it under
  "Needs you". git apply -R undoes the patch.
- Delete the task's temp folder once the pick is applied or I turn every
  option down. Report the cleanup.
  Keep the experiment log. Once it passes about 200 rows, move dropped rows
  older than six months to `plans/experiments-archive.md`.

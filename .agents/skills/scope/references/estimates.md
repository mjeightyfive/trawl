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
<data>/usage-calibration.jsonl is one JSON object per line, shared by every
repo, tool and session. Estimates only improve if each estimate is paired
with what it actually cost, so a sample is two rows joined by id, and the
command line writes them: it fixes the keys, checks the types, and refuses a
bad row. Run the script from the installed skill:
  node "<this skill's folder>/scripts/calibration.mjs" <command>
Replace the folder placeholder with the path to the scope skill. Each
command takes --file <path> to use another log.
- Before a stage starts, append its estimate row, copied from the plan file:
  add estimate --json '{"repo": "skills", "task": "calibration learning",
  "stage": "step 2: add and pair", "tool": "<tool>", "model": "<model>",
  "effort": "medium", "limit": "5h window", "plan": "<plan>", "est_pct": [2, 4, 7], "est_min": [20, 35, 60],
  "basis": "guess", "note": ""}'
  It fills in kind, date and id, and prints the id. est_pct is % of the
  window and est_min the agent run time in minutes, each [low, likely,
  high] in that order. There is no "unknown": a stage without an estimate
  gets no estimate row, and its sample is lost.
- At the stage boundary, append its result row:
  add result --json '{"covers":
  ["skills-20261202-calibration-learning-1"], "tool": "<tool>",
  "plan": "<plan>", "limit": "5h window", "window_pct_before": 19,
  "window_pct_after": 23, "cap_pct_before": 41, "cap_pct_after": 42,
  "duration_min": 38, "shared_account": false, "note": ""}'
  covers names one or more estimate ids. Stages that ran in parallel, or
  were not re-read in between, get one result covering all of them: their
  likely estimates summed against one measured change. duration_min is
  wall-clock minutes from the stage start to its boundary. A reading that
  was not taken is "unknown", never 0 and never left out.
- shared_account is true when another session ran on the account during
  the stage. The row stays valid but out of the ratios.
- Never write actual_pct. The command computes the actual as
  window_pct_after - window_pct_before. A change of 0 is below the
  reading's resolution and stays out of the ratios; after below before
  means the window reset mid-stage, and is not a sample.
- A result can also carry the optional `savings` object for a whole task.
  Use `note` for other details, such as what distorted a reading.
- The handoff gets an estimate and a result of its own, so the reserve
  becomes a measured figure.
- Before estimating, run
  advise --tool <tool> --model <model> --plan <plan>
  It prints one line for usage and one for time: "scale estimates by 0.74
  (5 samples, Max 5x, measured)" or "too few samples (2 of 3): estimate as
  a guess and say so in basis", then the same for run time. Usage converts
  between plans as PLAN says and is marked scaled; time does not
  depend on the plan. Scale the new estimate by what it prints and copy the
  basis it names.
- The script with no command checks the whole log and reports estimates
  older than seven days that no result covers.
- Rows with no kind are legacy (est_pct_5h, actual_pct_5h, weekly_pct_*,
  or the older single row with actual_pct). They are counted and never
  fail the check, but they are not samples. Read them for relative sizes
  only.

### How do I record a whole task?

Record one estimate before work starts and one result when the final acceptance decision is made.
The readings cover the full task, including startup, any reviews and corrections.
The `savings` object marks the result as a whole task and requires exactly one estimate ID in `covers`.
Keep stage readings for forecasting and leave `savings` out of those rows.

Choose a stable `task_class`, such as `parser defects`, and a `task_size` before work begins.
The sizes are `tiny`, `small`, `feature` and `multi-session`. Record the tier used as `Mechanical`,
`Standard`, `Deep`, `mixed` or `unknown`. Count correction rounds after the first submitted answer
in `rework_rounds`. Use zero if the first answer passed and `unknown` if the count is unavailable.
Record the final `outcome` as `pass`, `fail`, `interrupted` or `unresolved`.

A window point is one point on the usage meter. A change from 19% to 23% costs four window points.
The report compares the cost with the low and high estimates, including both endpoints.
Shared accounts, missing readings, resets and zero changes leave the estimate outcome unknown.
A row can count in more than one exclusion, such as a shared account with a missing reading.
The group median uses all eligible readings. The report also lists unsuccessful attempts and
their eligible cost, if available.

### How do I try a whole-task entry?

Run this example from the repository root to write and report on a temporary log.
For an installed copy, set `calibration_script` to that copy's `scripts/calibration.mjs`.
Both writes and the report use `--file` to select the trial log.

```sh
(
  set -e
  calibration_script=./skills/scope/scripts/calibration.mjs
  trial_log=$(mktemp "${TMPDIR:-/tmp}/calibration-savings.XXXXXX")
  trap 'rm -f "$trial_log"' EXIT

  estimate_id=$(node "$calibration_script" add estimate --file "$trial_log" --json '{
    "repo": "sample", "task": "fix a parser", "stage": "whole task",
    "tool": "local", "model": "standard", "effort": "medium",
    "plan": "Pro", "limit": "5h window", "est_pct": [2, 3, 4],
    "est_min": [10, 20, 30], "basis": "guess"
  }')

  node "$calibration_script" add result --file "$trial_log" --json '{
    "covers": ["'"$estimate_id"'"], "tool": "local", "plan": "Pro", "limit": "5h window",
    "window_pct_before": 19, "window_pct_after": 23,
    "cap_pct_before": "unknown", "cap_pct_after": "unknown",
    "duration_min": 22, "shared_account": false,
    "savings": {
      "policy_version": "a123", "profile": "core", "fixed_tokens": 4200,
      "task_class": "parser defects", "task_size": "small", "tier": "Standard",
      "rework_rounds": 1, "outcome": "pass"
    }
  }'

  node "$calibration_script" savings --file "$trial_log"
)
```

The example reports one accepted task, four window points, one correction round and one estimate hit.

### How do I identify the policy that ran?

At the start, record the installed `profile` and a `policy_version` from the project's loaded `AGENTS.md`.
A policy version here is a short fingerprint of the named policy sections. The fingerprint uses the
actual text inside each marker. A local edit therefore changes the identifier even when the marker
still holds the original hash.

From the setup repository, point `consumer_file` at the project file that the session loaded.

```sh
consumer_file=/path/to/project/AGENTS.md
node --input-type=module - "$consumer_file" <<'NODE'
import { readFileSync } from 'node:fs';
import { hashBlock, parsePolicySections } from './bin/agents-md.mjs';

const sections = parsePolicySections(readFileSync(process.argv[2], 'utf8'));
sections.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const lines = sections.map(({ id, inner }) => `${id}=${hashBlock(inner)}`);
console.log(lines.length ? hashBlock(lines.join('\n')) : 'unknown');
NODE
```

Store the startup calculator's repository-owned text count for that snapshot as `fixed_tokens`.
The calculator estimates one token per four characters. Leave out third-party text estimates.
Use `unknown` for the count when the snapshot cannot be matched and for either label when unavailable.
For a verified minimal control, record `minimal` for both labels and zero for `fixed_tokens`.

### When can I say the policies saved usage?

A savings claim requires a matched comparison of 20 tasks, each run once with each policy.
Three eligible usage samples can help calibrate a forecast for the same tool, model and plan.
Rows without `study`, `pair` and `arm` show observed costs. A change in task mix or project state
can move those costs.

1. Choose one repository, task class, size, tool, plan, window type, set of available models and
   acceptance check. Select 20 different tasks in advance and give each a unique `pair` ID.
2. For each task, start both runs from the same files with identical prompts, fresh sessions and
   the same resource limit. Randomize the order and keep the first solution out of the second run.
3. For a whole-set comparison, verify the minimal control has the same project rules, restrictions
   and acceptance check. Exclude the set's policies, routing and skill descriptions. Check all loaded
   instructions, including user-level rules. To compare policy updates, use the same installed
   profile for both versions. Keep the available models the same and record the selected model,
   effort and tier. If the instructions cannot be isolated or the acceptance checks cannot match,
   stop the control run and report the evidence as observational or inconclusive.
4. Record both runs under one `study` ID and their shared `pair` ID. Set `arm` to `control` or
   `candidate`. Record failures and interruptions along with any correction or review. A missing
   partner, contaminated reading or unresolved verdict leaves the comparison inconclusive.
5. Run a repeatable acceptance command where possible. For prose, hide the policy version and run
   the same judge twice. Record disagreements and have a reviewer who cannot see the version resolve
   them against a written rule. If that fails, record `unresolved`.
6. Run `savings` after those 20 pairs, or 40 results. For each pair, it subtracts candidate cost
   from control cost. It reports the median and the sixth and fifteenth sorted differences.
   Under independent sampling those endpoints give an interval with about 96% coverage for the
   population median. Four whole-point readings put up to two points of rounding error in a difference.
   A saving requires all runs to pass and the lower endpoint to exceed +2 points. A cost increase
   requires all runs to pass and the upper endpoint to be below −2 points. The remaining cases
   are inconclusive.

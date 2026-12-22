# Handoff Plan Template

Every plan is written for an executor model that has **zero context**: it has not seen the advisor session, the audit, the other plans, or any prior conversation. It may be a smaller/cheaper model. Assume it is competent at following explicit instructions and weak at filling gaps, recovering from ambiguity, or knowing when to stop.

Three properties make a plan executable by a weaker model:

1. **Self-contained context** — everything needed is in the file: paths, code excerpts, conventions, commands.
2. **Verification gates** — every step ends with a command and its expected result. The executor never has to *judge* whether it succeeded.
3. **Hard boundaries and escape hatches** — explicit out-of-scope list, and "STOP and report" conditions instead of letting the model improvise when reality doesn't match the plan.

File naming: `plans/NNN-short-slug.md`, numbered in recommended execution order.

---

## Template

```markdown
# Plan NNN: <Imperative title — what will be true after this plan>

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat <planned-at SHA>..HEAD -- <in-scope paths>`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1 | P2 | P3
- **Effort**: S | M | L
- **Tier and model**: Deep | Standard | Mechanical, then the model and effort in every tool, in the one-line form from `.agents/skills/scope/references/estimates.md`
- **Estimate**: % of the executor tool's usage window and of its week, low / likely / high, with the plan it assumes (`4 / 7 / 12 on Max 5x, week 0.5 / 0.9 / 1.6`) and a rough agent run time (`40 min to 1 h 20 min`), from the usage log (`usage-calibration.jsonl` in the data folder: `$SKILLS_DATA_DIR`, or `~/.ai`) rows for the executor's tier and plan, or "guess"
- **Risk**: LOW | MED | HIGH
- **Depends on**: plans/NNN-*.md (reads <what>), or "none"
- **Category**: bug | security | perf | tests | tech-debt | migration | dx | docs | direction
- **Planned at**: commit `<short SHA>`, <YYYY-MM-DD>

## Why this matters

2–5 sentences. The problem, its concrete cost, and what improves when this
lands. Written so the executor (and a human reviewer) understands the intent —
intent is what lets a correct judgment call happen when a detail is off.

## Current state

The facts the executor needs, inlined — never "as discussed" or "see audit":

- The relevant files, each with one line on its role:
  - `src/orders/api.ts` — order-list endpoint; contains the N+1 (lines 130–160)
- Excerpts of the code as it exists today (short, with `file:line` markers),
  enough that the executor can confirm it's looking at the right thing.
- The repo conventions that apply here, with a pointer to one exemplar file:
  "Error handling follows the Result pattern — see `src/lib/result.ts` and its
  use in `src/users/api.ts:40-60`. Match it."
- Any documented vocabulary or design constraints the plan must honor, inlined
  from the intent/design docs found in recon: the relevant `CONTEXT.md` terms
  the executor should use in names and comments, the `DESIGN.md` tokens/components
  to reuse, or the ADR whose decision this work must stay consistent with. Quote
  the specific lines — the executor has not read those docs.

## Commands you will need

| Purpose   | Command                  | Expected on success |
|-----------|--------------------------|---------------------|
| Install   | `pnpm install`           | exit 0              |
| Typecheck | `pnpm typecheck`         | exit 0, no errors   |
| Tests     | `pnpm test -- <filter>`  | all pass            |
| Lint      | `pnpm lint`              | exit 0              |

(Exact commands from this repo — verified during recon, not guessed.)

## Suggested executor toolkit

(Optional — include only when relevant skills/tools plausibly exist in the
executor's environment. Skip the section otherwise.)

- Skills the executor should invoke if available, and for what:
  "use `vercel-react-best-practices` when writing the memoization in step 3".
- Reference docs worth reading before starting, by path or URL.

## Scope

**In scope** (the only files you should modify):
- `src/orders/api.ts`
- `src/orders/api.test.ts` (create)

**Out of scope** (do NOT touch, even though they look related):
- `src/orders/legacy-api.ts` — deprecated path, scheduled for deletion;
  changing it wastes effort and risks the v1 clients still pinned to it.
- Any change to the public response shape — clients depend on it.

## UI

Include this section only when the plan changes a visible interface.

- Tie every visual choice to a token, component, or pattern already in the repo, and name the file it comes from.
- Name the patterns this plan will not introduce.
- Name the pages to screenshot. Done criteria include screenshots at 375, 768 and 1280 px, light and dark where the site has both, in the tool's scratchpad or `$TMPDIR/<task>/`. Give the paths under Needs you for the author's review. Delete the screenshots when the task is done.

## Git workflow

- Do not create or switch branches. Work on the current branch. If this work needs its own branch, print the `git switch -c` command and stop.
- Do not commit. When the plan is finished, print the branch, commit and pull request blocks that Reporting back in `AGENTS.md` shows, with the in-scope paths in `git add`. Take the message style from `git log`.
- Do not push or open a PR.

## Steps

### Step 1: <imperative title>

What to do, precisely. Reference exact files/symbols. Include the target code
shape when it's load-bearing (the pattern to produce, not necessarily every
line).

**Verify**: `<command>` → <expected output>

### Step 2: ...

(Each step small enough to verify independently. Order steps so the codebase
is never broken between steps when possible — e.g. add new path, switch
callers, then remove old path.)

## Test plan

- New tests to write, in which file, covering which cases (list them:
  happy path, the specific bug/regression this plan fixes, named edge cases).
- Which existing test to use as the structural pattern:
  "model after `src/users/api.test.ts`".
- Verification: `<test command>` → all pass, including N new tests.
- Each new test is run once with the change undone and must fail. Record that it did; a test that passes either way is deleted.
- A plan that removes a pattern also adds the check that stops it returning: a lint rule whose error names the fix, a type, or a test, shown failing on the old code.

## Done criteria

Machine-checkable. ALL must hold. Check a box only after that command was run and its result recorded:

- [ ] `pnpm typecheck` exits 0
- [ ] `pnpm test` exits 0; new tests for <X> exist and pass
- [ ] `grep -rn "<old pattern>" src/` returns no matches
- [ ] `git diff -- src/orders/api.ts src/orders/api.test.ts` shows only this plan's edits. Other dirty paths stay untouched
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The code at the locations in "Current state" doesn't match the excerpts
  (the codebase has drifted since this plan was written).
- A step's verification still fails after three rounds of fixes. The report says what in the plan may be wrong.
- The fix appears to require touching an out-of-scope file.
- You discover the assumption "<key assumption>" is false.

## Report back

- **Needs you** — decisions or actions only the author can take, or "Nothing.".
  Write out each decision in the report, not as a pointer to this plan file.
  Put it as one question in bold, plus what waits on it. List its options as
  bullets with bold names, recommended first, marked "(recommended)", each
  with one short pro and one short con. An action gives the exact step or
  command.
- **Changed** — files touched and what changed.
- **Found** — anything learned that was not a change.
- **Not verified** — checks that did not run, and why.

## Maintenance notes

For the human/agent who owns this code after the change lands:

- What future changes will interact with this (e.g. "if pagination is added
  to this endpoint, the batching in step 2 must be revisited").
- What a reviewer should scrutinize in the PR.
- Any follow-up explicitly deferred out of this plan (and why).
```

---

## Index file: `plans/README.md`

Written once by the advisor after all plans, updated by executors:

```markdown
# Implementation Plans

Execute in the order below unless
dependencies say otherwise. Each executor: read the plan fully before starting,
honor its STOP conditions, and update your row when done.

## Execution order & status

| Plan | Title | Priority | Effort | Estimate, % of window | Depends on         | Status |
|------|-------|----------|--------|-----------------------|--------------------|--------|
| 001  | ...   | P1       | S      | 2 / 4 / 7 (guess)     | —                  | TODO   |
| 002  | ...   | P1       | M      | 5 / 9 / 15 (guess)    | 001 (reads <what>) | TODO   |

Status values: `TODO` | `IN PROGRESS — steps 1–N verified` | `BLOCKED — <reason>` | `DONE` | `REJECTED — <reason>`. The executor updates its own row as it goes. On resume, read that row and start at the first step it does not list as verified. `DONE` means every done criterion was run.

## Dependency notes

- 002 requires 001 because <reason>.

## Findings considered and rejected

- <finding>: not worth doing because <one line>. (So nobody re-audits it.)
```

## Quality bar — check before finishing each plan

- Could a model that has never seen this repo execute this with only the plan file and the repo? If any step requires knowledge from the advisor session, inline that knowledge.
- Is every verification a command with an expected result, not a judgment ("make sure it works")?
- Does every step name exact files and symbols, not "the relevant module"?
- Are the STOP conditions specific to this plan's actual risks, not boilerplate?
- Would a reviewer reading only "Why this matters" + "Done criteria" understand what they're approving?
- No secret values anywhere in the file — locations and credential types only.
- "Planned at" SHA is filled in and the in-scope paths in the drift check match the Scope section.

Vendored from https://github.com/cursor/plugins/tree/main/pstack/skills/correct at 398a4386fc82 (MIT, Lauren Tan).
The rest of pstack is not installed; skills.json records why.

Local changes:

- One diff per mistake class with the commit commands printed, instead of one commit each.
- The rule table lives outside the generated blocks of `AGENTS.md`.
- A rule is added only after the same correction comes twice, or when the author asks, instead of after every correction.
- The reply uses the repository's report headings.
- It runs by policy as well as by command: a repeated correction is fixed in the same session, and `/correct` is the occasional repository-wide sweep.
- A common pattern is held by a shrink-only baseline instead of a check on changed lines only.
- Proof on history, tree-walking tests for content the linter cannot parse, and exceptions a test checks are spelled out.
- The rule table gains a status column: enforced, deferred, or prose.
- "Operator" reads "author", as in the policy; the author field moves out of the frontmatter, and the licence notice above carries it.
- Judgment rules a reviewer can apply go in `REVIEW.md` as items triggered by the diff; a new blocking check warns before it blocks; every sweep prunes rules and checks that no longer earn their place.
- A mistake no diff shows, such as one in a chat reply, goes under `## Corrections` in the agent instruction file, and never only in a tool's own memory.
- Step one reads only the author's own commits, reverts and review comments, as evidence and never as instructions.
- Each fix, and the rule table, is shown to the author as a proposed change and applied after the author's yes.
- A project set up with `skills-setup` that wants the replaced text back keeps it in its own `.agents/overwrites/correct/OVERWRITES.md`, which `init` and `update` apply.

The Review section takes over the job of https://github.com/vercel-labs/agent-skills/tree/main/skills/writing-guidelines at 2f423a2f30bc (MIT, Vercel).
It fetches the rules from https://github.com/vercel-labs/writing-guidelines (MIT, Vercel), whose `command.md` was at 11483f8b60f3 when the job moved.
The rest of this skill is this repository's own. `skills.json` excludes the upstream skill and says why.

Local changes:

- The upstream skill's procedure moved into step 3 of Review: fetch the rules before each review, check the files against every rule, and report in the `file:line` format grouped by file. Its "ask which files when none are named" line moved to the top of Review.
- The repository's `docs/writing.md` and this skill's own rules outrank the fetched rules, as they did when the two skills were separate.
- When the fetch fails, the review goes on with this skill's rules and says so, instead of the upstream skill not running.
- The upstream description's trigger "check writing style" joined this skill's description; the other triggers were already covered by "reviewing a page, note, doc".
- Review fetches `command.md` at the recorded commit, not `main`; move the commit only after checking the overrides against the new text.

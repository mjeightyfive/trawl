---
name: plain-english
description: "Write and review prose a person reads, so they can glance at each heading and the sentence under it and know what it is about: pages, notes, docs, READMEs, plans, commit messages, replies and reports. Openings name the problem, headings are the reader's questions, and every new term is explained in everyday words. Use when drafting or reviewing a page, note, doc, README, plan or commit message, when checking writing style, or for /plain-english. The Writing policy in AGENTS.md covers replies."
license: MIT
---

# Plain English

Readers skim. A reader who reads only the title, the headings and the first sentence under
each heading should know what the piece covers and the answer to every heading. Many readers
read English as a second language, so the words are common ones and every sentence is complete.

## Which rules win

1. The repository's `docs/writing.md`, when it has one.
2. This skill.
3. Vercel's writing rules, which a review fetches (see Review). They hold wherever this skill
   says nothing. When they cannot be fetched, this skill's rules apply on their own.

This skill overrides Vercel's rules in two places:

- A question in body text is allowed when the next sentence answers it. Vercel bans
  rhetorical questions, and a question answered at once is not one.
- Imperatives are for steps only. Advice and findings are statements.

## Who the readers are

Assume international readers first: many read English as a second language, and some are not
technical. A repository's `docs/writing.md` can narrow this.

## Three ways to open

Pick the opening by what the reader arrives with.

| The reader arrives with | Open with | Shape |
|---|---|---|
| A page, and the choice whether to read it | The problem | Sentence 1 says what goes wrong, concretely. Sentence 2 gives the fix. Sentence 3 says what the page covers. This is the one-paragraph summary Vercel asks for. |
| A question | The question, as the heading | The heading is the question in the reader's words. The first sentence under it answers it. Use it for essays, explanations and the "why" parts of guides. |
| A word or a tool they may not know | A plain explanation | Say what it is in everyday words and give one example, before using it. |

Steps and reference sections keep task headings, such as "Install a profile", with one
imperative per step.

### Before and after

An opening that states an abstract claim:

> An agent's tokens are best spent on checks that run as commands.

The same opening, problem first:

> Most of the tokens a coding agent wastes go on reading. It re-reads a long conversation at
> every step, and it studies screenshots to decide whether a change worked. A test, a type
> check or a linter answers the same question in one line of output.

A section that opens with an order joined to a finding:

> ### Measure where tokens go
>
> Log each stage's cost against its estimate: building on the strongest model and checking
> screenshots by eye cost the most, and a long context makes every call dearer.

The same section, question first:

> ### Where do a coding agent's tokens go?
>
> Three kinds of work cost the most: building with the strongest model, checking screenshots
> by eye, and working in a long conversation, which the agent re-reads at every step.

A term used before it is explained:

> Every path ends at the gate.

The same term, explained:

> Every path ends at the gate: one command that runs the linter, the type checker, the tests
> and the build, and prints pass or fail.

## Plain words

- Write full sentences. "Five breath holds, lying down." becomes "I do five breath holds,
  lying down."
- Give each sentence one idea, in about 20 words. Split a sentence that needs a second read.
- Use common words. Replace regional words ("dearer" becomes "more expensive", "whilst"
  becomes "while") and idioms.
- Explain a coined phrase in plain words the first time it appears, or replace it. A phrase a
  project uses about itself, such as "checks that run as commands", is coined.
- Give an abstract subject an actor: "the spend goes on checks" becomes "the agent spends its
  tokens on checks".
- Use "this", "that" and "that way" only for something said plainly just before.
- Use a colon to introduce a list, an example or a definition, never to join an instruction to
  a finding.
- Keep the repository's spelling.
- Keep numbers, names, links and quotations exact. Plain English changes the words around a
  fact, never the fact.

## Replies and reports

- The first sentence answers the question that was asked.
- A report keeps the headings and the decision format the repository sets.
- Never quote a rule's wording to the reader without saying in plain words what it means.

## Review

Review the files the user names. When they name none, ask which files to review.

1. Run `node "<this skill's folder>/scripts/skim.mjs" <file>...` and read only its output.
   Write one sentence on what the piece covers, and check that each first sentence answers its
   heading. When either fails, rewrite the heading or the first sentence.
2. Fix what skim flags: first sentences and summary sentences over 25 words, and words from
   its list of regional words. It exits 1 while anything is flagged. `--flags` prints only the flags, for many
   files at once.
3. Fetch Vercel's rules before each review, from
   `https://raw.githubusercontent.com/vercel-labs/writing-guidelines/11483f8b60f3a90aa396b07a3cfbc32d42741162/command.md`, and
   check the files against every rule in them, with the repository's `docs/writing.md` on top.
   When the fetch fails, skip this step and say so in the report.
4. Report each finding as `file:line - issue -> fix`, grouped by file, and "pass" for a clean
   file.

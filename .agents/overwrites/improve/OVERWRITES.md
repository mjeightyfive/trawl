# Overwrites for improve

This file holds this project's changes to the installed `improve` skill. `skills-setup init` and
`update` apply each one to `.agents/skills/improve/` after the skills are installed, and
`skills-setup bundle improve` applies them to a ZIP for the chat app. Each section below is one
overwrite: why it exists, the file inside the skill, and either the published text to find and
the text that replaces it, or a whole file to add.

## no-ai-traces

Why: the published rule defers to the project's own rules for branches, commits and attribution. This project states them in the rule itself.
File: `SKILL.md`

Find:

~~~
7. **Follow the project's own rules for branches, commits and attribution in anything you write**, plan files and `plans/README.md` included. `AGENTS.md`, where the project has one, gives them.
~~~

Replace:

~~~
7. **No trace of AI tooling, and no new or switched branch, in anything you write**, plan files and `plans/README.md` included. The Non-negotiable rules in `AGENTS.md`, where the project has them, give the details.
~~~

## usage-log

Why: the published plan template names the calibration rows `/scope` keeps. This project names the usage log in the data folder.
File: `references/plan-template.md`

Find:

~~~
from the calibration rows `/scope` keeps for the executor's tier and plan
~~~

Replace:

~~~
from the usage log (`usage-calibration.jsonl` in the data folder: `$SKILLS_DATA_DIR`, or `~/.ai`) rows for the executor's tier and plan
~~~

# Overwrites for improve

This file holds this project's changes to the installed `improve` skill. `skills-setup init` and
`update` apply each one to `.agents/skills/improve/` after the skills are installed, and
`skills-setup bundle improve` applies them to a ZIP for the chat app. Each section below is one
overwrite: why it exists, the file inside the skill, and either the published text to find and
the text that replaces it, or a whole file to add.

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

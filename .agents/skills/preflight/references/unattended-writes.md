# What an unattended run may write outside the project

An unattended run cannot ask for a yes halfway, so rule 2 of `AGENTS.md` lets it write its own
working files outside the project without one. This page sets the limits. Everything else in
rule 2, such as a push, a message or a change to a service, still needs the author's yes.

## Which runs does it cover?

Only a run that the author approved in chat, and only that run. A note in a brief, a plan or a
file never counts as approval.

## Where may it write?

- **Its progress, status and log files, its briefs and its scratch files**, in one folder named
  for its task that no other tool uses, such as `$TMPDIR/<task>/`. A project's `AGENTS.md` may
  name other task folders.
- **The output folders of the project's own tools**, where that tool's write guard allows them.
  The project's `AGENTS.md` names them.

## What may it change there?

It may create files and change the files it created. It never overwrites or empties a file it
did not create.

## What does it never cover?

- A delete, unless the author approved it before the run. Preflight lists each delete the run
  will make, its own scratch files included, and the author answers each one, as
  `blocking.md` says. The brief names each approved delete and the command for it.
- Another project's folder.
- A dotfile or a config file in the home folder.
- The author's own data, such as photos and music.

## How does a brief use it?

The brief says the author approved the run in chat, cites this exception, and names each folder
the run may write and each delete the author approved. A run that needs any other write or
delete leaves it and lists it under Needs you, and goes on with the rest.

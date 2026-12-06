HANDOFF
Write one whenever the session ends with a stage later, parked or
unfinished. Ask me first; unattended, write it without asking. Save it as a file beside the plan file. Append the handoff's
estimate row before writing it and its result row after the second pass, as
CALIBRATION ROWS says.

Write a handoff document that lets another AI continue this work in a fresh
session with zero loss of context. The reader is a model, not a person: no
preamble, no pleasantries, no recap of how this conversation unfolded.

Rules:
- Preserve verbatim anything that can't be reconstructed: code, file paths,
  exact strings, names, numbers, versions, my stated requirements.
- Distinguish decided from proposed. Mark unresolved items as open.
- Include rejected approaches and why, so they aren't suggested again.
- Compress narration, never facts. Specifics over generalities.
- Plain markdown, dense, no filler.

Structure:
1. Objective: what's being built and why
2. Current state: what exists and works right now, and each stage with its
   status from the plan file. For a stage in progress, the id of its
   estimate row, already appended: the next session appends the result row
   covering it at the stage boundary
3. Decisions & rationale: locked-in choices, each with its reason
4. Constraints: stack, versions, requirements, hard limits, ruled-out
   options
5. Artifacts: for anything on disk, its path, its state (committed,
   uncommitted or untracked where there is version control) and what
   changed. For each unattended run: how it was launched, where it runs,
   its process or job ID, and the state of its log, heartbeat and exit
   marker. Reproduce in full only what exists nowhere but this
   conversation.
6. Open threads: every parked decision with its options, your
   recommendation and what it blocks; other unresolved questions; and the
   immediate next step as the stage to start, named as the plan file names
   it
7. Working preferences: conventions, style, how I've asked you to respond

End the document with: "Ask before assuming — flag anything ambiguous above."

Then do a second pass answering "What did you leave out that I'd miss?" and
append the answer to the same file under that heading.

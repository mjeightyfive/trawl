---
name: drive
description: "Generate a project-local verification skill that drives your app the way a user does — any language, framework, or platform. Use for /drive, \"make a control skill for this repo\", or when a project has no scripted way to prove UI/CLI/service behavior."
disable-model-invocation: true
license: MIT
---

# Drive: generate a verification skill

This skill generates a scripted way to drive the real app and prove behaviour, as a project-local skill (`.agents/skills/verify-<app>/`) tailored to the repo. Claude Code finds it through the `.claude/skills` symlink; Cursor and Codex read `.agents/skills/` directly. It is not in the skill manifest, so `update` leaves it alone: print the line that names it, for the author to add to the repository's `AGENTS.md` outside the generated blocks, so agents in every tool know it exists. You write the generator's output for the next agent, not for a human: it will be read cold, mid-task, by an agent that has never seen the app.

## 1. Interview the repo, then propose the toolset

Answer these from the codebase and only ask the user what you cannot observe:

- **Surface:** what does a user actually touch? A web UI, a CLI/TUI, a desktop app, an API, a mobile app, a library? A repo can have several; pick the primary one and note the rest.
- **Run:** how does the app start locally? Note ports, env vars, seed data, auth.
- **Drive:** how can an agent interact with it programmatically? Existing harnesses first — Playwright/Cypress specs, expect scripts, PTY helpers, curl-able endpoints, a debug port. Note what evidence each can capture.
- **Isolate:** can two instances run side by side (ports, data dirs, profiles)? If not, say so in the generated skill: refusing to double-drive a shared instance beats corrupting the user's session.

Then propose the toolset to the author before building anything: the gate, the driver and what CI keeps, as the Verifying section of `AGENTS.md` defines them. The driver is the skill this generator writes. The gate runs through `<this skill's folder>/scripts/run-log.mjs` (or prints the same shape on its own), so each run prints one line. Set each tool in the gate to print only its failures, such as turbo's `--output-logs=errors-only` or a test reporter that lists only failed tests, so a failure lands in the runner's last 20 lines. A command that may outlast the tool's own time limit, or two minutes, runs in the background through the runner with `--timeout`, as [`references/long-commands.md`](references/long-commands.md) describes. Give two or three options in the Needs you format of Reporting back, and wait for the choice. A repository that already has a gate only needs the driver decided. For a web UI, offer the probes in [`references/web.md`](references/web.md) as part of the options, never by default.

If the checkout doesn't build or start as-is, fix that first (or report it precisely) before generating; a skill written against a broken base teaches wrong steps. When an irrelevant missing asset blocks startup (a static dir the API never serves, a sample config), the generated skill may create it, marked as verification scaffolding, and remove it in cleanup.

## 2. Generate the skill

Write `.agents/skills/verify-<app>/SKILL.md` with YAML frontmatter: `name: verify-<app>` and a `description` that starts "Launches and drives <app>", then names the surface and when to reach for it. Without frontmatter the skill never registers; without those words Claude Code's built-in `run` skill passes it over and improvises a launch. Add these sections, grounded in what the interview found, with no placeholders left. They state only this app's specifics. Generic practice for starting, stopping and proving comes from Claude Code's built-in `run` skill, or from the agent's own know-how in a tool without one.

- **Launch:** the exact command that starts the app for verification, and the signal that it is usable (a log line, a prompt). The driver owns its instance: its own port, never the author's dev server; it refuses to start when that port is taken or a build is writing the output it would serve; its run state (process ID, logs) goes in a temp folder. The instance's output goes to a log in the run folder. Launch reaches a usable state from an empty data dir, migrations and seed data included.
- **Doctor:** one read-only check that answers "is this instance worth driving?" — process up, right version/build, port owned by us, auth valid. Right build means the one this run started, not one a later build replaced underneath it: compare a build ID or a file's modification time. An agent runs this first whenever anything looks off.
- **Drive:** the harness recipe with real selectors/commands from this repo, not examples. Journeys are keyed by the feature map's sub-feature IDs and run one at a time (`<helper> run search-empty`), so an agent proves the change it made without running everything. The helper prints one line per step and the evidence paths, nothing more: a model reads that output, and every extra line is paid for again on each later call.
- **Logs:** A failed step prints what it expected, what it saw, and the paths of that run's logs. The logs hold the app's output. For a web UI they also hold the browser console errors and failed requests the harness recorded. The step prints the last 20 lines of each.
- **Evidence:** what this app's proof captures and where it goes, side effects included (files written, rows inserted, messages sent). Use mocks only where a production boundary already isolates the external system. When the safe path is a dry-run or test mode, observe what it really skips (files, network, git refs): some still touch the network. Screenshots follow `references/visual-work.md`.
- **Cleanup:** how to stop the instances the run created. Cleanup removes instances and scratch state, never the evidence: proof artifacts survive it, in a location the skill names.
- **Helpers:** any script the skill ships is executable and its invocation is shown in the skill body.

## 3. Seed the feature map

Create `.agents/skills/verify-<app>/features/README.md` plus one file per user-facing feature you can identify (aim for the top 3-5 to start, from routes, commands, menus, or docs). Follow the shape in [`references/feature-map-example/`](references/feature-map-example/), with a README index and one file per feature. Each file answers, from the user's point of view: what the feature is, how to reach it, how to drive it with the harness, and what observable end state proves it works. Every feature has the journeys the Verifying section asks for next to its happy path. The four H2s are `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`. If the seed data lacks a precondition that a journey needs, the journey reports a failure and the reason goes in that feature's `Gotchas`, and the journey stays as strict as Verifying requires. The map is the repo's maintained verification source; a proof that drives one convenient entry point is incomplete when the map lists others.

## 4. Prove the generated skill before handing it over

Run its own instructions end to end once: launch, doctor, drive ONE mapped feature (one is enough; the map exists so later runs can cover the rest), capture evidence, clean up. After cleanup, confirm the evidence still exists at the named location — a cleanup that eats the proof fails this step. Then prove the journey can fail: break its expected end state once (a wrong selector, a wrong expected text, a wrong baseline name), see it report the failure, and restore it. Fix what fails within the rounds Verifying allows, and run the generated cleanup after every failed attempt. A generated skill that was never executed is a draft, not a deliverable. If you proved it in a stand-in for the real target (a container in place of a fresh VM, a local stack in place of a remote one), list every setup step the stand-in did that the target will not. Those steps stay unverified until a run on the real target covers them.

## 5. Keep the map honest

A change to a feature updates that feature's file in the same diff. When the map has drifted, run step 4 against each feature file in turn, fix the map where it is wrong, and report a feature the app no longer supports as a product gap rather than editing the map to match it.

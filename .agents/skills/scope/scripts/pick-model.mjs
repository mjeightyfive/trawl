// Picks the model for one step from the role tables in references/estimates.md. The tier, the
// role and the tool give the model, the effort and the cost per step, or a refusal that names
// the table's answer when the tables give that tool no model for the slot. It reads
// references/routing.json, which `skills-setup models` writes from the same data as those tables.
//
//   node pick-model.mjs --tier deep|standard|mechanical --role plan|review|execute [--tool <tool>] [--attempt <n>] [--reading <file> --account <id> --estimate-high <percent> --reserve <percent>] [--json]
//
// The attempt counts tries at one step, from 1; a step that failed twice is on attempt 3. A
// review is the one review of a Deep plan. Without --tool, the answer is the table's first choice.
//
// Exit codes: 0 a model, 1 the tables give none for this slot, 2 the arguments are wrong.

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROUTING_TABLE = join(dirname(fileURLToPath(import.meta.url)), '..', 'references', 'routing.json');
export const TIERS = ['deep', 'standard', 'mechanical'];
export const ROLES = ['plan', 'review', 'execute'];

const USAGE = 'usage: node pick-model.mjs --tier deep|standard|mechanical --role plan|review|execute [--tool <tool>] [--attempt <n>] [--reading <file> --account <id> --estimate-high <percent> --reserve <percent>] [--json]';
const ROLE_NOUNS = { plan: 'planner', review: 'plan reviewer', execute: 'executor' };
// What to do when a tier has no model for the role at all.
const NONE = { plan: ': the plan is already written', review: '; review the work as Verifying in AGENTS.md says', execute: '' };
const COST_UNITS = { plan: 'per plan', review: 'per plan', execute: 'per coding step' };
const title = (word) => word[0].toUpperCase() + word.slice(1);
// Case, spaces, dashes and underscores do not count; any other character, a line break
// included, does, so "Co!dex" is no tool.
const squash = (s) => String(s).toLowerCase().replace(/[ _-]+/g, '');

/** Reads the routing table that `skills-setup models` writes beside estimates.md. */
export function loadRoutingTable(path = ROUTING_TABLE) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** The table's own name for a tool, matched without case, spaces or dashes: "claude-code" is "Claude Code". */
export function toolName(table, tool) {
  return Object.keys(table.tools).find((name) => squash(name) === squash(tool)) ?? null;
}

/** True when two efforts are the same, such as "high" and "High", or "extra-high" and "Extra High". */
export function sameEffort(a, b) {
  // No effort matches only no effort: "!!!" squashes to nothing, but it is not nothing.
  if (a == null || b == null) return a == null && b == null;
  const normalize = (value) => squash(value).replace(/^extrahigh$/, 'xhigh');
  return normalize(a) !== '' && normalize(a) === normalize(b);
}

/** One choice as the effort table writes it: "Opus 5.5 High (Claude Code)". */
export function describe(choice) {
  const effort = choice.effortLabel ? ` ${choice.effortLabel}` : '';
  const when = choice.when ? `, ${choice.when}` : '';
  return `${choice.model}${effort} (${choice.tool}${when})`;
}

// The latest rule that applies replaces the earlier ones: after two failed tries a step goes to
// the retry row only, as AFTER THE RUN in executors.md says.
const latestRule = (cells) => {
  const from = Math.max(...cells.map((cell) => cell.fromAttempt));
  return cells.filter((cell) => cell.fromAttempt === from);
};

// The caller gets the active account independently of the reading. Reopen the
// file on each pick so a previous account cannot authorise this launch.
function fableFits({ reading, account, estimateHigh, reserve = 8, steps = 1 }, choice) {
  if (!reading || typeof account !== 'string' || !account.trim() || !Number.isFinite(estimateHigh) || estimateHigh <= 0 ||
      !Number.isFinite(reserve) || reserve < 0 || !Number.isSafeInteger(steps) || steps < 1) return false;
  let data;
  try {
    data = JSON.parse(readFileSync(reading, 'utf8'));
  } catch {
    return false;
  }
  const now = Date.now();
  function timestamp(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return NaN;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
  }
  const age = now - timestamp(data?.readAt);
  if (data?.account !== account || !(age >= 0 && age <= 300_000) || data.fableWeekly?.included !== true) return false;
  const estimate = Math.max(estimateHigh, choice.costPerStep * steps);
  return [data.fableWeekly, data.weekly, data.fiveHour].every(window =>
    Number.isFinite(window?.usedPercent) && window.usedPercent >= 0 &&
    timestamp(window.resetAt) > now && window.usedPercent + estimate + reserve < 100 - 1e-12);
}

/**
 * The model for one slot of the tables, as { choice } or { refusal, use }. Throws on a tier,
 * role, tool or attempt the tables do not know, so a typo is never read as a refusal.
 */
export function pick(table, { tier, role, tool, attempt = 1, ...evidence }) {
  const t = String(tier ?? '').toLowerCase();
  const r = String(role ?? '').toLowerCase();
  if (!TIERS.includes(t)) throw new Error(`unknown tier "${tier}"; tiers are ${TIERS.join(', ')}`);
  if (!ROLES.includes(r)) throw new Error(`unknown role "${role}"; roles are ${ROLES.join(', ')}`);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error(`attempt must be a whole number from 1, not "${attempt}"`);
  const named = tool == null ? null : toolName(table, tool);
  if (tool != null && !named) throw new Error(`unknown tool "${tool}"; tools are ${Object.keys(table.tools).join(', ')}`);

  const slot = table.tiers[t][r];
  // A Deep plan is reviewed once: a second review is not in the tables.
  if (r === 'review' && attempt > 1 && slot.length) {
    return { refusal: `${title(t)}: the table reviews a plan once; attempt ${attempt} is not one`, use: null };
  }
  const fits = latestRule(slot.filter((cell) => cell.fromAttempt <= attempt));
  const use = fits[0] ?? null;
  if (!named) {
    if (use) return { choice: use };
    return { refusal: `${title(t)}: the table gives no ${ROLE_NOUNS[r]}${NONE[r]}`, use: null };
  }
  const mine = fits.find(cell => cell.tool === named && (!cell.requiresFable || fableFits(evidence, cell)));
  if (mine) return { choice: mine };
  const later = slot.find((cell) => cell.tool === named && cell.fromAttempt > attempt);
  const earlier = slot.some((cell) => cell.tool === named && cell.fromAttempt < (use?.fromAttempt ?? 1));
  const instead = use ? `; use ${describe(use)}` : NONE[r];
  const refusal = later
    ? `${title(t)}: ${named} only ${later.when ?? `from attempt ${later.fromAttempt}`}${instead}`
    : earlier
      ? `${title(t)}: from attempt ${use.fromAttempt} the table gives ${named} no ${ROLE_NOUNS[r]}${instead}`
      : `${title(t)}: the table gives ${named} no ${ROLE_NOUNS[r]}${instead}`;
  return { refusal, use };
}

/** The cost of one step of this choice, as a share of a week of its tool's subscription. */
export function costLine(table, role, choice) {
  return `${Number(choice.costPerStep.toFixed(4)) || choice.costPerStep}% of a week of ${table.tools[choice.tool].subscription}, ${COST_UNITS[role]}`;
}

export function parsePickArgs(argv) {
  const opts = { attempt: 1, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === '--tier') opts.tier = value();
      else if (a === '--role') opts.role = value();
      else if (a === '--tool') opts.tool = value();
      else if (a === '--account') opts.account = value();
      else if (a === '--reading') opts.reading = value();
      else if (a === '--estimate-high' || a === '--reserve') {
        const raw = value();
        if (!/^\d+(?:\.\d+)?$/.test(raw) || Number(raw) > 100) throw new Error(a + ' needs a percentage');
        opts[a === '--reserve' ? 'reserve' : 'estimateHigh'] = Number(raw);
      } else if (a === '--attempt') {
        const raw = value();
        if (!/^[1-9]\d*$/.test(raw)) return { error: `--attempt takes a whole number from 1, not "${raw}"` };
        opts.attempt = Number(raw);
      } else if (a === '--json') opts.json = true;
      else if (a === '--help' || a === '-h') opts.help = true;
      else return { error: `unknown argument ${a}` };
    } catch (e) {
      return { error: e.message };
    }
  }
  if (!opts.help && (!opts.tier || !opts.role)) return { error: 'name a --tier and a --role' };
  return opts;
}

/** Runs the picker on command-line words and returns what to print and the exit code. */
export function runPick(table, argv, usage = USAGE) {
  const opts = parsePickArgs(argv);
  if (opts.help) return { code: 0, stdout: usage, stderr: '' };
  if (opts.error) return { code: 2, stdout: '', stderr: `pick: ${opts.error}\n${usage}` };
  let result;
  try {
    result = pick(table, opts);
  } catch (e) {
    return { code: 2, stdout: '', stderr: `pick: ${e.message}\n${usage}` };
  }
  const asked = { tier: opts.tier.toLowerCase(), role: opts.role.toLowerCase(), attempt: opts.attempt };
  if (result.refusal) {
    if (opts.json) {
      const use = result.use && { model: result.use.model, effort: result.use.effort, tool: result.use.tool };
      return { code: 1, stdout: JSON.stringify({ ...asked, refused: result.refusal, use }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `refused: ${result.refusal}` };
  }
  const c = result.choice;
  if (opts.json) {
    const json = { ...asked, model: c.model, effort: c.effort, tool: c.tool, provisional: c.provisional, score: c.score, when: c.when, onlyWhenOut: c.onlyWhenOut, costPerStep: c.costPerStep, cost: costLine(table, asked.role, c) };
    return { code: 0, stdout: JSON.stringify(json), stderr: '' };
  }
  const lines = [
    `model: ${c.model}`,
    `effort: ${(c.tool === 'Codex' && asked.role === 'plan' ? c.effort : c.effortLabel) ?? 'none: the table gives none'}`,
    `tool: ${c.tool}`,
    ...(c.provisional ? ['score: provisional'] : []),
    ...(c.when ? [`when: ${c.when}`] : []),
    `cost per step: ${costLine(table, asked.role, c)}`,
  ];
  return { code: 0, stdout: lines.join('\n'), stderr: '' };
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  const { code, stdout, stderr } = runPick(loadRoutingTable(), process.argv.slice(2));
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exitCode = code;
}

// Checks, extends and reads back the usage log (<data>/usage-calibration.jsonl). HELP below
// documents every command and every key a row can carry. Appending a row is the only write:
// nothing here rewrites or reorders the log.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** $SKILLS_DATA_DIR, or ~/.ai when it is unset or empty. */
export function dataDir(env = process.env) {
  const dir = env.SKILLS_DATA_DIR;
  return dir && dir.trim() ? dir : join(homedir(), '.ai');
}

export const defaultLog = (env = process.env) => join(dataDir(env), 'usage-calibration.jsonl');

/** The required key sets. */
export const ESTIMATE_KEYS = [
  'kind', 'id', 'date', 'repo', 'task', 'stage', 'tool', 'model', 'effort', 'limit', 'plan',
  'est_pct', 'est_min', 'basis', 'note',
];
export const RESULT_KEYS = [
  'kind', 'id', 'covers', 'date', 'tool', 'plan', 'limit', 'window_pct_before',
  'window_pct_after', 'cap_pct_before', 'cap_pct_after', 'duration_min', 'shared_account', 'note',
];
/** The optional run key on an estimate: an unattended executor, or a stage a person takes part in. */
export const RUN_KINDS = ['executor', 'interactive'];
const runOf = (estimate) => estimate.run ?? 'interactive';

/** Published multiples of Pro. Only plans listed here convert into each other. */
export const PLAN_MULTIPLES = { pro: 1, 'max 5x': 5, 'max 20x': 20 };
export const MIN_SAMPLES = 3;
const ORPHAN_DAYS = 7;
const STUDY_PAIRS = 20;
const METER_UNCERTAINTY = 2; // Four whole-point readings contribute up to half a point each.

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isReading = (v) => v === 'unknown' || (isNumber(v) && v >= 0 && v <= 100);
const planKey = (p) => String(p).trim().toLowerCase();

/** One spelling per model: "claude-opus-5-5" and "Opus 5.5" both become "opus 5.5". */
export const modelKey = (m) => String(m).trim().toLowerCase()
  .replace(/^claude-/, '')
  .replace(/-(\d+)-(\d+)$/, ' $1.$2')
  .replace(/[-_\s]+/g, ' ');

/** One name per tool: "Claude Code desktop" and "Claude Code CLI" are "Claude Code". */
export const toolKey = (t) => String(t).trim().toLowerCase().replace(/^claude code\b.*$/, 'claude code');

const SAVINGS_TEXT = ['policy_version', 'profile', 'task_class'];
const SAVINGS_COUNTS = ['fixed_tokens', 'rework_rounds'];
const SAVINGS_CHOICES = {
  task_size: ['tiny', 'small', 'feature', 'multi-session'],
  tier: ['Mechanical', 'Standard', 'Deep', 'mixed', 'unknown'],
  outcome: ['pass', 'fail', 'interrupted', 'unresolved'],
};
const STUDY_KEYS = ['study', 'pair', 'arm'];
export const SAVINGS_KEYS = [...SAVINGS_TEXT, ...SAVINGS_COUNTS, ...Object.keys(SAVINGS_CHOICES), ...STUDY_KEYS];

function savingsProblems(savings) {
  if (!savings || typeof savings !== 'object' || Array.isArray(savings)) return ['savings must be an object'];
  const problems = [];
  const unknown = Object.keys(savings).filter((key) => !SAVINGS_KEYS.includes(key));
  if (unknown.length) problems.push(`unknown savings key ${unknown.join(', ')}`);
  for (const key of SAVINGS_TEXT) {
    if (!isText(savings[key])) problems.push(`savings.${key} must be a non-empty string`);
  }
  for (const key of SAVINGS_COUNTS) {
    const value = savings[key];
    if (value !== 'unknown' && !(Number.isInteger(value) && value >= 0)) {
      problems.push(`savings.${key} must be a nonnegative integer or "unknown"`);
    }
  }
  for (const [key, choices] of Object.entries(SAVINGS_CHOICES)) {
    if (!choices.includes(savings[key])) problems.push(`savings.${key} must be one of ${choices.join(', ')}`);
  }
  if (STUDY_KEYS.some((key) => Object.hasOwn(savings, key))) {
    if (!STUDY_KEYS.every((key) => Object.hasOwn(savings, key))) {
      problems.push('savings.study, savings.pair and savings.arm must appear together');
    } else {
      if (!isText(savings.study)) problems.push('savings.study must be a non-empty string');
      if (!isText(savings.pair)) problems.push('savings.pair must be a non-empty string');
      if (!['control', 'candidate'].includes(savings.arm)) problems.push('savings.arm must be control or candidate');
    }
  }
  return problems;
}

function rangeProblem(row, key) {
  const v = row[key];
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => isNumber(n) && n >= 0)) {
    return `${key} must be [low, likely, high] numbers, got ${JSON.stringify(v)}`;
  }
  if (!(v[0] <= v[1] && v[1] <= v[2])) return `${key} must be ordered low <= likely <= high, got ${JSON.stringify(v)}`;
  return null;
}

/** Problems with an estimate or result row on its own; empty when it is valid. */
export function rowProblems(row) {
  const problems = [];
  if (row.kind !== 'estimate' && row.kind !== 'result') {
    return [`kind must be "estimate" or "result", got ${JSON.stringify(row.kind)}`];
  }
  const keys = row.kind === 'estimate' ? ESTIMATE_KEYS : RESULT_KEYS;
  const unknown = Object.keys(row).filter((k) => !keys.includes(k)
    && !(row.kind === 'result' && k === 'savings') && !(row.kind === 'estimate' && k === 'run'));
  if (unknown.length) problems.push(`unknown key ${unknown.join(', ')} (put anything else in note)`);
  const missing = keys.filter((k) => !(k in row));
  if (missing.length) problems.push(`missing ${missing.join(', ')}`);

  const text = row.kind === 'estimate'
    ? ['id', 'repo', 'task', 'stage', 'tool', 'model', 'effort', 'limit', 'plan', 'basis']
    : ['id', 'tool', 'plan', 'limit'];
  for (const k of text) if (k in row && !isText(row[k])) problems.push(`${k} must be a non-empty string`);
  if ('date' in row && !(typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date))) {
    problems.push(`date must be YYYY-MM-DD, got ${JSON.stringify(row.date)}`);
  }
  if ('note' in row && typeof row.note !== 'string') problems.push('note must be a string');

  if (row.kind === 'estimate') {
    for (const k of ['est_pct', 'est_min']) {
      const p = k in row && rangeProblem(row, k);
      if (p) problems.push(p);
    }
    if ('run' in row && !RUN_KINDS.includes(row.run)) {
      problems.push(`run must be "executor" or "interactive", got ${JSON.stringify(row.run)}`);
    }
  } else {
    if ('covers' in row && !(Array.isArray(row.covers) && row.covers.length && row.covers.every(isText))) {
      problems.push('covers must be a non-empty list of estimate ids');
    }
    for (const k of ['window_pct_before', 'window_pct_after', 'cap_pct_before', 'cap_pct_after']) {
      if (k in row && !isReading(row[k])) {
        problems.push(`${k} must be a number from 0 to 100 or "unknown", got ${JSON.stringify(row[k])}`);
      }
    }
    if ('duration_min' in row && !(row.duration_min === 'unknown' || (isNumber(row.duration_min) && row.duration_min >= 0))) {
      problems.push(`duration_min must be minutes or "unknown", got ${JSON.stringify(row.duration_min)}`);
    }
    if ('shared_account' in row && typeof row.shared_account !== 'boolean') problems.push('shared_account must be true or false');
    if ('savings' in row) {
      problems.push(...savingsProblems(row.savings));
      if (!Array.isArray(row.covers) || row.covers.length !== 1) {
        problems.push('savings requires exactly one estimate id in covers');
      }
    }
  }
  return problems;
}

const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;

/**
 * Classify every line, join results to estimates through covers, and compute samples.
 * A usage sample is one result: the summed likely est_pct of what it covers against
 * window_pct_after - window_pct_before. A time sample is the same with est_min and duration_min.
 */
export function checkLog(text, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const result = { total: 0, legacy: 0, estimates: [], results: [], samples: [], timeSamples: [], orphans: [], errors: [] };
  const estimates = new Map();
  const resultIds = new Set();

  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    result.total++;
    const lineNo = i + 1;
    let row;
    try {
      row = JSON.parse(line);
    } catch (err) {
      result.errors.push({ line: lineNo, problems: [`not JSON: ${err.message}`] });
      return;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      result.errors.push({ line: lineNo, problems: ['not a JSON object'] });
      return;
    }
    if (!('kind' in row)) {
      result.legacy++;
      return;
    }
    const problems = rowProblems(row);
    if (!problems.length) {
      const ids = row.kind === 'estimate' ? estimates : resultIds;
      if (ids.has(row.id)) problems.push(`duplicate ${row.kind} id ${row.id}`);
    }
    if (problems.length) {
      result.errors.push({ line: lineNo, problems });
      return;
    }
    if (row.kind === 'estimate') {
      estimates.set(row.id, { line: lineNo, row });
      result.estimates.push({ line: lineNo, row });
    } else {
      resultIds.add(row.id);
      result.results.push({ line: lineNo, row });
    }
  });

  const covered = new Set();
  const good = [];
  for (const entry of result.results) {
    const { row } = entry;
    const problems = [];
    const missing = row.covers.filter((id) => !estimates.has(id));
    if (missing.length) problems.push(`covers ${missing.join(', ')}, which no estimate row has`);
    const twice = row.covers.filter((id) => covered.has(id));
    if (twice.length) problems.push(`covers ${twice.join(', ')}, already covered by an earlier result`);
    const covers = row.covers.filter((id) => estimates.has(id)).map((id) => estimates.get(id).row);
    const groups = new Set(covers.map((e) => `${toolKey(e.tool)}\n${modelKey(e.model)}\n${planKey(e.plan)}`));
    if (groups.size > 1) problems.push('covers estimates from different tools, models or plans');
    if (new Set(covers.map(runOf)).size > 1) problems.push('covers estimates from executor and interactive runs');
    if (covers.some((e) => toolKey(e.tool) !== toolKey(row.tool) || planKey(e.plan) !== planKey(row.plan))) {
      problems.push('tool and plan must match the estimates it covers');
    }
    if (row.savings && covers.some((e) => e.limit !== row.limit)) {
      problems.push('limit must match the estimate for a savings result');
    }
    if (problems.length) {
      result.errors.push({ line: entry.line, problems });
      continue;
    }
    for (const id of row.covers) covered.add(id);
    good.push({ ...entry, covers });
  }
  result.errors.sort((a, b) => a.line - b.line);
  result.results = good;

  for (const entry of good) {
    const { line, row, covers } = entry;
    const { tool, model, plan } = covers[0];
    const before = row.window_pct_before;
    const after = row.window_pct_after;
    if (row.savings) entry.estimateHeld = 'unknown';
    // after < before means the window reset mid-stage: valid, but not a sample.
    if (isNumber(before) && isNumber(after) && after >= before) {
      const actual = after - before;
      // 0 is below the reading's resolution, and another session on the account pollutes it.
      const inRatio = actual > 0 && !row.shared_account;
      const likely = covers.reduce((s, e) => s + e.est_pct[1], 0);
      result.samples.push({ line, tool, model, plan, actual, likely, inRatio });
      if (row.savings && inRatio) {
        const [low, , high] = covers[0].est_pct;
        entry.estimateHeld = actual >= low && actual <= high;
      }
    }
    if (isNumber(row.duration_min)) {
      const likely = covers.reduce((s, e) => s + e.est_min[1], 0);
      result.timeSamples.push({ line, tool, model, actual: row.duration_min, likely, run: runOf(covers[0]) });
    }
  }

  for (const [id, { line, row }] of estimates) {
    if (!covered.has(id) && daysBetween(row.date, today) > ORPHAN_DAYS) result.orphans.push({ line, id });
  }
  return result;
}

const cellsOf = (line) => {
  const cells = line.trim().split(/(?<!\\)\|/).map((c) => c.trim());
  return cells.slice(cells[0] === '' ? 1 : 0, cells.at(-1) === '' ? -1 : undefined);
};
const isTableLine = (line) => line.trim().startsWith('|');
const isRule = (line) => isTableLine(line) && cellsOf(line).every((c) => /^:?-{3,}:?$/.test(c));
const MODEL_CELL = /^(.+?)\s+(low|medium|high|xhigh|max)\s*\((.+?),\s*(.+?)\)$/i;
const ESTIMATE_CELL = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/;
const ONE_NUMBER = /^\d+(?:\.\d+)?$/;

/** Read hours, minutes and seconds in order, allowing decimals and omitted units. */
function minutesOf(text) {
  const m = /^(?:(\d+(?:\.\d+)?)\s*h\s*)?(?:(\d+(?:\.\d+)?)\s*min\s*)?(?:(\d+(?:\.\d+)?)\s*s)?$/.exec(text.trim());
  if (!m || !m[0]) return null;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) + Number(m[3] ?? 0) / 60;
}

/**
 * Likely minutes of an estimated run time: one value as minutesOf reads it, or the middle of a
 * range "A to B min" or "A to B h", such as the "0.5 to 6 min" that adviseTime gives executors.
 */
function estimatedMinutesOf(text) {
  const range = /^(\d+(?:\.\d+)?)\s+to\s+(\d+(?:\.\d+)?)\s*(min|h)$/.exec(text.trim());
  if (!range) return minutesOf(text);
  const [low, high] = [Number(range[1]), Number(range[2])];
  if (low > high) return null;
  return ((low + high) / 2) * (range[3] === 'h' ? 60 : 1);
}

/**
 * Samples from the stage tables in one plan file: every table whose header has a cell starting
 * "estimate, % of window" and one equal to "actual %". A body row gives a usage sample when its
 * model cell, its estimate cell and a one-number actual parse, and a time sample when its model
 * cell and both run times parse. A row that gives neither is skipped and counted.
 */
export function stageSamples(markdown) {
  const out = { samples: [], timeSamples: [], skipped: 0 };
  // A table quoted inside a code fence is an example, not a stage that ran: blank those lines.
  // As in CommonMark: a backtick fence's info string holds no backtick, and only a bare run of
  // the same character, at least as long, closes it.
  let fence = null;
  const lines = String(markdown).replace(/\r\n/g, '\n').split('\n').map((text) => {
    if (fence === null) {
      const open = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(text)?.[1];
      if (!open) return text;
      fence = open;
      return '';
    }
    const close = /^\s*(`{3,}|~{3,})\s*$/.exec(text)?.[1];
    if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
    return '';
  });
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!isTableLine(lines[i]) || !isRule(lines[i + 1])) continue;
    const header = cellsOf(lines[i]).map((c) => c.toLowerCase());
    const col = (test) => header.findIndex(test);
    const estimate = col((c) => c.startsWith('estimate, % of window'));
    const actual = col((c) => c === 'actual %');
    if (estimate === -1 || actual === -1) continue;
    const model = col((c) => c.startsWith('model'));
    const runTime = col((c) => c.startsWith('run time'));
    const runsAs = col((c) => c === 'runs as');
    let j = i + 2;
    for (; j < lines.length && isTableLine(lines[j]); j++) {
      const cells = cellsOf(lines[j]);
      const line = j + 1;
      const who = MODEL_CELL.exec(cells[model] ?? '');
      let used = false;
      if (who) {
        const [, modelName, , tool, plan] = who.map((s) => s?.trim());
        const est = ESTIMATE_CELL.exec(cells[estimate] ?? '');
        const got = (cells[actual] ?? '').trim();
        if (est && ONE_NUMBER.test(got)) {
          const value = Number(got);
          out.samples.push({ line, tool, model: modelName, plan, actual: value, likely: Number(est[2]), inRatio: value > 0 });
          used = true;
        }
        const times = (cells[runTime] ?? '').split('/');
        const planned = times.length === 2 ? estimatedMinutesOf(times[0]) : null;
        const spent = times.length === 2 ? minutesOf(times[1].trimStart().replace(/^about\s+/, '')) : null;
        if (times.length === 2 && planned !== null && spent !== null) {
          const run = (cells[runsAs] ?? '').trim().toLowerCase() === 'executor' ? 'executor' : 'interactive';
          out.timeSamples.push({ line, tool, model: modelName, actual: spent, likely: planned, run });
          used = true;
        }
      }
      if (!used) out.skipped++;
    }
    i = j - 1;
  }
  return out;
}

/** Summed actual over summed likely, so one tiny estimate cannot dominate. */
function ratioOf(samples) {
  const likely = samples.reduce((s, x) => s + x.likely, 0);
  return likely > 0 ? samples.reduce((s, x) => s + x.actual, 0) / likely : null;
}

/** Usage line for one tool, model and plan, converting other plans by their multiples if needed. */
export function adviseUsage(result, { tool, model, plan }) {
  const mine = result.samples.filter((s) => s.inRatio && toolKey(s.tool) === toolKey(tool) && modelKey(s.model) === modelKey(model));
  const direct = mine.filter((s) => planKey(s.plan) === planKey(plan));
  if (direct.length >= MIN_SAMPLES && ratioOf(direct) !== null) {
    return `scale estimates by ${ratioOf(direct).toFixed(2)} (${direct.length} samples, ${plan}, measured)`;
  }
  let have = direct.length;
  const target = PLAN_MULTIPLES[planKey(plan)];
  if (target) {
    const scaled = mine
      .filter((s) => PLAN_MULTIPLES[planKey(s.plan)])
      .map((s) => {
        const f = PLAN_MULTIPLES[planKey(s.plan)] / target;
        return { actual: s.actual * f, likely: s.likely * f };
      });
    if (scaled.length >= MIN_SAMPLES && ratioOf(scaled) !== null) {
      return `scale estimates by ${ratioOf(scaled).toFixed(2)} (${scaled.length} samples, ${plan}, scaled)`;
    }
    have = scaled.length;
  }
  return `too few samples (${have} of ${MIN_SAMPLES}): estimate as a guess and say so in basis`;
}

/**
 * Time line for one tool, model and kind of run. Minutes do not depend on the plan. Unattended
 * executor runs are timed apart, because no person reads, answers or waits in them.
 */
export function adviseTime(result, { tool, model, run = 'interactive' }) {
  const mine = result.timeSamples.filter((s) => toolKey(s.tool) === toolKey(tool) && modelKey(s.model) === modelKey(model)
    && (s.run ?? 'interactive') === run);
  const enough = mine.length >= MIN_SAMPLES && ratioOf(mine) !== null;
  if (run === 'executor') {
    return enough
      ? `scale executor time estimates by ${ratioOf(mine).toFixed(2)} (${mine.length} samples, measured)`
      : `too few executor time samples (${mine.length} of ${MIN_SAMPLES}): give run time as 0.5 to 6 min, the measured range, not a scaled guess`;
  }
  if (enough) {
    return `scale time estimates by ${ratioOf(mine).toFixed(2)} (${mine.length} samples, measured)`;
  }
  return `too few time samples (${mine.length} of ${MIN_SAMPLES}): estimate run time as a guess and say so in basis`;
}

/** Both limits belong to the account, so all models on the same plan count. */
export function adviseWeek(result, { tool, plan }) {
  const samples = [];
  for (const { row } of result.results) {
    if (toolKey(row.tool) !== toolKey(tool) || planKey(row.plan) !== planKey(plan)) continue;
    const { window_pct_before: start, window_pct_after: end, cap_pct_before: before, cap_pct_after: after } = row;
    if (![start, end, before, after].every(isNumber) || end <= start || after < before) continue;
    samples.push({ actual: after - before, likely: end - start });
  }
  if (samples.length < MIN_SAMPLES) {
    return `too few week samples (${samples.length} of ${MIN_SAMPLES}): give week figures as a guess and say so in basis`;
  }
  return `week points per window point: ${ratioOf(samples).toFixed(2)} (${samples.length} samples, ${plan}, measured)`;
}

/** The printed check, as lines. */
export function report(result) {
  const inRatios = result.samples.filter((s) => s.inRatio);
  const lines = [
    `rows ${result.total}, legacy ${result.legacy}, estimates ${result.estimates.length}, ` +
      `results ${result.results.length}, samples ${result.samples.length}, samples in ratios ${inRatios.length}, ` +
      `time samples ${result.timeSamples.length}, orphans ${result.orphans.length}, errors ${result.errors.length}`,
  ];
  for (const { line, problems } of result.errors) lines.push(`line ${line}: ${problems.join('; ')}`);
  for (const { line, id } of result.orphans) {
    lines.push(`line ${line}: estimate ${id} has no result after ${ORPHAN_DAYS} days`);
  }
  // Group through the keys, and label each group with the first spelling seen.
  const groups = new Map();
  for (const s of inRatios) {
    const key = `${toolKey(s.tool)}\n${modelKey(s.model)}\n${planKey(s.plan)}`;
    if (!groups.has(key)) groups.set(key, { label: `${s.tool} / ${s.model} / ${s.plan}`, samples: [] });
    groups.get(key).samples.push(s);
  }
  const ready = [...groups.values()]
    .filter(({ samples: g }) => g.length >= MIN_SAMPLES && ratioOf(g) !== null)
    .map(({ label, samples }) => [label, samples]);
  if (ready.length) {
    lines.push('actual / likely estimate:');
    for (const [key, g] of ready) lines.push(`  ${key}: ${ratioOf(g).toFixed(2)} over ${g.length} samples`);
  } else {
    lines.push(`no tool, model and plan has ${MIN_SAMPLES} samples in ratios yet`);
  }
  return lines;
}

function groupBy(entries, keyFor) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyFor(entry);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}

const sortedNumbers = (values) => [...values].sort((a, b) => a - b);

function median(sorted) {
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const costText = (cost) => cost === null ? 'unknown' : `${cost} window points`;
const signed = (value) => value > 0 ? `+${value}` : String(value);

function taskSettings({ row, estimate, savings }, plan = row.plan) {
  return [estimate.repo, row.tool, plan, row.limit, savings.task_class, savings.task_size];
}

function settingsKey(task) {
  return JSON.stringify(taskSettings(task, planKey(task.row.plan)));
}

function taskReport(tasks) {
  const { savings } = tasks[0];
  const label = [...taskSettings(tasks[0]), savings.profile, savings.policy_version].join(' / ');
  const accepted = tasks.filter((task) => task.savings.outcome === 'pass').length;
  const observational = tasks.filter((task) => !task.savings.study).length;
  const eligible = tasks.filter((task) => task.cost !== null);
  const cost = median(sortedNumbers(eligible.map((task) => task.cost)));
  const rework = median(sortedNumbers(tasks.map((task) => task.savings.rework_rounds).filter(isNumber)));
  const hits = eligible.filter((task) => task.estimateHeld).length;
  const lines = [
    `${label}: tasks ${tasks.length}, accepted ${accepted}, observational ${observational}, ` +
      `median observed cost ${costText(cost)}, median rework rounds ${rework ?? 'unknown'}, ` +
      `estimates held ${hits}/${eligible.length}`,
  ];
  for (const { row, estimate, savings, cost } of tasks) {
    if (savings.outcome !== 'pass') {
      lines.push(`  attempt ${row.id} (${estimate.task}): ${savings.outcome}, observed cost ${costText(cost)}`);
    }
  }
  return lines;
}

function studyArm(arm, tasks, reasons) {
  const labels = new Map(tasks.map(({ savings }) => [
    JSON.stringify([savings.policy_version, savings.profile]), savings,
  ]));
  const versions = [...labels.values()];
  if (versions.length > 1) reasons.push(`${arm} has mixed policy versions or profiles`);
  if (versions.some(({ policy_version, profile }) => policy_version === 'unknown' || profile === 'unknown')) {
    reasons.push(`${arm} has an unknown policy version or profile`);
  }
  const label = versions.map(({ policy_version, profile }) => `policy ${policy_version}, profile ${profile}`)
    .join(' and ') || 'missing';
  const choices = new Set(tasks.map(({ estimate }) => `${estimate.model} / ${estimate.effort}`));
  const version = versions.length === 1 ? versions[0] : null;
  return {
    profile: version?.profile,
    policyVersion: version?.policy_version,
    line: `  ${arm} ${label}, models and efforts ${[...choices].join(', ') || 'unknown'}`,
  };
}

function studyReport(id, tasks, hasLogErrors) {
  const lines = [`study ${id}`];
  const reasons = [];
  const arms = groupBy(tasks, (task) => task.savings.arm);
  const controlTasks = arms.get('control') ?? [];
  const control = studyArm('control', controlTasks, reasons);
  const candidate = studyArm('candidate', arms.get('candidate') ?? [], reasons);
  lines.push(control.line, candidate.line);
  if (control.profile && candidate.profile) {
    if (control.profile === candidate.profile) {
      if (control.policyVersion === candidate.policyVersion) {
        reasons.push('control and candidate have the same policy version and profile');
      }
    } else if (control.profile !== 'minimal' || candidate.profile === 'unknown' ||
        controlTasks.some(({ savings }) => savings.fixed_tokens !== 0 || savings.policy_version !== 'minimal')) {
      reasons.push('incompatible control and candidate profiles (different profiles require a verified minimal control with fixed_tokens 0 and policy version minimal)');
    }
  }
  if (new Set(tasks.map(settingsKey)).size > 1) reasons.push('incompatible settings across the study');

  const pairs = groupBy(tasks, (task) => task.savings.pair);
  if (pairs.size !== STUDY_PAIRS) reasons.push(`expected ${STUDY_PAIRS} pairs, found ${pairs.size}`);
  const differences = [];
  for (const [pair, entries] of pairs) {
    const pairArms = groupBy(entries, (task) => task.savings.arm);
    const controls = pairArms.get('control') ?? [];
    const candidates = pairArms.get('candidate') ?? [];
    for (const [arm, runs] of [['control', controls], ['candidate', candidates]]) {
      if (runs.length === 0) reasons.push(`${pair}: missing ${arm} arm`);
      if (runs.length > 1) reasons.push(`${pair}: duplicate ${arm} arm`);
    }
    if (controls.length !== 1 || candidates.length !== 1) continue;
    const [baseline] = controls;
    const [trial] = candidates;
    if (settingsKey(baseline) !== settingsKey(trial)) {
      reasons.push(`${pair}: incompatible settings`);
      continue;
    }
    if (baseline.cost === null || trial.cost === null) {
      reasons.push(`${pair}: no eligible reading for one or both runs`);
      continue;
    }
    differences.push(baseline.cost - trial.cost);
  }

  const quality = groupBy(tasks.filter((task) => task.savings.outcome !== 'pass'), (task) => task.savings.outcome);
  const complete = reasons.length === 0 && differences.length === STUDY_PAIRS;
  let statistics = 'median paired difference unknown, interval unknown';
  let decision = 'inconclusive';
  if (complete) {
    const sorted = sortedNumbers(differences);
    const low = sorted[5];
    const high = sorted[14];
    statistics = `median paired difference ${signed(median(sorted))} window points, interval [${signed(low)}, ${signed(high)}]`;
    if (low <= METER_UNCERTAINTY && high >= -METER_UNCERTAINTY) {
      reasons.push(`interval overlaps meter uncertainty of ±${METER_UNCERTAINTY} window points`);
    } else if (!hasLogErrors && quality.size === 0) {
      decision = low > METER_UNCERTAINTY ? 'saving' : 'cost increase';
    }
  }
  if (quality.size) {
    reasons.push(`quality outcomes: ${[...quality].map(([outcome, runs]) => `${outcome} ${runs.length}`).join(', ')}`);
  }
  if (hasLogErrors) reasons.push('the log has invalid rows');
  lines.push(`  comparable tasks ${differences.length}/${STUDY_PAIRS}, ${statistics}`);
  lines.push(`  decision: ${decision}`);
  for (const reason of reasons) lines.push(`  ${reason}`);
  return lines;
}

function savingsReport(result) {
  const samples = new Map(result.samples.map((sample) => [sample.line, sample]));
  const tasks = [];
  let stageOnly = 0;
  let bundled = 0;
  let shared = 0;
  let unknown = 0;
  let resets = 0;
  let zeros = 0;
  for (const { line, row, covers: [estimate], estimateHeld } of result.results) {
    const { savings, window_pct_before: before, window_pct_after: after } = row;
    if (!savings) {
      if (row.covers.length > 1) bundled++;
      else stageOnly++;
      continue;
    }
    const sample = samples.get(line);
    if (!isNumber(before) || !isNumber(after)) unknown++;
    else if (!sample) resets++;
    else if (sample.actual === 0) zeros++;
    if (row.shared_account) shared++;
    tasks.push({ row, estimate, savings, estimateHeld, cost: sample?.inRatio ? sample.actual : null });
  }
  const eligible = tasks.filter((task) => task.cost !== null).length;
  const lines = [
    `whole-task results ${tasks.length}, eligible tasks ${eligible}, errors ${result.errors.length}`,
    `historical rows ${result.legacy + stageOnly + bundled} (legacy ${result.legacy}, stage-only results ${stageOnly}, bundled results ${bundled})`,
    `reading exclusions: shared accounts ${shared}, unknown readings ${unknown}, resets ${resets}, zero changes ${zeros} (below meter resolution)`,
  ];
  for (const { line, problems } of result.errors) lines.push(`line ${line}: ${problems.join('; ')}`);
  const groups = groupBy(tasks, (task) => JSON.stringify([
    settingsKey(task), task.savings.profile, task.savings.policy_version,
  ]));
  for (const group of groups.values()) lines.push(...taskReport(group));
  const studies = groupBy(tasks.filter((task) => task.savings.study), (task) => task.savings.study);
  for (const [id, study] of studies) lines.push(...studyReport(id, study, result.errors.length > 0));
  if (!studies.size) lines.push('no matched studies');
  return lines;
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

/**
 * Build the text `calibration add <kind>` appends, or throw with every problem. kind, date and
 * an empty note are filled in; an estimate also gets its id, and a result's id defaults to the
 * first estimate it covers. The new line is checked against the whole log, so covers must name
 * estimates already in it.
 */
export function buildRow(kind, json, logText, { today = new Date().toISOString().slice(0, 10) } = {}) {
  if (kind !== 'estimate' && kind !== 'result') throw new Error('add takes "estimate" or "result"');
  let input;
  try {
    input = JSON.parse(json ?? '');
  } catch (err) {
    throw new Error(`--json is not JSON: ${err.message}`);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('--json must be a JSON object');
  if ('kind' in input) throw new Error('leave kind out: add fills it in');
  const row = { ...input, kind };
  row.date ??= today;
  row.note ??= '';
  if (kind === 'estimate') {
    if ('id' in input) throw new Error('leave id out: add fills it in');
    const taken = new Set(checkLog(logText, { today }).estimates.map((e) => e.row.id));
    const stem = `${slug(row.repo)}-${String(row.date).replaceAll('-', '')}-${slug(row.task)}`;
    let n = 1;
    while (taken.has(`${stem}-${n}`)) n++;
    row.id = `${stem}-${n}`;
  } else if (!('id' in input) && Array.isArray(row.covers)) {
    row.id = row.covers[0];
  }
  const order = kind === 'estimate' ? ESTIMATE_KEYS : RESULT_KEYS;
  const line = JSON.stringify(Object.fromEntries(
    [...order.filter((k) => k in row), ...Object.keys(row).filter((k) => !order.includes(k))].map((k) => [k, row[k]]),
  ));
  const sep = logText && !logText.endsWith('\n') ? '\n' : '';
  const lineNo = `${logText}${sep}`.split('\n').length;
  const problems = checkLog(`${logText}${sep}${line}\n`, { today }).errors
    .filter((e) => e.line === lineNo)
    .flatMap((e) => e.problems);
  if (problems.length) throw new Error(problems.join('; '));
  return { id: row.id, text: `${sep}${line}\n` };
}

function die(message) {
  console.error(`\x1b[31merror\x1b[0m ${message}`);
  process.exit(1);
}

/** Read the usage log and print a report. */
function calibration(file, render = report) {
  if (!existsSync(file)) die(`${file} does not exist`);
  const result = checkLog(readFileSync(file, 'utf8'));
  console.log(`\x1b[2m${file}\x1b[0m`);
  for (const line of render(result)) console.log(line);
  if (result.errors.length) process.exitCode = 1;
}

/** Validate one estimate or result row and append it; the log is never rewritten. */
function calibrationAdd(file, kind, json) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  let row;
  try {
    row = buildRow(kind, json, text);
  } catch (err) {
    die(err.message);
  }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, row.text);
  console.log(row.id);
}

/** Print the usage and time scale factors for one tool, model and plan. */
function calibrationAdvise(file, { tool, model, plan, plans, run = 'interactive' }) {
  if (!tool || !model || !plan) die('advise needs --tool, --model and --plan');
  if (!RUN_KINDS.includes(run)) die(`--run must be executor or interactive, got ${JSON.stringify(run)}`);
  const result = checkLog(existsSync(file) ? readFileSync(file, 'utf8') : '');
  let tables = null;
  if (plans !== undefined) {
    const dir = plans && resolve(plans);
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) die(`--plans needs a folder, got ${JSON.stringify(plans)}`);
    tables = { used: 0, skipped: 0 };
    const names = readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
    for (const name of names) {
      const path = join(dir, name);
      if (!statSync(path).isFile()) continue;
      const found = stageSamples(readFileSync(path, 'utf8'));
      result.samples.push(...found.samples);
      result.timeSamples.push(...found.timeSamples);
      tables.used += new Set([...found.samples, ...found.timeSamples].map((s) => s.line)).size;
      tables.skipped += found.skipped;
    }
  }
  console.log(adviseUsage(result, { tool, model, plan }));
  console.log(adviseTime(result, { tool, model, run }));
  console.log(adviseWeek(result, { tool, plan }));
  if (tables) console.log(`stage tables: ${tables.used} rows used, ${tables.skipped} skipped`);
}

// The examples are printed flush left with no blank line inside, so each pastes whole.
// The tests run both examples from this text.
const HELP = `Usage (each command accepts --file <path>):
  calibration [--file <path>]
  calibration add estimate|result --json '<row>' [--file <path>]
  calibration advise --tool <t> --model <m> --plan <p> [--run executor|interactive] [--plans <dir>] [--file <path>]
  calibration savings [--file <path>]

The usage log is <data>/usage-calibration.jsonl, where <data> is $SKILLS_DATA_DIR, or ~/.ai
when that is unset or empty. It holds one JSON object per line and is shared by every
repository, tool and session. Every command takes --file <path> to use another log.

COMMANDS
  calibration
      Check the whole log. It prints a summary line, every bad row with its line number,
      and the ratio of actual to likely estimate for each tool, model and plan with three
      samples in ratios. A bad row makes it exit non-zero. An estimate older than seven
      days that no result covers is reported without failing.
  calibration add estimate --json '<row>'
  calibration add result --json '<row>'
      Check one row against the whole log and append it. It fills in kind and date, and
      the id of an estimate, and prints the id. A refused row leaves the log unchanged.
  calibration advise --tool <tool> --model <model> --plan <plan>
      Print three lines for usage, run time and the share of the week.
      scale estimates by 0.74 (5 samples, Max 5x, measured)
      scale time estimates by 1.10 (5 samples, measured)
      week points per window point: 0.12 (5 samples, Max 5x, measured)
      Multiply the window share by the last figure to get the week share. It uses
      the total rise in week use divided by the total rise in window use across
      all models on this tool and plan. With fewer than three readings it prints
      "too few week samples (2 of 3): give week figures as a guess and say so in basis".
      Usage converts between plans with published multiples of Pro
      (Pro 1, Max 5x 5, Max 20x 20) and is then marked scaled. Run time does not depend
      on the plan.
      --run executor times unattended executor runs apart from interactive stages, and
      --run interactive times the stages a person takes part in. The default is interactive.
      With --plans <dir>, it also reads the stage table in every .md file directly in
      <dir>, adds its rows to usage and time samples, and prints a fourth line, "stage tables:
      N rows used, M skipped". A row is used when its model cell reads like "Opus 5.5
      High (Claude Code, Max 5x)" and it has an estimate "low / likely / high" with an
      actual that is one number, or run times "<estimated> / <actual>" in hours (h),
      minutes (min) and seconds (s). A range such as "0.5 to 6 min" counts at its
      middle for estimates only. Write measured actuals as "N min N s", including
      "0 min 53 s" and "5 min 0 s". Use "about N min" for a rough time for a completed
      run and "unknown" for partial or missing times. Put explanations in Basis.
      advise never needs the log file to exist.
  calibration savings
      Report whole-task results and matched studies, as WHOLE TASKS below says. Read-only.

ESTIMATE ROW, appended before a stage starts
  calibration add estimate --json '{"repo": "skills", "task": "calibration learning",
    "stage": "step 2: add and pair", "tool": "<tool>", "model": "<model>",
    "effort": "medium", "limit": "5h window", "plan": "<plan>", "est_pct": [2, 4, 7],
    "est_min": [20, 35, 60], "basis": "guess", "note": ""}'
  repo, task, stage, tool, model, effort, limit, plan and basis are non-empty text.
  Write tool and model as the effort table in estimates.md names them, such as
  Claude Code and Opus 5.5; advise compares them through toolKey and modelKey.
  est_pct is the share of the window in percent, and est_min the agent run time in
  minutes, each [low, likely, high] in that order. note is optional text. There is no
  "unknown": a stage without an estimate gets no estimate row, and its sample is lost.
  run is optional: "executor" for an unattended run of a written plan, or "interactive"
  for a stage a person takes part in. A row without run counts as interactive.

RESULT ROW, appended at the stage boundary
  calibration add result --json '{"covers": ["skills-20261202-calibration-learning-1"],
    "tool": "<tool>", "plan": "<plan>", "limit": "5h window", "window_pct_before": 19,
    "window_pct_after": 23, "cap_pct_before": 41, "cap_pct_after": 42,
    "duration_min": 38, "shared_account": false, "note": ""}'
  covers names one or more estimate ids already in the log. Stages that ran in parallel,
  or were not re-read in between, get one result covering all of them: their likely
  estimates are summed against one measured change. The id defaults to the first id in
  covers. tool, plan and limit are non-empty text, the same as in the estimates covered.
  window_pct_before, window_pct_after, cap_pct_before and cap_pct_after are readings
  from 0 to 100. duration_min is wall-clock minutes from the stage start to its
  boundary. A reading that was not taken is "unknown", never 0 and never left out.
  shared_account is true when another session ran on the account during the stage. The
  row stays valid but out of the usage ratio. The week factor still counts it, because
  the window and the week are both limits on the whole account.
  savings is optional and marks a whole task, as WHOLE TASKS below says. note holds
  anything else, such as what distorted a reading.
  Never write actual_pct. The check computes the actual as window_pct_after minus
  window_pct_before. A change of 0 is below the reading's resolution and stays out of the
  ratios. After below before means the window reset mid-stage, and is not a sample.

LEGACY ROWS
  Rows with no kind are legacy: est_pct_5h, actual_pct_5h, weekly_pct_*, or the older
  single row with actual_pct. They are counted and never fail the check, but they are not
  samples. Read them for relative sizes only.

WHOLE TASKS
  Record one estimate before work starts and one result when the final acceptance
  decision is made. The readings cover the full task, including startup, any reviews and
  corrections. The savings object marks the result as a whole task and requires exactly
  one estimate id in covers. Keep stage readings for forecasting and leave savings out of
  those rows. The keys of savings:
  task_class      a stable name chosen before work begins, such as "parser defects"
  task_size       tiny, small, feature or multi-session, chosen before work begins
  tier            the tier used: Mechanical, Standard, Deep, mixed or unknown
  rework_rounds   correction rounds after the first submitted answer: 0 if the first
                  answer passed, "unknown" if the count is unavailable
  outcome         the final outcome: pass, fail, interrupted or unresolved
  profile         the installed profile, recorded at the start
  policy_version  a short fingerprint of the named policy sections in the AGENTS.md the
                  session loaded, recorded at the start, as POLICY VERSION below says
  fixed_tokens    the startup calculator's repository-owned text count for that
                  snapshot. The calculator estimates one token per four characters.
                  Leave out third-party text estimates.
  study, pair, arm  only in a matched study, all three together, as STUDY below says.
                  arm is control or candidate.
  Use "unknown" for fixed_tokens when the snapshot cannot be matched, and for profile or
  policy_version when unavailable. For a verified minimal control, record "minimal" for
  both labels and 0 for fixed_tokens.

  A window point is one point on the usage meter: a change from 19% to 23% costs four
  window points. savings compares each cost with the low and high estimates, including
  both endpoints. Shared accounts, missing readings, resets and zero changes leave the
  estimate outcome unknown, and a row can count in more than one exclusion, such as a
  shared account with a missing reading. The group median uses all eligible readings.
  The report also lists unsuccessful attempts and their eligible cost, if available.

  Try a whole-task entry on a temporary log. Run this from the setup repository root, or
  set calibration_script to an installed copy's scripts/calibration.mjs. Both writes and
  the report use --file to select the trial log. It reports one accepted task, four window
  points, one correction round and one estimate hit.

(
  set -e
  calibration_script=./skills/scope/scripts/calibration.mjs
  trial_folder=~/Dev/scratch/skills/calibration-savings
  mkdir -p "$trial_folder"
  trial_log=$(mktemp "$trial_folder/log.XXXXXX")
  trap 'rm -f "$trial_log"' EXIT
  estimate_id=$(node "$calibration_script" add estimate --file "$trial_log" --json '{
    "repo": "sample", "task": "fix a parser", "stage": "whole task",
    "tool": "local", "model": "standard", "effort": "medium",
    "plan": "Pro", "limit": "5h window", "est_pct": [2, 3, 4],
    "est_min": [10, 20, 30], "basis": "guess"
  }')
  node "$calibration_script" add result --file "$trial_log" --json '{
    "covers": ["'"$estimate_id"'"], "tool": "local", "plan": "Pro", "limit": "5h window",
    "window_pct_before": 19, "window_pct_after": 23,
    "cap_pct_before": "unknown", "cap_pct_after": "unknown",
    "duration_min": 22, "shared_account": false,
    "savings": {
      "policy_version": "a123", "profile": "core", "fixed_tokens": 4200,
      "task_class": "parser defects", "task_size": "small", "tier": "Standard",
      "rework_rounds": 1, "outcome": "pass"
    }
  }'
  node "$calibration_script" savings --file "$trial_log"
)

POLICY VERSION
  The policy version is a short fingerprint of the named policy sections. It uses the
  actual text inside each marker, so a local edit changes it even when the marker still
  holds the original hash. Fingerprint the policy that ran from the setup repository:
  point consumer_file at the project file that the session loaded.

consumer_file=/path/to/project/AGENTS.md
node --input-type=module - "$consumer_file" <<'NODE'
import { readFileSync } from 'node:fs';
import { hashBlock, parsePolicySections } from './bin/agents-md.mjs';
const sections = parsePolicySections(readFileSync(process.argv[2], 'utf8'));
sections.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const lines = sections.map(({ id, inner }) => \`\${id}=\${hashBlock(inner)}\`);
console.log(lines.length ? hashBlock(lines.join('\\n')) : 'unknown');
NODE

STUDY
  A savings claim requires a matched comparison of 20 tasks, each run once with each
  policy. Three eligible usage samples can help calibrate a forecast for the same tool,
  model and plan. Rows without study, pair and arm show observed costs, and a change in
  task mix or project state can move those costs.
  1. Choose one repository, task class, size, tool, plan, window type, set of available
     models and acceptance check. Select 20 different tasks in advance and give each a
     unique pair id.
  2. For each task, start both runs from the same files with identical prompts, fresh
     sessions and the same resource limit. Randomize the order and keep the first
     solution out of the second run.
  3. For a whole-set comparison, verify the minimal control has the same project rules,
     restrictions and acceptance check. Exclude the set's policies, routing and skill
     descriptions. Check all loaded instructions, including user-level rules. To compare
     policy updates, use the same installed profile for both versions. Keep the
     available models the same and record the selected model, effort and tier. If the
     instructions cannot be isolated or the acceptance checks cannot match, stop the
     control run and report the evidence as observational or inconclusive.
  4. Record both runs under one study id and their shared pair id. Set arm to control
     or candidate. Record failures and interruptions along with any correction or
     review. A missing partner, contaminated reading or unresolved verdict leaves the
     comparison inconclusive.
  5. Run a repeatable acceptance command where possible. For prose, hide the policy
     version and run the same judge twice. Record disagreements and have a reviewer who
     cannot see the version resolve them against a written rule. If that fails, record
     unresolved.
  6. Run savings after those 20 pairs, or 40 results. For each pair, it subtracts
     candidate cost from control cost. It reports the median and the sixth and fifteenth
     sorted differences. Under independent sampling those endpoints give an interval with
     about 96% coverage for the population median. Four whole-point readings put up to
     two points of rounding error in a difference. A saving requires all runs to pass and
     the lower endpoint to exceed +2 points. A cost increase requires all runs to pass
     and the upper endpoint to be below -2 points. The remaining cases are inconclusive.`;

export function runCalibration(args) {
  const arg = (flag, fallback) => {
    const index = args.indexOf(flag);
    return index === -1 ? fallback : args[index + 1];
  };
  const [command, kind] = args;
  if (command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  const file = resolve(arg('--file', defaultLog()));
  if (command === 'add') calibrationAdd(file, kind, arg('--json'));
  else if (command === 'advise') {
    const plans = args.includes('--plans') ? (arg('--plans') ?? '') : undefined;
    const run = args.includes('--run') ? (arg('--run') ?? '') : 'interactive';
    calibrationAdvise(file, { tool: arg('--tool'), model: arg('--model'), plan: arg('--plan'), plans, run });
  }
  else if (command === 'savings') calibration(file, savingsReport);
  else if (command === undefined || command.startsWith('--')) calibration(file);
  else die(`unknown calibration command ${command}`);
}

const entry = process.argv[1];
const invokedDirectly = entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) runCalibration(process.argv.slice(2));

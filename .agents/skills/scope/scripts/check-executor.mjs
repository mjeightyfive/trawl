import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { parseArgs } from 'node:util';

const codes = { complete: 0, running: 1, failed: 2, 'unexpected change': 3, unknown: 4 };
function result(state, detail) {
  throw Object.assign(new Error(detail), { state });
}
const unknown = reason => result('unknown', reason);
const hash = data => createHash('sha256').update(data).digest('hex');
const read = path => readFileSync(path, 'utf8');

function tree() {
  const git = (...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (git('rev-parse', '--show-prefix').trim()) unknown('run from repository root');
  const head = git('rev-parse', 'HEAD').trim();
  const index = hash(git('ls-files', '--stage', '-z'));
  const paths = git('ls-files', '--modified', '--others', '--exclude-standard', '-z').split('\0');
  const files = new Map();
  for (const path of paths.filter(Boolean)) {
    if (path.includes('\ufffd')) unknown('unreadable path');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) files.set(path, 'deleted');
    else if (stat.isSymbolicLink()) files.set(path, hash(readlinkSync(path, { encoding: 'buffer' })));
    else if (stat.isFile()) files.set(path, stat.mode + ':' + hash(readFileSync(path)));
    else unknown('unsupported path ' + path);
  }
  return { head, index, files: Object.fromEntries(files) };
}

function compareTree(before) {
  const after = tree();
  for (const field of ['head', 'index']) {
    if (before[field] !== after[field]) result('unexpected change',
      (field === 'head' ? 'HEAD' : field) + ' ' + after[field] + ' expected ' + before[field]);
  }
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (before.files[path] === after.files[path]) continue;
    if (!before.allow.some(rule => rule.endsWith('/') ? path.startsWith(rule) : path === rule)) {
      result('unexpected change', JSON.stringify(path) + ' expected ' + JSON.stringify(before.allow));
    }
  }
}

function expect(name, actual, expected, state = 'unknown') {
  if (actual == null) unknown('missing ' + name);
  if (actual !== expected) result(state, name + ' ' + actual + ' expected ' + expected);
}

function permissions(context, before) {
  for (const key of ['model', 'effort']) expect(key, context[key], before[key], 'failed');
  expect('cwd', realpathSync(context.cwd), before.cwd, 'failed');
  expect('approval', context.approval_policy, 'never', 'failed');
  expect('sandbox', context.sandbox_policy?.type, before.sandbox, 'failed');
  const expected = before.sandbox === 'read-only' ? [] : [before.cwd];
  const profile = context.permission_profile;
  if (profile) expect('permission profile', profile.type, 'managed', 'failed');
  const policies = [profile?.file_system, context.file_system_sandbox_policy].filter(Boolean);
  if (!policies.length) unknown('missing filesystem policy');
  for (const policy of policies) {
    expect('filesystem', policy.kind ?? policy.type, 'restricted', 'failed');
    const roots = [];
    for (const { access, path } of policy.entries) {
      if (access === 'read' || access === 'none') continue;
      if (access !== 'write') unknown('unrecognised access');
      if (path.type === 'special' && ['slash_tmp', 'tmpdir'].includes(path.value.kind)) continue;
      roots.push(path.type === 'path' ? realpathSync(path.path) : path);
    }
    expect('writable roots', JSON.stringify(roots), JSON.stringify(expected), 'failed');
  }
  for (const root of context.sandbox_policy.writable_roots ?? []) {
    if (!expected.includes(root)) result('failed', 'writable root ' + root + ' expected ' + JSON.stringify(expected));
  }
}

function validateThread(thread) {
  if (typeof thread !== 'string' || !/^[\w-]+$/.test(thread)) unknown('invalid thread');
  return thread;
}

function session(home, thread, live = false, paths = readdirSync(home, { recursive: true })) {
  validateThread(thread);
  const matches = paths.filter(path => path.endsWith('-' + thread + '.jsonl'));
  if (!matches.length && live) result('running', thread);
  expect('session count', matches.length, 1);
  const text = read(join(home, matches[0]));
  const first = JSON.parse(text.split('\n', 1)[0]);
  expect('metadata', first.type, 'session_meta');
  expect('thread', first.payload.id, thread);
  if (first.payload.session_id) expect('session', first.payload.session_id, thread);
  return text;
}

function records(text, live) {
  const lines = text.split('\n');
  if (live || !lines.at(-1)) lines.pop();
  return lines;
}

function runner(log, before) {
  if (basename(log).endsWith('-latest.log') || lstatSync(log).isSymbolicLink()) unknown('use a unique log');
  const status = JSON.parse(read(log + '.status.json'));
  expect('log', resolve(status.log), resolve(log));
  if (!(Date.parse(status.startedAt) >= before.savedAt)) unknown('runner predates baseline');
  // The runner single-quotes paths containing whitespace and escapes embedded quotes.
  const executable = /^(?:codex|\/(?:\S*\/)?codex|'\/(?:[^'\r\n]|'\\'')*\/codex') /;
  const prefix = status.command.match(executable)?.[0];
  if (!prefix || !/^exec (?:.*? )?--json(?: |$)/.test(status.command.slice(prefix.length))) unknown('expected Codex JSON command');
  if (status.timedOut) result('failed', 'timeout');
  const live = !Object.hasOwn(status, 'exitCode');
  if (live) {
    if (!Number.isSafeInteger(status.pid) || status.pid <= 0) unknown('missing runner PID');
    process.kill(status.pid, 0);
  } else {
    if (!Number.isInteger(status.exitCode)) unknown('invalid exit code');
    expect('exit', status.exitCode, 0, 'failed');
  }
  const lines = records(read(log), live);
  expect('command', lines.shift(), 'command: ' + status.command);
  if (!lines.shift()?.startsWith('folder: ')) unknown('missing runner folder');
  expect('start', lines.shift(), 'start: ' + status.startedAt);
  if (!live && !/^exit: 0 duration: \d+ms end: \S+$/.test(lines.pop())) unknown('missing runner exit');
  let thread, started, complete, report, turn;
  const children = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    if (!/^\s*[{[]/.test(line)) {
      if (/^exit:/.test(line)) unknown('unexpected exit record');
      if (/^timeout:/.test(line)) result('failed', 'timeout');
      if (!thread && /^Reading /.test(line)) continue;
      unknown('unrecognised runner output');
    }
    const e = JSON.parse(line);
    if (['error', 'turn.failed'].includes(e.type)) result('failed', e.type);
    if (complete) unknown('event after CLI completion');
    if (e.type === 'thread.started' && !thread && e.thread_id) {
      thread = e.thread_id;
      if (before.thread) expect('thread', thread, before.thread);
    } else if (e.type === 'turn.started' && thread && !started) {
      started = true;
      turn = e.turn_id;
    } else if (e.type === 'turn.completed' && started) {
      if (turn && e.turn_id) expect('CLI turn', e.turn_id, turn);
      turn ??= e.turn_id;
      complete = true;
    } else if (started && ['item.started', 'item.updated', 'item.completed'].includes(e.type)) {
      if (e.item.type === 'collab_tool_call') {
        const { receiver_thread_ids, sender_thread_id } = e.item;
        if (!Array.isArray(receiver_thread_ids)) unknown('invalid receivers');
        for (const id of receiver_thread_ids) children.add(validateThread(id));
        if (sender_thread_id !== thread) children.add(validateThread(sender_thread_id));
      } else if (!['agent_message', 'reasoning', 'command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'todo_list'].includes(e.item.type)) unknown('unknown CLI item');
      if (e.type === 'item.completed' && e.item.type === 'agent_message') report = e.item.text;
    } else unknown('unexpected CLI event ' + e.type);
  }
  if (!thread && live) result('running', 'waiting for thread');
  return { thread, turn, report, live, complete, children };
}

// Gives undefined while a live run's first line is still being written.
function firstRecord(path, live) {
  const fd = openSync(path, 'r');
  const parts = [];
  let whole = false;
  try {
    while (true) {
      const chunk = Buffer.allocUnsafe(16384);
      const size = readSync(fd, chunk);
      if (!size) break;
      const bytes = chunk.subarray(0, size);
      const end = bytes.indexOf(10);
      parts.push(end < 0 ? bytes : bytes.subarray(0, end));
      if (end >= 0) {
        whole = true;
        break;
      }
    }
  } finally {
    closeSync(fd);
  }
  if (!whole && live) return undefined;
  const line = Buffer.concat(parts).toString('utf8');
  return line ? JSON.parse(line) : null;
}

function checkSubagent(path, start, before, live) {
  let context = false;
  for (const line of records(read(path), live)) {
    const record = JSON.parse(line);
    if (record.type !== 'turn_context') continue;
    if (start !== undefined && !(record.ordinal >= start)) continue;
    permissions(record.payload, before);
    context = true;
  }
  if (!context && live) result('running', 'waiting for sub-agent context');
  if (!context) unknown('missing sub-agent context');
}

function checkSubagents(before, run, paths) {
  // Each sub-agent has its own metadata, even when the log omits it.
  // Following those links also finds nested agents without replaying copied spawn calls.
  const pending = new Map();
  for (const name of paths) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(before.home, name);
    const first = firstRecord(path, run.live);
    if (first === undefined) result('running', 'waiting for session metadata');
    if (first?.type !== 'session_meta' || !first.payload?.source?.subagent) continue;
    // A linked file without a readable time is not skipped as older than the baseline.
    if (!(Date.parse(first.payload.timestamp) < before.savedAt)) pending.set(path, first.payload);
  }
  const found = new Set();
  let previous;
  do {
    previous = found.size;
    for (const [path, meta] of pending) {
      if (meta.session_id !== run.thread && !found.has(meta.parent_thread_id)) continue;
      if (Number.isNaN(Date.parse(meta.timestamp))) unknown('invalid sub-agent timestamp');
      const id = validateThread(meta.id);
      const fileId = basename(path, '.jsonl').replace(/^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?/, '');
      expect('sub-agent thread', id, fileId);
      if (found.has(id)) unknown('duplicate sub-agent session ' + id);
      found.add(id);
      pending.delete(path);
      checkSubagent(path, meta.subagent_history_start_ordinal, before, run.live);
    }
  } while (found.size > previous);
  for (const id of run.children) {
    if (found.has(id)) continue;
    if (run.live) result('running', id);
    unknown('missing sub-agent session ' + id);
  }
}

function checkTurn(before, run) {
  const paths = readdirSync(before.home, { recursive: true });
  const text = session(before.home, run.thread, run.live, paths);
  const offset = before.offset ?? 0;
  if (offset) expect('session prefix', hash(text.slice(0, offset)), before.prefix);
  let turn, context, completion;
  const selected = records(text.slice(offset), run.live);
  if (!offset) selected.shift(); // session() already checked the first record.
  for (const line of selected) {
    const { type, payload: p } = JSON.parse(line);
    if (type === 'event_msg') {
      if (p.type === 'task_started') {
        if (turn || typeof p.turn_id !== 'string' || !/^[\w-]+$/.test(p.turn_id) || before.previous?.includes(p.turn_id)) unknown('ambiguous turn');
        turn = p.turn_id;
        if (run.turn) expect('CLI turn', run.turn, turn);
      } else if (p.type === 'task_complete') {
        if (!turn || !context || completion) unknown('unexpected completion');
        expect('completion turn', p.turn_id, turn);
        completion = p;
      } else if (['turn_aborted', 'task_failed', 'error'].includes(p.type)) {
        if (p.turn_id) expect('failure turn', p.turn_id, turn);
        result('failed', p.type);
      } else if (p.type === 'item_completed' && p.item?.type === 'SubAgentActivity') {
        run.children.add(validateThread(p.item.agent_thread_id));
      } else if (!['thread_settings_applied', 'token_count', 'item_completed'].includes(p.type)) {
        unknown('unknown session event ' + p.type);
      }
    } else if (type === 'turn_context') {
      if (!turn || context || completion) unknown('unexpected context');
      expect('context turn', p.turn_id, turn);
      permissions(p, before);
      context = p;
    } else if (type === 'response_item') {
      if (!['message', 'agent_message', 'reasoning', 'additional_tools', 'custom_tool_call', 'custom_tool_call_output',
        'function_call', 'function_call_output', 'web_search_call'].includes(p.type)) unknown('unknown response item');
    } else if (!['world_state', 'token_usage_record', 'inter_agent_communication_metadata'].includes(type)) unknown('unknown session record ' + type);
  }
  checkSubagents(before, run, paths);
  if (run.live) result('running', run.thread);
  if (!run.complete) unknown('missing CLI completion');
  if (!completion) unknown('missing task completion');
  if (!run.report || completion.last_agent_message !== run.report) unknown('missing or inconsistent final report');
  result('complete', run.thread + ' ' + turn);
}

function main() {
  const { positionals, values: a } = parseArgs({ allowPositionals: true, options: {
    ...Object.fromEntries(['baseline', 'thread', 'model', 'effort', 'sandbox', 'cwd', 'log'].map(key => [key, { type: 'string' }])),
    allow: { type: 'string', multiple: true, default: [] },
  } });
  if (positionals.length !== 1 || !a.baseline) unknown('use baseline or check with --baseline');
  if (positionals[0] === 'baseline') {
    if (!a.model || !a.effort || !a.cwd || !['read-only', 'workspace-write'].includes(a.sandbox)) unknown('missing or invalid expectations');
    const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
    const before = { ...tree(), ...a, home, cwd: realpathSync(a.cwd), repo: process.cwd() };
    if (a.thread) {
      const text = session(home, a.thread);
      if (!text.endsWith('\n')) unknown('incomplete session boundary');
      const events = records(text, false).map(JSON.parse).filter(e => e.type === 'event_msg');
      before.previous = events.filter(e => e.payload.type === 'task_started').map(e => e.payload.turn_id);
      const last = events.findLast(e => ['task_started', 'task_complete', 'turn_aborted'].includes(e.payload.type));
      if (last?.payload.type !== 'task_complete' || last.payload.turn_id !== before.previous.at(-1)) unknown('unfinished prior turn');
      before.offset = text.length;
      before.prefix = hash(text);
    }
    before.savedAt = Date.now();
    writeFileSync(a.baseline, JSON.stringify(before), { flag: 'wx', mode: 0o600 });
    return console.log('saved');
  }
  if (positionals[0] !== 'check' || !a.log) unknown('check needs --log');
  const before = JSON.parse(read(a.baseline));
  expect('repository', process.cwd(), before.repo);
  compareTree(before);
  checkTurn(before, runner(a.log, before));
}

try {
  main();
} catch (error) {
  const state = error.state ?? 'unknown';
  console.log(state, error instanceof SyntaxError ? 'invalid record' : error.message.split('\n')[0]);
  process.exitCode = codes[state];
}

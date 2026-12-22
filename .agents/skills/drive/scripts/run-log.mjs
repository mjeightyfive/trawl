#!/usr/bin/env node
// Run a command, keep the full output in a log, and print one line.
//
//   node run-log.mjs [--name <n>] [--tee] [--keep <k>] [--lines <n>] [--timeout <s>] [--stdin <file>] [--] <command> [args...]
//   node run-log.mjs status [--name <n>] [--stall <s>]
//   node run-log.mjs clean
//
// Success: PASS <name> <duration> <log path>
// Failure: FAIL <name> exit <code> <duration> <log path>
//           then the last <n> lines of output. <n> defaults to 20.
//           --lines 0 prints the FAIL line only.
// Timeout: TIMEOUT <name> after <duration> <log path>, then the last lines; exit 124.
//
// While a command runs, <log>.status.json beside the log holds pid (the runner), childPid (the
// command), startedAt and lastOutputAt, and on exit exitCode and endedAt. `status` reads the
// newest one per name and prints RUNNING, STALLED, ORPHANED (the runner is gone but the command
// still runs), or the run's PASS, FAIL or TIMEOUT line. `clean` deletes the logs and status
// files of every run that has ended; a run whose command still runs has not ended. To run a
// program named status or clean, put `--` before it.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const TIMEOUT_EXIT = 124;
const STATUS_SUFFIX = '.status.json';
const STATUS_WRITE_MS = 5000;
const DEFAULT_STALL_SECONDS = 300;

const REFUSAL = 'Refused: the runner does not run git or gh. Run a read-only git or gh command directly. Print every other git or gh command for the author, as Non-negotiable in AGENTS.md says.';

function exitFromSignal(signal) {
  const number = constants.signals[signal];
  return number ? 128 + number : 1;
}

function failStart(message) {
  writeSync(2, `${message}\n`);
  process.exit(1);
}

function requireDigits(raw, flag) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) failStart(`${flag} needs a whole number`);
  return Number(raw);
}

function parseArgs(argv) {
  let name;
  let stdin;
  let tee = false;
  let keep = 5;
  let lineCount = 20;
  let timeout = 0;
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      i += 1;
      break;
    }
    if (arg === '--tee') {
      tee = true;
    } else if (arg === '--stdin') {
      stdin = argv[++i];
      if (!stdin || stdin.startsWith('--')) failStart('missing value for --stdin');
    } else if (arg === '--name') {
      name = argv[++i];
      if (name === undefined) failStart('missing value for --name');
    } else if (arg === '--keep') {
      keep = requireDigits(argv[++i], '--keep');
      if (keep < 1) keep = 1;
    } else if (arg === '--lines') {
      lineCount = requireDigits(argv[++i], '--lines');
    } else if (arg === '--timeout') {
      timeout = requireDigits(argv[++i], '--timeout');
      if (timeout < 1) failStart('--timeout needs a whole number of seconds above 0');
      if (timeout > 2147483) failStart('--timeout is at most 2147483 seconds');
    } else if (arg.startsWith('-')) {
      failStart(`unknown argument ${arg}`);
    } else {
      break;
    }
  }
  const cmd = argv.slice(i);
  if (cmd.length === 0 || !cmd[0]) failStart('missing command');
  if (!name) name = defaultName(cmd);
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    failStart('invalid --name');
  }
  return { name, tee, keep, lineCount, timeout, stdin, cmd };
}

function defaultName(cmd) {
  const program = basename(cmd[0]);
  const args = [];
  for (const part of cmd.slice(1)) {
    if (!part || part.startsWith('-')) continue;
    args.push(part);
    if (args.length === 2) break;
  }
  const cleaned = [program, ...args].join('-').replace(/[^A-Za-z0-9._-]+/g, '') || 'run';
  if (cleaned.length <= 60) return cleaned;
  const hash = createHash('sha256').update(cleaned).digest('hex').slice(0, 8);
  return `${cleaned.slice(0, 51)}-${hash}`;
}

function repoBase() {
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const top = git.status === 0 ? git.stdout.trim() : '';
  return basename(top || process.cwd());
}

function logFolder() {
  if (process.env.RUN_LOG_DIR) return process.env.RUN_LOG_DIR;
  const root = process.env.TMPDIR || tmpdir();
  return join(root, `${repoBase()}-runs`);
}

function stamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return [
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`,
    pad(date.getUTCMilliseconds(), 3),
  ].join('-');
}

function createLog(dir, name) {
  let time = Date.now();
  for (;;) {
    const file = `${name}-${stamp(new Date(time))}.log`;
    try {
      const path = join(dir, file);
      const fd = openSync(path, 'wx', 0o600);
      chmodSync(path, 0o600);
      return { file, path, fd };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      time += 1;
    }
  }
}

function showCommand(cmd) {
  return cmd.map((arg) => (/[\s"]/.test(arg) ? `'${arg.replaceAll("'", "'\\''")}'` : arg)).join(' ');
}

function visible(line) {
  const trimmed = line.replace(/\r+$/, '');
  const cr = trimmed.lastIndexOf('\r');
  const tail = cr === -1 ? trimmed : trimmed.slice(cr + 1);
  const plain = tail.replace(
    /\u001b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\][\s\S]*?(?:\u0007|\u001b\\)|[@-_])/g,
    '',
  );
  return plain.length > 300 ? plain.slice(0, 300) : plain;
}

function tailLines(rawLines, count) {
  if (count === 0) return [];
  const lines = rawLines.map(visible);
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(Math.max(0, end - count), end);
}

function stampKey(file) {
  const match = file.match(/(\d{8})-(\d{6})-(\d{3})\.log$/);
  return match ? `${match[1]}${match[2]}${match[3]}` : file;
}

function hasExitMarker(dir, file) {
  const fd = openSync(join(dir, file), 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const len = Math.min(512, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString('utf8');
    return /(?:^|\n)exit: \d+ duration: \d+ms end: [^\n]*\n$/.test(text);
  } finally {
    closeSync(fd);
  }
}

// A status record decides when there is one, because a command can print a line that looks
// like the exit marker. A missing or foreign status file falls back to the marker, as in
// readStatuses, so prune and clean agree.
function logHasEnded(dir, file) {
  let status = null;
  try {
    status = JSON.parse(readFileSync(join(dir, `${file}${STATUS_SUFFIX}`), 'utf8'));
  } catch {
    // No usable status record.
  }
  if (typeof status?.name !== 'string') return hasExitMarker(dir, file);
  return hasEnded(status);
}

function prune(dir, name, keep, currentFile) {
  try {
    const keepN = Math.max(1, keep);
    const re = new RegExp(
      `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{8}-\\d{6}-\\d{3}\\.log$`,
    );
    const logs = readdirSync(dir).filter((file) => re.test(file));
    const finished = [];
    for (const file of logs) {
      if (file === currentFile) continue;
      try {
        if (logHasEnded(dir, file)) finished.push(file);
      } catch {
        // Unreadable logs stay. A run in progress has no exit marker.
      }
    }
    finished.sort((a, b) => stampKey(a).localeCompare(stampKey(b)));
    const slots = logs.includes(currentFile) ? keepN - 1 : keepN;
    const remove = finished.slice(0, Math.max(0, finished.length - Math.max(0, slots)));
    for (const old of remove) {
      try {
        rmSync(join(dir, old), { force: true });
        rmSync(join(dir, `${old}${STATUS_SUFFIX}`), { force: true });
      } catch {
        // A locked log is left in place.
      }
    }
  } catch {
    // Pruning never hides the command's result.
  }
}

function pointLatest(dir, name, file) {
  const latest = join(dir, `${name}-latest.log`);
  try {
    if (lstatSync(latest).isDirectory()) return 'none';
  } catch {
    // Nothing is there yet.
  }
  try {
    rmSync(latest, { force: true });
    symlinkSync(file, latest);
    return 'link';
  } catch {
    rmSync(latest, { force: true });
    return 'copy';
  }
}

function refusedVcs(cmd) {
  const program = basename(cmd[0]).toLowerCase();
  return program === 'git' || program === 'gh';
}

const STAMPED_LOG = /-\d{8}-\d{6}-\d{3}\.log$/;

function within(ms) {
  if (!Number.isFinite(ms)) return 'an unknown time';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * What a run is doing at `now` (milliseconds), from its status file. `status.alive === false`
 * means the runner's process is gone. Pure, so tests pass fixed times instead of waiting.
 */
export function runState(status, now, stallSeconds = DEFAULT_STALL_SECONDS) {
  const startedAt = Date.parse(status.startedAt);
  if (Number.isInteger(status.exitCode)) {
    const durationMs = Number.isFinite(status.durationMs)
      ? status.durationMs
      : Date.parse(status.endedAt) - startedAt;
    let state = status.exitCode === 0 ? 'PASS' : 'FAIL';
    if (status.timedOut) state = 'TIMEOUT';
    return { state, exitCode: status.exitCode, durationMs };
  }
  const elapsedMs = now - startedAt;
  const sinceOutputMs = now - Date.parse(status.lastOutputAt ?? status.startedAt);
  const quiet = !Number.isFinite(sinceOutputMs) || sinceOutputMs > stallSeconds * 1000;
  if (status.pid && status.alive === false && status.childAlive === true) {
    return { state: 'ORPHANED', elapsedMs, sinceOutputMs };
  }
  if (!status.pid || status.alive === false || quiet) {
    return { state: 'STALLED', elapsedMs, sinceOutputMs };
  }
  return { state: 'RUNNING', elapsedMs, sinceOutputMs };
}

/** The one line a run prints, or `status` prints for it. */
export function stateLine(status, result) {
  const where = status.log ? ` ${status.log}` : '';
  const duration = `${result.durationMs}ms`;
  switch (result.state) {
    case 'PASS':
      return `PASS ${status.name} ${duration}${where}`;
    case 'FAIL':
      return `FAIL ${status.name} exit ${result.exitCode} ${duration}${where}`;
    case 'TIMEOUT':
      return `TIMEOUT ${status.name} after ${duration}${where}`;
    case 'ORPHANED':
      return `ORPHANED ${status.name} command ${status.childPid} still running, runner gone${where}`;
    case 'RUNNING':
      return `RUNNING ${status.name} ${within(result.elapsedMs)}, last output ${within(result.sinceOutputMs)} ago${where}`;
    default:
      return `STALLED ${status.name} no output for ${within(result.sinceOutputMs)}${where}`;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function hasEnded(status) {
  return Number.isInteger(status.exitCode) || (!processAlive(status.pid) && !processAlive(status.childPid));
}

function readStatuses(dir) {
  let files;
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const file of files) {
    if (!file.endsWith(STATUS_SUFFIX)) continue;
    const logFile = file.slice(0, -STATUS_SUFFIX.length);
    if (!STAMPED_LOG.test(logFile)) continue;
    try {
      const status = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (typeof status?.name !== 'string') continue;
      found.push({ ...status, logFile, log: join(dir, logFile) });
    } catch {
      // A half-written or foreign file is skipped.
    }
  }
  return found;
}

function statusCommand(argv) {
  let only;
  let stall = DEFAULT_STALL_SECONDS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--name') {
      only = argv[++i];
      if (only === undefined) failStart('missing value for --name');
    } else if (arg === '--stall') {
      stall = requireDigits(argv[++i], '--stall');
    } else {
      failStart(`unknown argument ${arg}`);
    }
  }
  const dir = logFolder();
  const newest = new Map();
  for (const status of readStatuses(dir)) {
    if (only !== undefined && status.name !== only) continue;
    const seen = newest.get(status.name);
    if (!seen || stampKey(status.logFile) > stampKey(seen.logFile)) newest.set(status.name, status);
  }
  if (newest.size === 0) {
    writeSync(1, only === undefined ? `No runs in ${dir}\n` : `No runs named ${only} in ${dir}\n`);
    return 0;
  }
  const now = Date.now();
  const shown = [...newest.keys()].sort().map((runName) => {
    const status = newest.get(runName);
    const checked = Number.isInteger(status.exitCode)
      ? status
      : { ...status, alive: processAlive(status.pid), childAlive: processAlive(status.childPid) };
    return stateLine(checked, runState(checked, now, stall));
  });
  writeSync(1, `${shown.join('\n')}\n`);
  return 0;
}

function cleanCommand(argv) {
  if (argv.length > 0) failStart(`unknown argument ${argv[0]}`);
  const dir = logFolder();
  let files;
  try {
    files = readdirSync(dir);
  } catch {
    files = [];
  }
  const statuses = new Map(readStatuses(dir).map((status) => [status.logFile, status]));
  let deleted = 0;
  for (const file of files) {
    if (!STAMPED_LOG.test(file)) continue;
    const status = statuses.get(file);
    let ended = false;
    if (status) {
      ended = hasEnded(status);
    } else {
      try {
        ended = lstatSync(join(dir, file)).isFile() && hasExitMarker(dir, file);
      } catch {
        // An unreadable log stays.
      }
    }
    if (!ended) continue;
    try {
      rmSync(join(dir, file), { force: true });
      rmSync(join(dir, `${file}${STATUS_SUFFIX}`), { force: true });
      deleted += 1;
    } catch {
      // A locked log is left in place.
    }
  }
  for (const [logFile, status] of statuses) {
    if (!existsSync(join(dir, logFile)) && hasEnded(status)) {
      rmSync(join(dir, `${logFile}${STATUS_SUFFIX}`), { force: true });
    }
  }
  let left = [];
  try {
    left = readdirSync(dir);
  } catch {
    // Nothing is left to tidy.
  }
  for (const file of left) {
    if (!file.endsWith('-latest.log')) continue;
    const prefix = `${file.slice(0, -'latest.log'.length)}`;
    const stillHasLog = left.some((other) => other.startsWith(prefix) && STAMPED_LOG.test(other)
      && /^\d{8}-\d{6}-\d{3}\.log$/.test(other.slice(prefix.length)));
    if (stillHasLog) continue;
    try {
      if (!lstatSync(join(dir, file)).isDirectory()) rmSync(join(dir, file), { force: true });
    } catch {
      // A pointer that cannot be read or removed is left in place.
    }
  }
  writeSync(1, `Deleted ${deleted} ended run${deleted === 1 ? '' : 's'} from ${dir}\n`);
  return 0;
}

function openLogs(logName) {
  const preferred = logFolder();
  const fallback = join(tmpdir(), `${repoBase()}-runs`);
  const dirs = preferred === fallback ? [preferred] : [preferred, fallback];
  for (const folder of dirs) {
    try {
      const existed = existsSync(folder);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!existed) chmodSync(folder, 0o700);
      const created = createLog(folder, logName);
      const link = pointLatest(folder, logName, created.file);
      return { dir: folder, linkMode: link, ...created, warning: null };
    } catch {
      // Try the next folder. The command still runs if both fail.
    }
  }
  return {
    dir: null, file: null, path: null, fd: null, linkMode: null,
    warning: 'warning: could not write a log; running the command with no log',
  };
}

function openInput(path) {
  let fd;
  try {
    // A named pipe can block on open before we can check its type.
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    return fd;
  } catch (err) {
    if (fd !== undefined) closeSync(fd);
    failStart(`--stdin needs a readable regular file: ${path} (${err.message})`);
  }
}

function runCommand({ name, tee, keep, lineCount, timeout, stdin, cmd }) {
  if (refusedVcs(cmd)) {
    writeSync(1, `${REFUSAL}\n`);
    process.exit(2);
  }

  const input = stdin === undefined ? 'ignore' : openInput(stdin);
  const started = Date.now();
  const { dir, file, path: logPath, fd, linkMode, warning } = openLogs(name);
  if (warning) writeSync(2, `${warning}\n`);
  if (fd !== null) {
    writeSync(fd, `command: ${showCommand(cmd)}\nfolder: ${dir}\nstart: ${new Date(started).toISOString()}\n`);
  }

  const statusPath = logPath ? `${logPath}${STATUS_SUFFIX}` : null;
  const status = {
    name,
    log: logPath,
    command: showCommand(cmd),
    pid: process.pid,
    startedAt: new Date(started).toISOString(),
    lastOutputAt: new Date(started).toISOString(),
  };
  let lastStatusWrite = 0;
  let statusTimer = null;

  function writeStatus() {
    if (!statusPath) return;
    clearTimeout(statusTimer);
    statusTimer = null;
    lastStatusWrite = Date.now();
    try {
      const pending = `${statusPath}.tmp`;
      writeFileSync(pending, `${JSON.stringify(status)}\n`, { mode: 0o600 });
      renameSync(pending, statusPath);
    } catch {
      // The status file never hides the command's result.
    }
  }

  function noteOutput() {
    status.lastOutputAt = new Date().toISOString();
    const wait = lastStatusWrite + STATUS_WRITE_MS - Date.now();
    if (wait <= 0) {
      writeStatus();
    } else if (!statusTimer) {
      statusTimer = setTimeout(writeStatus, wait);
      statusTimer.unref();
    }
  }

  const lines = [];
  let partial = '';
  const decoder = new StringDecoder('utf8');
  let settled = false;
  let stopping = false;
  let timedOut = false;
  let child;

  function take(buf, destFd) {
    if (settled) return;
    if (fd !== null) writeSync(fd, buf);
    if (tee) writeSync(destFd, buf);
    partial += decoder.write(buf);
    const parts = partial.split(/\r*\n/);
    partial = parts.pop() ?? '';
    for (const line of parts) lines.push(line);
    noteOutput();
  }

  function finish(code, signal) {
    if (settled) return;
    settled = true;
    const rest = decoder.end();
    if (rest) partial += rest;
    if (partial.length) {
      lines.push(partial);
      if (fd !== null) writeSync(fd, '\n');
    }
    partial = '';
    const ended = Date.now();
    const duration = `${ended - started}ms`;
    let exitCode = signal ? exitFromSignal(signal) : code;
    if (timedOut) exitCode = TIMEOUT_EXIT;
    if (fd !== null) {
      if (timedOut) writeSync(fd, `timeout: stopped after the ${timeout}s limit\n`);
      writeSync(fd, `exit: ${exitCode} duration: ${duration} end: ${new Date(ended).toISOString()}\n`);
      closeSync(fd);
      if (linkMode === 'copy') {
        const latest = join(dir, `${name}-latest.log`);
        rmSync(latest, { force: true });
        copyFileSync(logPath, latest);
      }
    }
    status.exitCode = exitCode;
    status.endedAt = new Date(ended).toISOString();
    status.durationMs = ended - started;
    if (timedOut) status.timedOut = true;
    writeStatus();
    if (fd !== null) prune(dir, name, keep, file);
    const line = stateLine(status, runState(status, ended));
    const shown = exitCode === 0 ? [line] : [line, ...tailLines(lines, lineCount)];
    writeSync(1, `${shown.join('\n')}\n`);
    process.exit(exitCode);
  }

  function signalGroup(signal) {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // The command has already gone.
      }
    }
  }

  function stop(signal) {
    if (stopping || settled) return;
    stopping = true;
    signalGroup(signal);
    let giveUp;
    const done = () => {
      clearTimeout(killLater);
      clearTimeout(giveUp);
      finish(1, signal);
    };
    // A process that left the group can keep the output pipes open, so `close` may never
    // come. One second after SIGKILL, stop reading and report anyway.
    const killLater = setTimeout(() => {
      signalGroup('SIGKILL');
      giveUp = setTimeout(() => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        done();
      }, 1000);
    }, 5000);
    if (!child || child.exitCode !== null || child.signalCode !== null) done();
    else child.once('close', done);
  }

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  try {
    child = spawn(cmd[0], cmd.slice(1), { stdio: [input, 'pipe', 'pipe'], detached: true });
  } finally {
    if (input !== 'ignore') closeSync(input);
  }
  status.childPid = child.pid;
  writeStatus();
  if (timeout) {
    setTimeout(() => {
      if (stopping || settled) return;
      timedOut = true;
      stop('SIGTERM');
    }, timeout * 1000);
  }
  child.on('error', (err) => {
    take(Buffer.from(`${err.message}\n`), 2);
    finish(1, null);
  });
  child.stdout.on('data', (buf) => take(buf, 1));
  child.stderr.on('data', (buf) => take(buf, 2));
  child.on('close', (code, signal) => {
    if (stopping) return;
    finish(signal ? 1 : (code ?? 1), signal);
  });
}

function main(argv) {
  if (argv[0] === 'status') process.exit(statusCommand(argv.slice(1)));
  if (argv[0] === 'clean') process.exit(cleanCommand(argv.slice(1)));
  runCommand(parseArgs(argv));
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) main(process.argv.slice(2));

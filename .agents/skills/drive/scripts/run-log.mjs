#!/usr/bin/env node
// Run a command, keep the full output in a log, and print one line.
//
//   node run-log.mjs [--name <n>] [--tee] [--keep <k>] [--lines <n>] [--] <command> [args...]
//
// Success: PASS <name> <duration> <log path>
// Failure: FAIL <name> exit <code> <duration> <log path>
//           then the last <n> lines of output. <n> defaults to 20.
//           --lines 0 prints the FAIL line only.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  symlinkSync,
  writeSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const REFUSAL = 'Refused: the runner does not run git or gh, apart from gh run view <number> --log-failed. Run a read-only git or gh command directly. Print a command that writes to a remote or a service, with one line on what it does, and run it only on the author\'s yes.';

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
  let tee = false;
  let keep = 5;
  let lineCount = 20;
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      i += 1;
      break;
    }
    if (arg === '--tee') {
      tee = true;
    } else if (arg === '--name') {
      name = argv[++i];
      if (name === undefined) failStart('missing value for --name');
    } else if (arg === '--keep') {
      keep = requireDigits(argv[++i], '--keep');
      if (keep < 1) keep = 1;
    } else if (arg === '--lines') {
      lineCount = requireDigits(argv[++i], '--lines');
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
  return { name, tee, keep, lineCount, cmd };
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
        if (hasExitMarker(dir, file)) finished.push(file);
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
    rmSync(latest, { force: true });
    symlinkSync(file, latest);
    return 'link';
  } catch {
    rmSync(latest, { force: true });
    return 'copy';
  }
}

function isLogFailed(cmd) {
  return basename(cmd[0]).toLowerCase() === 'gh'
    && cmd.length === 5
    && cmd[1] === 'run'
    && cmd[2] === 'view'
    && /^[0-9]+$/.test(cmd[3])
    && cmd[4] === '--log-failed';
}

function refusedVcs(cmd) {
  const program = basename(cmd[0]).toLowerCase();
  if (program !== 'git' && program !== 'gh') return false;
  return !isLogFailed(cmd);
}

const { name, tee, keep, lineCount, cmd } = parseArgs(process.argv.slice(2));
if (refusedVcs(cmd)) {
  writeSync(1, `${REFUSAL}\n`);
  process.exit(2);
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

const started = Date.now();
const { dir, file, path: logPath, fd, linkMode, warning } = openLogs(name);
if (warning) writeSync(2, `${warning}\n`);
if (fd !== null) {
  writeSync(fd, `command: ${showCommand(cmd)}\nfolder: ${dir}\nstart: ${new Date(started).toISOString()}\n`);
}

const lines = [];
let partial = '';
const decoder = new StringDecoder('utf8');
let settled = false;
let child;

function take(buf, destFd) {
  if (settled) return;
  if (fd !== null) writeSync(fd, buf);
  if (tee) writeSync(destFd, buf);
  partial += decoder.write(buf);
  const parts = partial.split(/\r*\n/);
  partial = parts.pop() ?? '';
  for (const line of parts) lines.push(line);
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
  const exitCode = signal ? exitFromSignal(signal) : code;
  const exitLabel = String(exitCode);
  if (fd !== null) {
    writeSync(
      fd,
      `exit: ${exitLabel} duration: ${duration} end: ${new Date(ended).toISOString()}\n`,
    );
    closeSync(fd);
    if (linkMode === 'copy') {
      const latest = join(dir, `${name}-latest.log`);
      rmSync(latest, { force: true });
      copyFileSync(logPath, latest);
    }
    prune(dir, name, keep, file);
  }
  const where = logPath ? ` ${logPath}` : '';
  if (exitCode === 0) {
    writeSync(1, `PASS ${name} ${duration}${where}\n`);
  } else {
    const shown = [`FAIL ${name} exit ${exitLabel} ${duration}${where}`, ...tailLines(lines, lineCount)];
    writeSync(1, `${shown.join('\n')}\n`);
  }
  process.exit(exitCode);
}

let stopping = false;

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
  const killLater = setTimeout(() => signalGroup('SIGKILL'), 5000);
  const done = () => {
    clearTimeout(killLater);
    finish(1, signal);
  };
  if (!child || child.exitCode !== null || child.signalCode !== null) done();
  else child.once('close', done);
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));

child = spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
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

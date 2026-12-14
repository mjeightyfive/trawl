// Runs one shell command in its own process group, so that a time limit stops every process the
// command started, not only the shell. The preflight probe runs the gate through it.
// Usage: node run-in-own-group.mjs <time limit in ms> <command>
// Exits with the command's exit code. When the command was killed, it prints "killed by <signal>"
// and dies by the same signal, or exits 128 + n for the signals in EXITS_INSTEAD.
// When the time limit stopped the command, it exits 124 with TIMED_OUT as the last stderr line.
// The command's process group is always stopped when the command ends. A process that left the
// group on purpose, such as one started with job control or setsid, is not stopped.
// A watcher in a third process group stops the command's group if the probe or this runner dies
// first, even by SIGKILL, which no handler can catch.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TIMED_OUT = 'run-in-own-group: stopped at the time limit';
const GRACE_MS = 5_000;
// How long the runner waits for its last stderr line to be written, before it ends anyway.
const LAST_LINE_MS = 2_000;
const WATCH_EVERY_MS = 1_000;
const STOP_SIGNALS = ['SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU'];
// Signals the runner names and then exits 128 + n for, instead of dying by them. Node ignores
// SIGPIPE and starts its debugger on SIGUSR1, so neither would end the runner. The others write a
// crash report for the runner, which on macOS can show a pop-up. Each number has one name here, so
// SIGIOT, another name for SIGABRT that Node never reports, is left out.
export const EXITS_INSTEAD = ['SIGPIPE', 'SIGUSR1', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGEMT', 'SIGFPE', 'SIGBUS', 'SIGSEGV', 'SIGSYS'];

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const stopGroup = (groupId, signal) => {
  try {
    process.kill(-groupId, signal);
  } catch {
    // The group has already ended.
  }
};

/** Stops the group as soon as any watched process is gone, and ends once the group is gone. */
function watch([groupId, ...watched]) {
  const group = Number(groupId);
  const pids = watched.map(Number);
  setInterval(() => {
    if (!alive(-group)) process.exit(0);
    if (pids.some((pid) => !alive(pid))) {
      stopGroup(group, 'SIGKILL');
      process.exit(0);
    }
  }, WATCH_EVERY_MS);
}

/** Ends this runner the way the command ended, and never with exit 0 for a killed command. */
function endBySignal(signal) {
  process.removeAllListeners(signal);
  const exitCode = 128 + (constants.signals[signal] ?? 0);
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    if (EXITS_INSTEAD.includes(signal) || STOP_SIGNALS.includes(signal)) process.exit(exitCode);
    process.kill(process.pid, signal);
    setTimeout(() => process.exit(exitCode), 100);
  };
  // The line starts on a line of its own, after any output that had no line end. macOS writes to a
  // pipe asynchronously and exit drops what is still queued, so this runner ends once the line is
  // written, or after LAST_LINE_MS when nothing reads it.
  process.stderr.write(`\nkilled by ${signal}\n`, end);
  setTimeout(end, LAST_LINE_MS);
}

const MAX_TIMER_MS = 2 ** 31 - 1;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Calls back after ms, also past the 24.8 days that one setTimeout can wait. */
function after(ms, callback) {
  let timer;
  const arm = (left) => {
    timer = setTimeout(() => (left > MAX_TIMER_MS ? arm(left - MAX_TIMER_MS) : callback()), Math.min(left, MAX_TIMER_MS));
  };
  arm(ms);
  return () => clearTimeout(timer);
}

/** Resolves once the group is gone, or after GRACE_MS, checking at once and then every 100 ms. */
async function groupGone(groupId) {
  const deadline = Date.now() + GRACE_MS;
  while (alive(-groupId) && Date.now() < deadline) await wait(100);
}

function run([limit, command]) {
  const limitMs = Number(limit);
  if (!command || !Number.isFinite(limitMs) || limitMs <= 0) {
    process.stderr.write('usage: node run-in-own-group.mjs <time limit in ms> <command>\n');
    process.exit(2);
  }
  const parentAtStart = process.ppid;
  // A shell leads the group and runs the command in a second shell, so that a command killed by a
  // signal Node has no name for, such as SIGEMT, still ends with a non-zero code (128 + n). The
  // trap covers the leading shell itself; a trap with a command is reset in the second shell.
  // The command has no terminal, so it cannot stop and wait for typed input.
  const child = spawn('/bin/sh', ['-c', 'trap "exit 135" EMT; /bin/sh -c "$1"; exit $?', 'sh', command], { detached: true, stdio: ['inherit', 'pipe', 'pipe'] });
  // Output passes through this runner, so the probe sees its end when this runner ends, even if a
  // process that left the group still holds the command's copy of it.
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  const outputClosed = Promise.all([child.stdout, child.stderr].map((stream) => new Promise((done) => stream.once('close', done))));
  if (child.pid) {
    const watcher = spawn(process.execPath, [fileURLToPath(import.meta.url), '--watch', String(child.pid), String(parentAtStart), String(process.pid)], { detached: true, stdio: 'ignore' });
    // Without a watcher the checks below still cover the common cases, so a failed start is ignored.
    watcher.on('error', () => {});
    watcher.unref();
  }
  // A dead probe that its own parent has not yet reaped still answers kill(pid, 0), so the
  // watcher would think it alive. A new parent for this runner is the sign that it has died.
  setInterval(() => {
    if (process.ppid !== parentAtStart) stopGroup(child.pid, 'SIGKILL');
  }, WATCH_EVERY_MS).unref();

  let timedOut = false;
  const cancelTimer = after(limitMs, () => {
    timedOut = true;
    stopGroup(child.pid, 'SIGTERM');
    setTimeout(() => stopGroup(child.pid, 'SIGKILL'), GRACE_MS).unref();
  });

  // When the probe itself is stopped, the command's group gets the same grace to clean up, and
  // then goes with it.
  let stopping = false;
  const stoppedFromOutside = async (signal) => {
    if (stopping) return;
    stopping = true;
    stopGroup(child.pid, 'SIGTERM');
    await groupGone(child.pid);
    stopGroup(child.pid, 'SIGKILL');
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stoppedFromOutside);

  child.on('error', (error) => {
    cancelTimer();
    process.stderr.write(`${error.message}\n`);
    process.exit(127);
  });

  const finish = async (code, signal) => {
    // Pass on what the command printed before ending: macOS writes to a pipe asynchronously.
    await Promise.race([outputClosed, wait(500)]);
    await new Promise((done) => process.stdout.write('', done));
    if (timedOut) {
      process.stderr.write(`\n${TIMED_OUT}\n`, () => process.exit(124));
      return;
    }
    // The leading shell turns a killed command into 128 + n; name the signal when it has a name.
    // A stop signal never ends a command, so the code of one is a plain exit code, and sending one
    // to this runner would stop it, not end it.
    const named = code > 128 ? Object.keys(constants.signals).find((name) => constants.signals[name] === code - 128) : null;
    const killedBy = signal ?? (STOP_SIGNALS.includes(named) ? null : named);
    if (killedBy) return endBySignal(killedBy);
    process.exit(code ?? 1);
  };
  child.on('exit', async (code, signal) => {
    cancelTimer();
    if (stopping) return;
    if (timedOut) {
      stopGroup(child.pid, 'SIGKILL');
      return finish(code, signal);
    }
    // Anything the command left running in the background is stopped with it. It gets the same
    // grace as a timed-out command to clean up, and this runner stays alive meanwhile, so the
    // watcher does not cut the grace short.
    stopGroup(child.pid, 'SIGTERM');
    await groupGone(child.pid);
    stopGroup(child.pid, 'SIGKILL');
    finish(code, signal);
  });
}

/** True when this file was started as a script, also through a symlinked skill folder. */
function startedAsScript() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  const args = process.argv.slice(2);
  if (args[0] === '--watch') watch(args.slice(1));
  else run(args);
} else if (process.argv[1] && basename(process.argv[1]) === 'run-in-own-group.mjs') {
  // Never exit 0 without running the command: the probe would read that as a pass.
  process.stderr.write('run-in-own-group: could not tell that it was started as a script\n');
  process.exit(70);
}

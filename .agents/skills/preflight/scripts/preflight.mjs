// Checks that a task's tools, connections, permissions and budget are in place before it starts.
// It reads a needs file (JSON) that lists what the task needs, runs one check per need from the
// process that runs this script, and prints one line per check: PASS, WARN, FAIL or SKIP, with
// the exact fix under each failure. Checks that may raise an OS permission prompt run first and
// are marked [present]: run those while a person is at the machine.
//
// It never reads a secret's value: a secret file is checked by its mode, a variable by whether
// it is set. It runs the commands the needs file names (gate, usage, tool commands), so review a
// needs file as you would a script.
//
//   node preflight.mjs <needs.json> [--mode attended|unattended] [--list] [--usage-used <percent>]
//
// Exit codes: 0 nothing blocks, 1 at least one check failed, 2 the needs file or arguments are wrong.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync, statfsSync } from 'node:fs';
import { constants as osConstants, homedir, platform, userInfo } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXITS_INSTEAD, TIMED_OUT } from './run-in-own-group.mjs';

const RUN_IN_OWN_GROUP = join(dirname(fileURLToPath(import.meta.url)), 'run-in-own-group.mjs');
// The model picker and its table belong to the scope skill, installed beside this one.
const PICKER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scope', 'scripts', 'pick-model.mjs');

const USAGE = 'usage: node preflight.mjs <needs.json> [--mode attended|unattended] [--list] [--usage-used <percent>]';
const KEYS = ['tools', 'ssh', 'urls', 'volumes', 'secrets', 'disk', 'files', 'git', 'gate', 'usage', 'run', 'sleep', 'model', 'steps'];
const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5'];
const MAC = platform() === 'darwin';
const GUARDED_HOME_FOLDERS = ['Desktop', 'Documents', 'Downloads', 'Library/Mobile Documents'];

// ---------- small helpers ----------

const home = (p) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
const list = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const lastLine = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';

function exec(command, args, { timeout = 30_000, cwd, shell = false, killSignal = 'SIGTERM' } = {}) {
  // spawnSync takes only whole milliseconds; a limit such as 8.2 minutes is not one.
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: Math.ceil(timeout), killSignal, cwd, shell, maxBuffer: 64 * 1024 * 1024 });
  // Only a real timeout sets ETIMEDOUT: a command that kills itself with SIGTERM did not time out.
  const timedOut = r.error?.code === 'ETIMEDOUT';
  return { status: r.status, signal: r.signal, killed: killedBy(r), limitSeconds: Math.round(timeout / 1000), stdout: r.stdout ?? '', stderr: r.stderr ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}`, missing: r.error?.code === 'ENOENT', timedOut, error: r.error?.code };
}

/** Why a command ended without an exit code, or null. Node also stops one that prints too much. */
function killedBy(r) {
  // Node stops a command at its time limit with SIGTERM; callers report that through timedOut.
  if (r.error?.code === 'ETIMEDOUT') return null;
  if (r.error?.code === 'ENOBUFS') return 'printed more than 64 MiB';
  if (r.status === null && r.signal) return `killed by ${r.signal}`;
  return null;
}

/** How a command that did not exit 0 ended: out of time, killed, its last output line, or its exit code. */
function endedHow(r, output, label = 'exit') {
  if (r.timedOut) return `still running after ${r.limitSeconds} s`;
  return r.killed ?? (lastLine(output) || `${label} ${r.status}`);
}

function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      if (statSync(join(dir, name)).isFile()) return join(dir, name);
    } catch {
      // not in this folder
    }
  }
  return null;
}

function versionOf(text) {
  return text.match(/\d+(?:\.\d+)+/)?.[0] ?? text.match(/\d+/)?.[0] ?? null;
}

function versionAtLeast(found, min) {
  const a = found.split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function isLanHost(host) {
  const h = String(host).toLowerCase().replace(/^.*@/, '');
  if (h.endsWith('.local')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function isGuardedPath(path) {
  if (path.startsWith('/Volumes/')) return true;
  return GUARDED_HOME_FOLDERS.some((f) => path === join(homedir(), f) || path.startsWith(join(homedir(), f) + '/'));
}

/** The user and the app at the top of this process's parent chain. */
function context() {
  const chain = [];
  let app = null;
  let pid = process.ppid;
  for (let i = 0; i < 40 && pid > 1; i++) {
    const r = exec('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { timeout: 5000 });
    const m = r.out.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) break;
    chain.push(basename(m[2]));
    const appName = m[2].match(/\/([^/]+)\.app\//)?.[1];
    if (appName) app = appName;
    pid = Number(m[1]);
  }
  return { user: userInfo().username, app, chain };
}

// ---------- fix texts ----------
// Each names the exact step. The macOS steps are explained in references/macos.md.

function localNetworkFix(ctx, host) {
  if (!MAC) return `check that ${host} is on and on this network`;
  const app = ctx.app ?? 'the app that started this run';
  return `macOS Local Network access may be off for ${app}: turn it on in System Settings > Privacy & Security > Local Network, then restart ${app}. Or start the task from Terminal. If Terminal fails too, ${host} is off or on another network`;
}

function folderPrivacyFix(ctx, path) {
  const app = ctx.app ?? 'the app that started this run';
  if (!MAC) return `give this user read access to ${path}`;
  const pane = path.startsWith('/Volumes/') ? 'Network Volumes (or Removable Volumes)' : `${basename(path) || path} Folder`;
  return `macOS blocks ${app} from ${path}: allow it in System Settings > Privacy & Security > Files and Folders > ${app} > ${pane}, or give ${app} Full Disk Access, then restart ${app}. Or start the task from Terminal`;
}

function sshFix(ctx, host, out) {
  if (/No route to host|Host is down|Network is unreachable/i.test(out)) return localNetworkFix(ctx, host);
  if (/Could not resolve hostname/i.test(out)) return `the name ${host} does not resolve: add a Host entry to ~/.ssh/config or fix DNS`;
  if (/Host key verification failed/i.test(out)) return `accept the host key once from Terminal: ssh ${host} true`;
  if (/Permission denied/i.test(out)) return `load the key into the SSH agent in this context (ssh-add), or add this machine's public key to ${host}`;
  if (/timed out/i.test(out)) return `${host} did not answer in 5 s: wake it, and check it is on this network`;
  return `run ssh ${host} true from Terminal to see the cause`;
}

// ---------- checks ----------
// Each returns { status: 'pass'|'warn'|'fail'|'skip', detail, fix }.

const pass = (detail) => ({ status: 'pass', detail });
const warn = (detail, fix) => ({ status: 'warn', detail, fix });
const fail = (detail, fix) => ({ status: 'fail', detail, fix });
const skip = (detail) => ({ status: 'skip', detail });

function sshHost(host, state, ctx) {
  const r = exec('ssh', [...SSH_OPTIONS, host, 'true'], { timeout: 20_000 });
  if (r.missing) return fail('ssh is not installed', 'install an SSH client');
  state.hosts.set(host, r.status === 0);
  if (r.status === 0) return pass('reachable with BatchMode');
  const why = r.timedOut ? 'no answer in 20 s' : endedHow(r, r.out);
  return fail(why, sshFix(ctx, host, r.out));
}

function onHost(host, state, remoteCommand) {
  if (state.hosts.get(host) === false) return { skipped: true };
  const r = exec('ssh', [...SSH_OPTIONS, host, remoteCommand], { timeout: 30_000 });
  if (r.status === 255) state.hosts.set(host, false);
  return r;
}

function tool(entry, state, ctx) {
  const name = entry.name;
  const install = entry.install ? `install it before the task: ${entry.install}` : `install ${name} before the task, from a context that can download: a run may not be able to`;
  if (entry.command) {
    const argv = list(entry.command);
    const r = exec(argv[0], argv.slice(1), { timeout: 60_000 });
    if (r.status === 0) return pass(lastLine(r.out) || 'command exits 0');
    return fail(r.missing ? `${argv[0]} not found` : endedHow(r, r.out), install);
  }
  if (!/^[\w.+-]+$/.test(name)) return fail('name has characters a tool name cannot have', 'use the command field for anything but a plain tool name');
  const args = list(entry.version ?? '--version');
  let out;
  if (entry.host) {
    const r = onHost(entry.host, state, [name, ...args].map(quote).join(' '));
    if (r.skipped) return skip(`ssh to ${entry.host} failed above`);
    if (r.status !== 0) return fail(`not found or failed on ${entry.host}: ${endedHow(r, r.out, 'ssh exit')}`, `${install}, on ${entry.host}`);
    out = r.out;
  } else {
    const path = onPath(name);
    if (!path) return fail('not on the PATH of this context', install);
    out = exec(path, args, { timeout: 30_000 }).out;
  }
  const found = versionOf(out);
  if (entry.min === undefined) return pass(found ?? 'found');
  if (!found) return fail(`version not readable from "${lastLine(out)}"`, `set the version field to the flag that prints ${name}'s version`);
  if (!versionAtLeast(found, entry.min)) return fail(`${found} is older than ${entry.min}`, `upgrade ${name} to ${entry.min} or later before the task${entry.install ? `: ${entry.install}` : ''}`);
  return pass(`${found} >= ${entry.min}`);
}

function url(entry, ctx) {
  const target = entry.url;
  const host = (() => {
    try {
      return new URL(target).hostname;
    } catch {
      return null;
    }
  })();
  if (!host) return fail('not a URL', 'write the full URL, such as https://example.com');
  const r = exec('curl', ['-sS', '-o', '/dev/null', '-I', '--max-time', '10', '-w', '%{http_code}', target], { timeout: 20_000 });
  if (r.missing) return fail('curl is not installed', 'install curl');
  if (r.status === 0) return pass(`reachable, HTTP ${r.stdout.trim()}`);
  const why = endedHow(r, r.stderr, 'curl exit');
  if (/No route to host/i.test(why) && (entry.lan || isLanHost(host))) return fail(why, localNetworkFix(ctx, host));
  return fail(
    why,
    `this context cannot reach ${host}. If the task runs in a sandbox, allow ${host} in its network rules; or install what the task downloads before the run, from a context that can`,
  );
}

function volume(entry, ctx) {
  const path = home(entry.path);
  let info;
  try {
    info = statSync(path);
  } catch (e) {
    if (e.code === 'ENOENT') return fail('not found', path.startsWith('/Volumes/') ? `mount it before the task, from Finder or Terminal` : `create it, or fix the path`);
    if (e.code === 'EPERM') return fail('Operation not permitted', folderPrivacyFix(ctx, path));
    return fail(e.code, `run ls -ld ${quote(path)} from Terminal`);
  }
  try {
    let file = path;
    let entries = null;
    if (info.isDirectory()) {
      entries = readdirSync(path, { withFileTypes: true });
      const files = entries.slice(0, 200).filter((d) => d.isFile());
      const first = files.find((d) => !d.name.startsWith('.')) ?? files[0];
      file = first ? join(path, first.name) : null;
      if (entries.length === 0 && path.startsWith('/Volumes/')) {
        return fail('empty: a drive that is not mounted looks like this', 'mount the drive before the task, from Finder or Terminal, and check that this path is on it');
      }
      if (!file) return warn(`listed ${entries.length} entries, but no file at the top to read`, `name a file or a folder with a file in it, so reading is proven, not only listing`);
    }
    if (file) {
      const fd = openSync(file, 'r');
      try {
        readSync(fd, Buffer.alloc(1), 0, 1, 0);
      } finally {
        closeSync(fd);
      }
    }
    const listed = entries ? `listed ${entries.length} entries, ` : '';
    return pass(`${listed}read ${basename(file)}`);
  } catch (e) {
    if (e.code === 'EPERM') return fail('Operation not permitted (stat works, reading does not)', folderPrivacyFix(ctx, path));
    if (e.code === 'EACCES') return fail('Permission denied', `give this user read access: ls -ld ${quote(path)} shows the owner and mode`);
    return fail(e.code ?? String(e), `run ls ${quote(path)} from Terminal`);
  }
}

function secret(entry, ctx) {
  if (entry.env) {
    const set = Object.prototype.hasOwnProperty.call(process.env, entry.env) && process.env[entry.env] !== '';
    if (set) return pass('set (value not read)');
    return fail('not set in this context', `set ${entry.env} in the environment that starts the task: a launcher that starts from an empty environment drops it`);
  }
  const path = home(entry.path);
  let info;
  try {
    // Follows a symlink: the mode that protects the secret is the target's.
    info = statSync(path);
  } catch (e) {
    if (e.code === 'ENOENT') return fail('missing', `create ${path} before the task`);
    if (e.code === 'EPERM') return fail('Operation not permitted', folderPrivacyFix(ctx, dirname(path)));
    return fail(e.code, `run ls -l ${quote(path)} from Terminal`);
  }
  const mode = (info.mode & 0o777).toString(8).padStart(3, '0');
  if (info.uid !== process.getuid?.()) return fail(`owned by uid ${info.uid}, mode ${mode}`, `make it yours: chown "$USER" ${quote(path)}`);
  if (info.mode & 0o077) return fail(`mode ${mode}: other users can read it`, `chmod ${info.isDirectory() ? '700' : '600'} ${quote(path)}`);
  return pass(`exists, mode ${mode} (value not read)`);
}

function disk(entry) {
  const path = home(entry.path ?? '.');
  try {
    const s = statfsSync(path);
    const freeGB = (s.bavail * s.bsize) / 1024 ** 3;
    const text = `${freeGB.toFixed(1)} GB free`;
    if (entry.minGB !== undefined && freeGB < entry.minGB) return fail(`${text}, needs ${entry.minGB} GB`, `free ${(entry.minGB - freeGB).toFixed(1)} GB on the disk that holds ${path}`);
    return pass(text);
  } catch (e) {
    return fail(e.code ?? String(e), `fix the path ${path}`);
  }
}

function busyFile(entry, state) {
  const path = entry.host ? entry.path : home(entry.path);
  const snapshot = `close the program that writes it, or copy a consistent snapshot instead, for SQLite: sqlite3 ${quote(path)} ".backup ${quote(path + '.copy')}"`;
  let missing;
  let pids;
  let sidecars;
  if (entry.host) {
    const p = path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path);
    const remote = `test -e ${p} || echo MISSING; lsof -t -- ${p} 2>/dev/null | sed 's/^/PID /'; for s in -wal -journal; do test -e ${p}"$s" && echo "SIDE $s"; done; true`;
    const r = onHost(entry.host, state, remote);
    if (r.skipped) return skip(`ssh to ${entry.host} failed above`);
    if (r.status !== 0) return fail(endedHow(r, r.out, 'ssh exit'), `run the check by hand on ${entry.host}`);
    missing = /^MISSING$/m.test(r.out);
    pids = [...r.out.matchAll(/^PID (\d+)$/gm)].map((m) => m[1]);
    sidecars = [...r.out.matchAll(/^SIDE (\S+)$/gm)].map((m) => m[1]);
  } else {
    try {
      statSync(path);
      missing = false;
    } catch {
      missing = true;
    }
    const r = exec('lsof', ['-t', '--', path], { timeout: 30_000 });
    if (r.missing) return warn('lsof is not installed, so open files are not checked', 'install lsof, or close the program that writes the file before the task');
    // lsof exits 1 when no process has the file open; a kill or a timeout proves nothing.
    if (r.timedOut || r.killed) return warn(`open files not checked: lsof ${endedHow(r, '')}`, 'close the program that writes the file before the task, then run the probe again');
    pids = r.status === 0 ? r.out.split('\n').filter((l) => /^\d+$/.test(l.trim())) : [];
    sidecars = ['-wal', '-journal'].filter((s) => {
      try {
        statSync(path + s);
        return true;
      } catch {
        return false;
      }
    });
  }
  if (missing) return fail('not found', `fix the path${entry.host ? ` on ${entry.host}` : ''}`);
  if (pids.length) return fail(`open by process ${pids.join(', ')}`, snapshot);
  if (sidecars.length) return fail(`${sidecars.map((s) => basename(path) + s).join(' and ')} beside it: changes not yet in the file`, snapshot);
  return pass('not open, no -wal or -journal beside it');
}

function gitChecks(entry) {
  const repo = home(entry.repo ?? '.');
  const git = (...args) => exec('git', ['-C', repo, ...args], { timeout: 30_000 });
  const checks = [];
  if (entry.branch) {
    checks.push({
      label: `git branch ${entry.branch}`,
      run: () => {
        const r = git('branch', '--show-current');
        const now = r.out.trim();
        if (r.status !== 0) return fail(endedHow(r, r.out, 'git exit'), `check that ${repo} is a git repository`);
        return now === entry.branch ? pass('checked out') : fail(`on ${now || 'a detached HEAD'}`, `switch to ${entry.branch} before the task: git -C ${quote(repo)} switch ${entry.branch}`);
      },
    });
  }
  for (const ref of list(entry.refs)) {
    checks.push({
      label: `git ref ${ref}`,
      run: () => {
        const r = git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
        if (r.status === 0) return pass(r.out.trim().slice(0, 7));
        const remotes = git('remote').out.split('\n').map((l) => l.trim()).filter(Boolean);
        const remoteRef = ref.match(/^([\w.-]+)\/(.+)$/);
        const fetch = remoteRef && remotes.includes(remoteRef[1]) ?`git -C ${quote(repo)} fetch ${remoteRef[1]} ${remoteRef[2]}` : `git -C ${quote(repo)} fetch --all --tags`;
        return fail('does not resolve', `fetch it before the task: ${fetch}`);
      },
    });
  }
  if (entry.clean) {
    checks.push({
      label: 'git clean tree',
      run: () => {
        const r = git('status', '--porcelain');
        if (r.status !== 0) return fail(endedHow(r, r.out, 'git exit'), `check that ${repo} is a git repository`);
        const dirty = r.out.split('\n').filter(Boolean).length;
        return dirty === 0 ? pass('no uncommitted changes') : fail(`${dirty} uncommitted paths`, 'commit or set aside the changes first, or drop "clean" if the task may start on a dirty tree');
      },
    });
  }
  return checks;
}

/**
 * Runs a shell command in its own process group, so that its end, its time limit, or the end of
 * this probe also stops every process it started. The probe's own limit is only a backstop in
 * case the runner itself hangs.
 */
function execInOwnGroup(command, limitMs, cwd) {
  const started = Date.now();
  // SIGKILL, because a runner that something has stopped would never act on SIGTERM.
  const r = exec(process.execPath, [RUN_IN_OWN_GROUP, String(limitMs), command], { cwd, timeout: limitMs + 30_000, killSignal: 'SIGKILL' });
  // The runner's marker counts only near the limit, so a command that prints it itself is not a timeout.
  const timedOut = r.timedOut || (r.status === 124 && lastLine(r.stderr) === TIMED_OUT && Date.now() - started >= limitMs - 1_000);
  return { ...r, timedOut, killed: r.killed ?? killedInGroup(r) };
}

/**
 * The signal that killed the command, when the runner exited 128 + n and named it instead of dying
 * by it. Only those signals count, each with one name, so a line that the command prints itself
 * can only name the signal that the exit code already gives.
 */
function killedInGroup(r) {
  const name = lastLine(r.stderr).match(/^killed by (SIG[A-Z0-9]+)$/)?.[1];
  return EXITS_INSTEAD.includes(name) && r.status === 128 + osConstants.signals[name] ? `killed by ${name}` : null;
}

function gate(entry) {
  const started = Date.now();
  const r = execInOwnGroup(entry.command, (entry.timeoutMinutes ?? 20) * 60_000, home(entry.cwd ?? '.'));
  const seconds = Math.round((Date.now() - started) / 1000);
  if (r.status === 0) return pass(`passes on the untouched tree (${seconds} s)`);
  const why = r.timedOut
    ? `still running after ${entry.timeoutMinutes ?? 20} min`
    : r.killed
      ? r.killed
      : r.status === null
        ? `could not start it in ${home(entry.cwd ?? '.')}: ${r.error ?? 'no exit code'}`
        : `exit ${r.status}${lastLine(r.out) ? `: ${lastLine(r.out)}` : ''}`;
  if (entry.allowFail) return warn(`fails before the task, ${why}`, 'record this failure in the plan, so the task is not blamed for it');
  return fail(`fails before the task, ${why}`, 'fix it before the task, or record it in the plan as a known failure and set "allowFail": true');
}

function usageWindow(entry, usedOverride, unattended, first, fromTable) {
  const name = entry.name ?? 'window';
  // --usage-used sets only the first window, so the fix for a later one names "command" alone.
  const orFlag = first && usedOverride === undefined ? ', or pass --usage-used <percent> with the used share just read' : '';
  const patternFix = `fix "pattern" so it matches the command's output${orFlag}`;
  const commandFix = `make "command" exit 0 when run from this context${orFlag}`;
  const fix = first
    ? 'pass --usage-used <percent> with the used share just read, or set "command" and "pattern"'
    : 'set "command" and "pattern": --usage-used sets only the first window';
  // Unattended, nobody can read usage by hand, so a window with no reading blocks the run.
  const unknown = (detail, why = fix) => (unattended ? fail : warn)(`${name} unknown${detail}`, why);
  let used = usedOverride ?? entry.usedPercent;
  // A command that only had to show the limit signal and gave no reading: a share from the flag
  // that fills the window still blocks the run, but it is no proof the limit was reached, so
  // `full` stays unknown for a fallback that waits on this window.
  const unread = (detail, why) => {
    const budget = used === undefined ? null : usageBudget(entry, name, used, fromTable);
    return budget?.full ? { ...budget, detail: `${budget.detail}; the command gave no reading`, full: undefined } : unknown(detail, why);
  };
  // A fullPattern is read from the command even when --usage-used gives the share: only the
  // command can say that a limit was reached.
  if ((used === undefined || entry.fullPattern) && entry.command) {
    const limitSeconds = entry.timeoutSeconds ?? 120;
    const r = execInOwnGroup(entry.command, limitSeconds * 1000);
    // A command that failed gives no reading, even when its output holds a number.
    if (r.timedOut) return unread(`: command still running after ${limitSeconds} s`, `make "command" finish sooner, or raise "timeoutSeconds"${orFlag}`);
    // The command runs in a shell, and a shell exits 127 when it cannot find the command.
    if (r.missing || r.status === 127) return unread(': command not found', commandFix);
    if (r.status !== 0) {
      const how = r.killed ? `did not finish (${r.killed})` : r.status !== null ? `exited ${r.status}` : `did not finish (${r.error ?? 'no exit code'})`;
      return unread(`: command ${how}`, commandFix);
    }
    // A tool that says outright that a limit was reached is full, whatever share it prints.
    if (entry.fullPattern && new RegExp(entry.fullPattern, 'm').test(r.out)) {
      return { ...fail(`${name} limit reached: the command's output matches "fullPattern"`, 'wait for the window to reset, split the task, or hand it over to another account'), full: true };
    }
    const match = r.out.match(new RegExp(entry.pattern ?? '(\\d+(?:\\.\\d+)?)\\s*%', 'm'));
    if (!match && entry.weekChecked && /^codex usage plan (?:prolite|pro): weekly window (?:100|\d{1,2}(?:\.\d+)?)% used(?:, resets \S+)?$/.test(r.out.trim())) {
      return { ...pass(`${name} does not apply on Pro`), full: false };
    }
    // Only a plain decimal counts: Number() reads '' as 0 and '0x10' as 16. A minus sign is let
    // through so that a negative reading is named out of range below.
    const captured = match?.[1]?.trim() ?? '';
    // With --usage-used the share comes from the flag, but output that holds no valid reading
    // cannot show that the limit was not reached either.
    if (!/^-?\d+(\.\d+)?$/.test(captured)) return unread(": no match in the command's output", patternFix);
    const read = Number(captured);
    if (read < 0 || read > 100) return unread(': reading out of range', `fix "pattern" so its group captures the used share, a number from 0 to 100${orFlag}`);
    used ??= read;
  }
  if (used === undefined) return unknown('');
  return usageBudget(entry, name, used, fromTable);
}

/** A percentage as the usage line shows it: two decimals at most. Checks use the unrounded value. */
const shownPercent = (percent) => Number(percent.toFixed(2));

/** Whether used + estimate + reserve stays under 100, with `full` set when it does not. */
function usageBudget(entry, name, used, fromTable) {
  const reserve = entry.reserve ?? 8;
  // The role table's figure is a floor: a larger estimateHigh, from measured rows, wins.
  const useTable = fromTable && !(entry.estimateHigh >= fromTable.percent);
  const estimate = useTable ? fromTable.percent : entry.estimateHigh;
  if (estimate === undefined) return pass(`${name} ${used} % used; no estimate to compare`);
  const left = 100 - used - reserve;
  const basis = useTable ? ` (${fromTable.basis})` : '';
  const text = `${name} ${used} % used, task needs up to ${shownPercent(estimate)} %${basis}, ${Math.max(0, Number(left.toFixed(2)))} % left after the reserve of ${reserve} %`;
  // Passes only when used + estimate + reserve stays under 100. The sum is not rounded, and the
  // margin only absorbs floating-point error, so 99.99 passes and 100 or 100.01 fails.
  if (used + estimate + reserve >= 100 - 1e-12) return { ...fail(text, 'wait for the window to reset, split the task, or hand it over to another account'), full: true };
  return { ...pass(text), full: false };
}

/**
 * A window of the tool a fallback waits on. It only records whether the window is full: the
 * fallback check after all windows decides, since one full window is enough to stop that tool.
 */
function outWindow(entry, usedOverride, unattended, first, condition) {
  // A plan uses its high estimate. Execution tests one step of the preferred route.
  const r = usageWindow(condition.planning ? entry : { ...entry, estimateHigh: undefined }, usedOverride, unattended, first, condition.estimate);
  condition.readings.push(r.full);
  if (r.full === true) return pass(`${r.detail}: ${condition.tool} has run out here`);
  if (r.full === false) return pass(`${r.detail}: ${condition.tool} has room here`);
  return warn(r.detail, r.fix);
}

/** The fallback may run once one window of the tool it waits on is full, and never on a guess. */
function fallbackCheck(condition) {
  const { tool, first, readings } = condition;
  if (readings.includes(true)) return pass(`${tool} has run out, so the role tables give this fallback`);
  if (readings.includes(undefined)) return fail(`cannot tell whether ${tool} has run out: a window has no reading`, `fix that window's reading, or run ${first}`);
  return fail(`${tool} has room in every window, and the role tables give the fallback only once it runs out`, `run ${first}`);
}

/** Loads the scope skill's picker and its table, or says why it cannot. */
async function loadPicker() {
  if (!existsSync(PICKER)) return { error: `no model picker at ${PICKER}` };
  try {
    const picker = await import(pathToFileURL(PICKER).href);
    return { picker, table: picker.loadRoutingTable() };
  } catch (e) {
    return { error: `the model picker did not load: ${e.message}` };
  }
}

/** What the role tables give the step, as { choice } or { refusal }, or { error } without a picker. */
function tableAnswer(entry, loaded) {
  if (loaded.error) return { error: loaded.error };
  try {
    return loaded.picker.pick(loaded.table, entry);
  } catch (e) {
    return { error: e.message };
  }
}

function modelCheck(entry, answer, loaded, watched) {
  const picker = loaded.picker;
  const given = `${entry.name}${entry.effort ? ` ${entry.effort}` : ''} on ${entry.tool}`;
  if (answer.error) return fail(`${given}: not checked, ${answer.error}`, 'install the scope skill beside preflight (skills-setup init), or fix the model key as references/needs.md says');
  if (answer.refusal) return fail(`${given}: the role tables give no model for this step`, answer.refusal);
  const c = answer.choice;
  const named = c.model.toLowerCase() === entry.name.trim().toLowerCase();
  const effortOk = picker.sameEffort(entry.effort, c.effort);
  const want = `"name": "${c.model}"${c.effort ? `, "effort": "${c.effort}"` : ' and no "effort"'}`;
  if (!named || !effortOk) return fail(`${given} differs from the role tables`, `run ${picker.describe(c)}: set ${want}`);
  if (c.onlyWhenOut && !watched) {
    const first = picker.pick(loaded.table, { tier: entry.tier, role: entry.role, attempt: entry.attempt ?? 1 }).choice;
    return fail(`${picker.describe(c)}: the role tables give it only once ${c.onlyWhenOut} has run out`, `add a usage window with "tool": "${c.onlyWhenOut}", so this probe checks it; while it has room, run ${picker.describe(first)}`);
  }
  const once = c.onlyWhenOut ? `; when ${c.onlyWhenOut} is missing or full` : '';
  return pass(`${picker.describe(c)}, ${c.costPerStep < 0.05 ? '<0.1' : c.costPerStep.toFixed(1)} % of a week per step${once}`);
}

function runLimits(entry) {
  const missing = [];
  if (!entry.deadlineMinutes) missing.push('deadline ("deadlineMinutes")');
  if (!entry.idleExitMinutes) missing.push('exit a few minutes after the final report ("idleExitMinutes")');
  if (missing.length === 0) return pass(`deadline ${entry.deadlineMinutes} min, ends ${entry.idleExitMinutes} min after the final report`);
  return fail(`no ${missing.join(' and no ')}`, 'set "run": { "deadlineMinutes": <minutes>, "idleExitMinutes": <minutes> } in the needs file, and give the launcher the same limits: a run can stay open after its report, and a hung run holds the job for hours');
}

function sleepSettings() {
  if (!MAC) return skip('not checked on this OS');
  const settings = exec('pmset', ['-g'], { timeout: 10_000 }).out;
  const minutes = Number(settings.match(/^\s*sleep\s+(\d+)/m)?.[1] ?? NaN);
  const battery = /Battery Power/.test(exec('pmset', ['-g', 'batt'], { timeout: 10_000 }).out);
  const kept = /PreventUserIdleSystemSleep\s+1/.test(exec('pmset', ['-g', 'assertions'], { timeout: 10_000 }).out);
  // pmset -g shows the settings for the power source in use now.
  if (minutes === 0 || kept) {
    const detail = minutes === 0 ? 'system sleep is off' : `system sleep after ${minutes} min, but a process keeps it awake now`;
    return battery ? warn(`${detail}, on battery`, 'plug in the power adapter before a long run') : pass(detail);
  }
  return fail(
    Number.isNaN(minutes) ? 'sleep setting unreadable' : `system sleeps after ${minutes} min idle`,
    'start the run under caffeinate -i, or set the Mac not to sleep while on power',
  );
}

// ---------- plan and run ----------

function planChecks(needs, mode, ctx, state, usedOverride, loaded) {
  const present = [];
  const rest = [];
  const last = [];
  const add = (group, label, run, isPresent = false) => (isPresent ? present : group).push({ label, run, present: isPresent });

  for (const raw of list(needs.ssh)) {
    const e = typeof raw === 'string' ? { host: raw } : raw;
    add(rest, `ssh ${e.host}`, () => sshHost(e.host, state, ctx), e.lan === true || isLanHost(e.host));
  }
  for (const raw of list(needs.urls)) {
    const e = typeof raw === 'string' ? { url: raw } : raw;
    let lan = e.lan === true;
    try {
      lan ||= isLanHost(new URL(e.url).hostname);
    } catch {
      // url() reports the bad URL
    }
    add(rest, `url ${e.url}`, () => url(e, ctx), lan);
  }
  for (const raw of list(needs.volumes)) {
    const e = typeof raw === 'string' ? { path: raw } : raw;
    add(rest, `read ${e.path}`, () => volume(e, ctx), isGuardedPath(home(e.path)));
  }
  for (const raw of list(needs.tools)) {
    const e = typeof raw === 'string' ? { name: raw } : raw;
    add(rest, `tool ${e.name}${e.host ? ` on ${e.host}` : ''}`, () => tool(e, state, ctx));
  }
  for (const raw of list(needs.secrets)) {
    const e = typeof raw === 'string' ? { path: raw } : raw;
    add(rest, `secret ${e.env ? `$${e.env}` : e.path}`, () => secret(e, ctx), !e.env && isGuardedPath(home(e.path)));
  }
  for (const raw of list(needs.disk)) {
    const e = typeof raw === 'number' ? { path: '.', minGB: raw } : raw;
    add(rest, `disk ${e.path ?? '.'}`, () => disk(e));
  }
  for (const raw of list(needs.files)) {
    const e = typeof raw === 'string' ? { path: raw } : raw;
    add(rest, `file ${e.host ? `${e.host}:` : ''}${e.path}`, () => busyFile(e, state), !e.host && isGuardedPath(home(e.path)));
  }
  if (needs.git) for (const c of gitChecks(needs.git)) add(rest, c.label, c.run);
  const m = needs.model;
  const answer = m ? tableAnswer({ ...m, steps: needs.steps ?? 1 }, loaded) : null;
  const toolOf = (e) => (e.tool && loaded?.picker ? loaded.picker.toolName(loaded.table, e.tool) : null);
  // A fallback the tables give only once another tool runs out: that tool's windows decide.
  const outTool = answer?.choice?.onlyWhenOut ?? null;
  const missing = outTool === 'Codex' && !onPath('codex');
  const watched = missing || (outTool !== null && list(needs.usage).some((e) => toolOf(e) === outTool));
  if (missing) add(rest, 'fallback ' + m.name, () => pass('Codex executable is missing'));
  const unattended = mode === 'unattended' || needs.run?.unattended === true;
  if (m) add(rest, `model ${m.tier} ${m.role}, attempt ${m.attempt ?? 1}`, () => modelCheck(m, answer, loaded, watched));
  // The steps of a run cost at least the table's cost per step each, in the model's tool's windows.
  const cost = answer?.choice?.costPerStep;
  const fromTable = needs.steps && cost !== undefined
    ? { tool: answer.choice.tool, percent: cost * needs.steps, basis: `${needs.steps} steps × ${shownPercent(cost)} % per step, from the role table` }
    : null;
  let condition = null;
  const windows = list(needs.usage);
  for (const [index, window] of windows.entries()) {
    const first = index === 0;
    const weekChecked = window.tool?.toLowerCase() === 'codex' && window.pattern?.includes('5-hour window')
      && windows.some((other) => other !== window && other.tool?.toLowerCase() === 'codex'
        && other.command === window.command && other.pattern?.includes('weekly window'));
    const e = { ...window, weekChecked };
    const own = fromTable && toolOf(e) === fromTable.tool ? fromTable : null;
    if (outTool && toolOf(e) === outTool) {
      if (missing) continue;
      // The tool has run out when one more step of the first choice no longer fits, as LIMITS
      // in executors.md says: while one fits, that step goes to the first choice.
      const firstChoice = loaded.picker.pick(loaded.table, { tier: m.tier, role: m.role, attempt: m.attempt ?? 1 }).choice;
      const estimate = { tool: outTool, percent: firstChoice.costPerStep, basis: `one step of ${loaded.picker.describe(firstChoice)}, from the role table` };
      condition ??= { tool: outTool, first: loaded.picker.describe(firstChoice), estimate, planning: m.role.toLowerCase() === 'plan', readings: [] };
      add(rest, `usage ${e.name ?? 'window'}`, () => outWindow(e, first ? usedOverride : undefined, unattended, first, condition));
      continue;
    }
    add(rest, `usage ${e.name ?? 'window'}`, () => usageWindow(e, first ? usedOverride : undefined, unattended, first, own));
  }
  if (condition) add(rest, `fallback ${m.name}`, () => fallbackCheck(condition));
  if (unattended) add(rest, 'run limits', () => runLimits(needs.run ?? {}));
  if (needs.sleep === true || unattended) add(rest, 'sleep', () => sleepSettings());
  if (needs.gate) {
    const e = typeof needs.gate === 'string' ? { command: needs.gate } : needs.gate;
    add(last, `gate ${e.command}`, () => gate(e));
  }
  return [...present, ...rest, ...last];
}

function parseArgs(argv) {
  const opts = { mode: 'attended', list: false, usedOverride: undefined, file: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--list') opts.list = true;
    else if (a === '--usage-used') {
      // Only a plain decimal: Number() also reads '', ' 50 ', '0x10', '1e2' and '+5'.
      const raw = argv[++i];
      const used = /^\d+(\.\d+)?$/.test(raw ?? '') ? Number(raw) : NaN;
      if (!(used >= 0 && used <= 100)) return { error: '--usage-used needs a number from 0 to 100' };
      opts.usedOverride = used;
    }
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (!opts.file && !a.startsWith('--')) opts.file = a;
    else return { error: `unknown argument ${a}` };
  }
  if (!['attended', 'unattended'].includes(opts.mode)) return { error: '--mode is attended or unattended' };
  if (!opts.file && !opts.help) return { error: 'name a needs file' };
  return opts;
}

function readNeeds(file) {
  let needs;
  try {
    needs = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { error: `cannot read ${file}: ${e.message}` };
  }
  if (!needs || typeof needs !== 'object' || Array.isArray(needs)) return { error: `${file} must hold a JSON object` };
  const unknown = Object.keys(needs).filter((k) => !KEYS.includes(k) && !k.startsWith('_'));
  if (unknown.length) return { error: `${file}: unknown key ${unknown.join(', ')}; known keys are ${KEYS.join(', ')}` };
  const problems = validate(needs);
  if (problems.length) return { error: `${file}: ${problems.join('; ')}` };
  return { needs };
}

// ---------- needs file shape ----------
// Each key's entries, the fields each entry may have, and the type of each field. A wrong shape
// is refused with exit 2, so a typo can never drop a check and let the run start.

const SHAPES = {
  tools: { list: true, short: 'name', fields: { name: 'string', min: 'version', command: 'words', install: 'string', host: 'host', version: 'strings' }, required: ['name'], without: { command: ['min', 'host', 'version'] } },
  ssh: { list: true, short: 'host', fields: { host: 'host', lan: 'boolean' }, required: ['host'] },
  urls: { list: true, short: 'url', fields: { url: 'string', lan: 'boolean' }, required: ['url'] },
  volumes: { list: true, short: 'path', fields: { path: 'string' }, required: ['path'] },
  secrets: { list: true, short: 'path', fields: { path: 'string', env: 'string' }, oneOf: ['path', 'env'] },
  disk: { list: true, short: 'minGB', fields: { path: 'string', minGB: 'number' }, required: ['minGB'] },
  files: { list: true, short: 'path', fields: { path: 'string', host: 'host' }, required: ['path'] },
  git: { fields: { repo: 'string', branch: 'string', refs: 'strings', clean: 'boolean' }, anyOf: ['branch', 'refs', 'clean'] },
  gate: { short: 'command', fields: { command: 'string', cwd: 'string', timeoutMinutes: 'positive', allowFail: 'boolean' }, required: ['command'] },
  usage: { list: true, fields: { name: 'string', tool: 'string', usedPercent: 'percent', command: 'string', pattern: 'pattern', fullPattern: 'regex', timeoutSeconds: 'positive', estimateHigh: 'number', reserve: 'number' }, without: { usedPercent: ['command', 'timeoutSeconds', 'fullPattern'] }, needs: { fullPattern: 'command' } },
  run: { fields: { unattended: 'boolean', deadlineMinutes: 'number', idleExitMinutes: 'number' } },
  model: { fields: { tier: 'tier', role: 'role', tool: 'string', attempt: 'count', name: 'string', effort: 'string', account: 'string', reading: 'string', estimateHigh: 'percent', reserve: 'percent' }, required: ['tier', 'role', 'tool', 'name'] },
};

const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

function fieldProblem(type, value) {
  const isString = (v) => typeof v === 'string' && v !== '';
  switch (type) {
    case 'string':
      return isString(value) ? null : 'a non-empty string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? null : 'a number of 0 or more';
    case 'percent':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? null : 'a number from 0 to 100';
    case 'count':
      return Number.isSafeInteger(value) && value >= 1 ? null : 'a whole number from 1';
    case 'tier':
      return typeof value === 'string' && ['deep', 'standard', 'mechanical'].includes(value.toLowerCase()) ? null : 'deep, standard or mechanical';
    case 'role':
      return typeof value === 'string' && ['plan', 'review', 'execute'].includes(value.toLowerCase()) ? null : 'plan, review or execute';
    case 'positive':
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? null : 'a number above 0';
    case 'words':
      return Array.isArray(value) && value.length > 0 && value.every(isString) ? null : 'a list of words, such as ["uv", "--version"]';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'true or false';
    case 'strings':
      return isString(value) || (Array.isArray(value) && value.length > 0 && value.every(isString)) ? null : 'a string or a list of strings';
    case 'version':
      // A number would lose digits: JSON reads 26.20 as 26.2.
      return typeof value === 'string' && /^\d+(\.\d+)*$/.test(value) ? null : 'a version in quotes, such as "3.12"';
    case 'host':
      // A name that starts with - would reach ssh as an option.
      return typeof value === 'string' && /^[\w.@%:+[\]][\w.@%:+[\]-]*$/.test(value) ? null : 'a host name of letters, digits and . _ - @ that does not start with -';
    case 'regex':
      try {
        new RegExp(value);
        return isString(value) ? null : 'a non-empty regular expression';
      } catch {
        return 'a valid regular expression';
      }
    case 'pattern':
      try {
        return isString(value) && new RegExp(`${value}|`).exec('').length > 1 ? null : 'a regular expression with a (group) around the number';
      } catch {
        return 'a valid regular expression';
      }
    default:
      return 'a known type';
  }
}

function validate(needs) {
  const problems = [];
  if ('sleep' in needs && typeof needs.sleep !== 'boolean') problems.push('sleep must be true or false');
  if ('steps' in needs) {
    const tool = needs.model?.tool;
    if (fieldProblem('count', needs.steps)) problems.push('steps must be a whole number from 1');
    else if (!needs.model) problems.push('steps needs a model key, whose cost per step it counts');
    // Without a window for the model's tool, the step count would check nothing.
    else if (!list(needs.usage).some((u) => u && typeof u.tool === 'string' && squash(u.tool) === squash(tool))) {
      problems.push(`steps needs a usage window with "tool": "${tool}", the model's tool`);
    }
  }
  for (const [key, shape] of Object.entries(SHAPES)) {
    if (!(key in needs)) continue;
    const entries = shape.list ? list(needs[key]) : [needs[key]];
    entries.forEach((raw, i) => {
      const where = shape.list ? `${key}[${i}]` : key;
      let entry = raw;
      if (shape.short && (typeof raw === 'string' || typeof raw === 'number')) entry = { [shape.short]: raw };
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push(`${where} must be an object${shape.short ? ` or a ${shape.short}` : ''}`);
        return;
      }
      for (const [field, value] of Object.entries(entry)) {
        if (field.startsWith('_')) continue;
        const type = shape.fields[field];
        if (!type) {
          problems.push(`${where} has unknown field ${field}; known fields are ${Object.keys(shape.fields).join(', ')}`);
          continue;
        }
        const wanted = fieldProblem(type, value);
        if (wanted) problems.push(`${where}.${field} must be ${wanted}`);
      }
      for (const field of shape.required ?? []) if (!(field in entry)) problems.push(`${where} needs ${field}`);
      for (const [field, needed] of Object.entries(shape.needs ?? {})) {
        if (field in entry && !(needed in entry)) problems.push(`${where} has ${field}, which needs ${needed}`);
      }
      if (shape.oneOf && shape.oneOf.filter((f) => f in entry).length !== 1) problems.push(`${where} needs exactly one of ${shape.oneOf.join(', ')}`);
      if (shape.anyOf && !shape.anyOf.some((f) => f in entry)) problems.push(`${where} checks nothing: add ${shape.anyOf.join(', or ')}`);
      for (const [field, others] of Object.entries(shape.without ?? {})) {
        const clash = others.filter((f) => field in entry && f in entry);
        if (clash.length) problems.push(`${where} cannot have ${field} with ${clash.join(' or ')}`);
      }
    });
  }
  return problems;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.error) {
    console.error(`preflight: ${opts.error}\n${USAGE}`);
    return 2;
  }
  const { needs, error } = readNeeds(resolve(opts.file));
  if (error) {
    console.error(`preflight: ${error}`);
    return 2;
  }
  // A needs file's relative paths are relative to the folder the task runs in: the current one.
  const ctx = context();
  const state = { hosts: new Map() };
  const loaded = needs.model ? await loadPicker() : null;
  if (loaded?.table) {
    // A misspelled tool would leave its window without the steps estimate, so it is refused.
    const unknown = list(needs.usage).map((u) => u.tool).filter((t) => t !== undefined && !loaded.picker.toolName(loaded.table, t));
    if (!loaded.picker.toolName(loaded.table, needs.model.tool)) unknown.unshift(needs.model.tool);
    if (unknown.length) {
      console.error(`preflight: ${opts.file}: unknown tool ${unknown.join(', ')}; tools are ${Object.keys(loaded.table.tools).join(', ')}`);
      return 2;
    }
  }
  const checks = planChecks(needs, opts.mode, ctx, state, opts.usedOverride, loaded);
  console.log(`context: user ${ctx.user}, app ${ctx.app ?? 'none (a launcher, SSH or a scheduler)'}, mode ${opts.mode}, parents ${ctx.chain.join(' < ') || 'unknown'}`);

  if (opts.list) {
    for (const c of checks) console.log(`${c.present ? '[present] ' : ''}${c.label}`);
    const n = checks.filter((c) => c.present).length;
    console.log(`preflight: ${checks.length} checks, ${n} may raise a permission prompt and run first.`);
    return 0;
  }

  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) {
    let result;
    try {
      result = c.run();
    } catch (e) {
      result = fail(`check crashed: ${e.message}`, 'report this as a bug in preflight.mjs');
    }
    counts[result.status]++;
    console.log(`${result.status.toUpperCase().padEnd(4)} ${c.present ? '[present] ' : ''}${c.label}: ${result.detail}`);
    if (result.fix) {
      const prompt = c.present && result.status === 'fail' && opts.mode === 'unattended' ? ' This check can raise a permission prompt: run preflight attended, from the same app, first.' : '';
      console.log(`     fix: ${result.fix}.${prompt}`);
    }
  }
  const summary = `${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail, ${counts.skip} skip`;
  if (counts.fail > 0) {
    console.log(`preflight: blocked. ${summary}. Fix each failure, then run it again from the same context.`);
    return 1;
  }
  console.log(`preflight: ready. ${summary}.`);
  return 0;
}

process.exitCode = await main();

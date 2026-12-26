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
// For an unattended run it also checks each delete the run will make and each command its briefs
// name against the run's permissions, so nothing waits on a prompt or a refusal halfway through.
// It reads the briefs and settings files; it never runs those commands.
//
//   node preflight.mjs <needs.json> [--mode attended|unattended] [--list] [--usage-used <percent>] [--chat-mode <mode>]
//
// Exit codes: 0 nothing blocks, 1 at least one check failed, 2 the needs file or arguments are wrong.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync, statfsSync } from 'node:fs';
import { constants as osConstants, homedir, platform, userInfo } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXITS_INSTEAD, TIMED_OUT } from './run-in-own-group.mjs';
import { reasonAgainst } from './guard-deletes.mjs';

const RUN_IN_OWN_GROUP = join(dirname(fileURLToPath(import.meta.url)), 'run-in-own-group.mjs');
// The model picker and its table belong to the scope skill, installed beside this one.
const PICKER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scope', 'scripts', 'pick-model.mjs');

const USAGE = 'usage: node preflight.mjs <needs.json> [--mode attended|unattended] [--list] [--usage-used <percent>] [--chat-mode <mode>]';
const KEYS = ['tools', 'ssh', 'urls', 'volumes', 'secrets', 'disk', 'files', 'git', 'gate', 'usage', 'run', 'sleep', 'model', 'steps', 'permissions', 'briefs', 'deletes', 'commands'];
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
  return usageBudget(entry, name, used, fromTable, unattended);
}

/** A percentage as the usage line shows it: two decimals at most. Checks use the unrounded value. */
const shownPercent = (percent) => Number(percent.toFixed(2));

/** Whether used + estimate + reserve stays under 100, with `full` set when it does not. */
function usageBudget(entry, name, used, fromTable, unattended) {
  const reserve = entry.reserve ?? 8;
  // The role table's figure is a floor: a larger estimateHigh, from measured rows, wins.
  const useTable = fromTable && !(entry.estimateHigh >= fromTable.percent);
  const estimate = useTable ? fromTable.percent : entry.estimateHigh;
  if (estimate === undefined && entry.custom) {
    const detail = `${name} ${used} % used, the step estimate is unknown`;
    // Unattended, nobody watches a model whose cost per step is unknown, so the run waits.
    return (unattended || used + reserve >= 100 ? fail : warn)(detail, 'set estimateHigh for the requested model');
  }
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
  // Only execution has a fallback, so this tests one step of the preferred route.
  const r = usageWindow({ ...entry, estimateHigh: undefined }, usedOverride, unattended, first, condition.estimate);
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

function matchesChoice(entry, choice, picker) {
  return choice && choice.model.toLowerCase() === entry.name.trim().toLowerCase()
    && picker.sameEffort(entry.effort, choice.effort);
}

function modelCheck(entry, answer, loaded, watched) {
  const picker = loaded.picker;
  const given = `${entry.name}${entry.effort ? ` ${entry.effort}` : ''} on ${entry.tool}`;
  if (answer.error) return fail(`${given}: not checked, ${answer.error}`, 'install the scope skill beside preflight (skills-setup init), or fix the model key as references/needs.md says');
  // A request by name picks the model, not the step: a step the tables refuse, such as Deep
  // execution in Codex, still fails.
  if (answer.refusal) return fail(`${given}: the role tables give no model for this step`, answer.refusal);
  if (entry.authorAsked) {
    const executable = picker.toolName(loaded.table, entry.tool) === 'Claude Code' ? 'claude' : 'codex';
    if (!onPath(executable)) return fail(`${given}: ${executable} is missing`, `put ${executable} on PATH`);
    return pass(`${given}: the author asked for it by name. Role tables: ${picker.describe(answer.choice)}`);
  }
  const c = answer.choice;
  const want = `"name": "${c.model}"${c.effort ? `, "effort": "${c.effort}"` : ' and no "effort"'}`;
  if (!matchesChoice(entry, c, picker)) return fail(`${given} differs from the role tables`, `run ${picker.describe(c)}: set ${want}`);
  if (c.askOnly) {
    const first = picker.pick(loaded.table, { tier: entry.tier, role: entry.role, attempt: entry.attempt ?? 1 }).choice;
    return fail(`${picker.describe(c)}: the author has not asked for it by name`, `run ${picker.describe(first)}, or set "authorAsked": true once the author names this model`);
  }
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

// ---------- deletes and blocking commands ----------
// An unattended run cannot answer a permission prompt, and a refused command stops its work. So
// every delete it will make, and every command its permissions would refuse or ask about, is
// found and put to the author before the run, as references/blocking.md says. Where the probe
// has to guess, it guesses "blocked", never "runs".

const SHELL_FENCES = ['', 'bash', 'sh', 'zsh', 'shell'];
// Blocks that show a terminal: only the lines after a $ or % prompt are commands.
const PROMPT_FENCES = ['console', 'terminal', 'shell-session', 'sh-session', 'bash-session', 'shellsession'];
const SCRIPT_FILE = /\.(sh|bash|zsh)$/;
// A line of a terminal block that reads as shell code: a test, a path, a variable assignment, or a
// loop or if with its then or do. Output such as [main 1a2b] Add, (node:42) or ... is not.
const SHELL_START = /^(\[\[? |\(\(|(source|\.) \S|"?\$[\w{(]|["']?(\$\{?\w+\}?|~|\.{1,2})?\/[\w.-]|export [A-Za-z_]\w*=|(if|while|until) .*;\s*(then|do)\b|for \w+ in .*;\s*do\b|case .* in\b)/;
// A group or negation, ( { or !, that holds a command.
const GROUP_START = /^[({!]\s*/;
const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'];
const DELETE_TOOLS = ['rm', 'rmdir', 'unlink', 'trash', 'srm', 'shred', 'rimraf'];
// Words that start a command even when this machine does not have them on its PATH.
const KNOWN_COMMANDS = [...DELETE_TOOLS, ...SHELLS, 'git', 'gh', 'ssh', 'scp', 'sftp', 'rsync', 'curl', 'wget', 'find', 'xargs', 'open', 'osascript', 'sudo', 'brew', 'npm', 'pnpm', 'npx', 'bunx', 'yarn', 'node', 'uv', 'uvx', 'python3', 'pip', 'pip3', 'docker', 'codex', 'claude', 'vercel', 'netlify', 'launchctl', 'defaults', 'env', 'command', 'exec', 'eval', 'time', 'nohup', 'timeout'];
// Words that run the command after them, such as `command rm` or `nohup rm`, and shell keywords.
const PREFIX_WORDS = ['command', 'builtin', 'exec', 'nohup', 'time', 'sudo', 'doas', 'caffeinate', 'nice', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '('];
// The options of a prefix word that take a value, such as sudo -u <user>.
const PREFIX_VALUES = { sudo: ['-u', '-g', '-C', '-h', '-p'], doas: ['-u', '-C'], nice: ['-n'], caffeinate: ['-t', '-w'] };
// An allow rule for one of these lets the run start any command through it, out of the probe's sight.
const OPEN_DOORS = [...SHELLS, 'env', 'xargs', 'eval', 'exec', 'command', 'builtin', 'nohup', 'time', 'timeout', 'nice', 'caffeinate', 'sudo', 'doas'];
// git subcommands that only read. Codex's sandbox keeps .git read-only, so any other one fails there.
const GIT_READS = ['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'ls-tree', 'ls-remote', 'rev-parse', 'rev-list', 'cat-file', 'describe', 'grep', 'shortlog', 'show-ref', 'for-each-ref', 'merge-base', 'name-rev', 'version', 'help', 'var', 'check-ignore', 'count-objects'];

/** The index of the ) that closes the ( at `open`, or the last index when none does. */
function closingParen(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"') i++;
      continue;
    }
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return text.length - 1;
}

/** Whether a command holds $( ), backticks, <( ) or >( ) where the shell runs them: not inside single quotes. */
function hasSubstitution(part) {
  let quote = null;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    // In $'...' a backslash escapes the next character, \' included.
    if (quote === "$'") {
      if (ch === '\\') i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (quote === null && ch === '$' && part[i + 1] === "'") {
      quote = "$'";
      i++;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') quote = quote === '"' ? null : '"';
    else if (ch === "'" && quote === null) quote = "'";
    else if (ch === '`' || (ch === '$' && part[i + 1] === '(' && part[i + 2] !== '(') || ((ch === '<' || ch === '>') && part[i + 1] === '(')) return true;
  }
  return false;
}

/** Takes one layer of grouping off a command: a leading ( or {, and a ) that nothing opened. */
function ungroup(part) {
  let p = part.trim()
    // The body of a function, f() { ... } or function f { ... }, and of a case branch, pattern) ...
    .replace(/^(?:function\s+[\w-]+\s*(?:\(\))?|[\w-]+\s*\(\))\s*\{?\s*/, '')
    .replace(/^case\s.*?\sin\s+/, '')
    .replace(/^\(?[^\s()]+\)\s+(?=\S)/, '')
    .replace(/^;;\s*/, '')
    .replace(/^[({]\s*/, '');
  const open = (p.match(/\(/g) ?? []).length;
  const close = (p.match(/\)/g) ?? []).length;
  if (close > open) p = p.replace(/\)\s*$/, '');
  return p.trim();
}

/**
 * Splits shell text into simple commands at &&, ||, ;, |, & and line breaks, outside quotes. The
 * commands inside $( ), backticks, <( ), >( ), sh -c '...' and eval come out as commands of their
 * own, so a delete hidden in one is still found.
 */
function splitCommand(text, depth = 0) {
  const parts = [];
  const inner = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      current += ch + (text[i + 1] ?? '');
      i++;
      continue;
    }
    // $'...' is a quote in which \' does not end it.
    if (quote === null && text.startsWith("$'", i)) {
      let end = i + 2;
      while (end < text.length && text[end] !== "'") end += text[end] === '\\' ? 2 : 1;
      current += text.slice(i, end + 1);
      i = end;
      continue;
    }
    // $(( )) is arithmetic, not a command.
    if (text.startsWith('$((', i)) {
      const end = closingParen(text, i + 1);
      current += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(') {
      const end = closingParen(text, i + 1);
      inner.push(text.slice(i + 2, end));
      current += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      const stop = end < 0 ? text.length : end;
      inner.push(text.slice(i + 1, stop));
      current += text.slice(i, stop + 1);
      i = stop;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      parts.push(current);
      current = '';
      i++;
      continue;
    }
    // & in 2>&1 or &> is a redirection, not a background job.
    if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && text[i - 1] !== '>' && text[i + 1] !== '>')) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  const simple = parts.map(ungroup).filter((p) => p && !/^(\}|fi|done|esac|then|do|else|;)$/.test(p));
  if (depth >= 5) return simple;
  // A shell given a script as text runs those commands too.
  for (const p of simple) {
    const w = commandWords(p);
    const flag = w.indexOf('-c');
    if (SHELLS.includes(w[0]) && flag > 0 && w[flag + 1]) inner.push(w[flag + 1]);
    if (w[0] === 'eval' && w.length > 1) inner.push(w.slice(1).join(' '));
  }
  return [...simple, ...inner.flatMap((t) => splitCommand(t, depth + 1))];
}

/** The words of one command, with quotes removed. */
function words(part) {
  return [...part.matchAll(/\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
}

/**
 * The words of the command that actually runs: without variable settings such as FOO=1, without
 * words that run the next one, such as env, command, nohup, timeout 5 or npx, and with a path
 * such as /bin/rm cut to its name. `sudo` is kept in `wrappers`.
 */
function commandWords(part) {
  let w = words(part);
  const wrappers = [];
  for (let guard = 0; guard < 30 && w.length > 0; guard++) {
    const first = w[0];
    if (/^[A-Za-z_]\w*=/.test(first)) w = w.slice(1);
    else if (first === 'env') {
      w = w.slice(1);
      while (w[0] && (w[0].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[0]))) w = w.slice(['-u', '-C', '-S'].includes(w[0]) ? 2 : 1);
    } else if (first === 'timeout' || first === 'gtimeout') {
      w = w.slice(1);
      while (w[0]?.startsWith('-')) w = w.slice(1);
      w = w.slice(1);
    } else if (first === 'npx' || first === 'bunx') {
      w = w.slice(1);
      while (w[0]?.startsWith('-')) w = w.slice(1);
    } else if (['pnpm', 'yarn'].includes(first) && ['dlx', 'exec'].includes(w[1])) w = w.slice(2);
    // command -v and -V only look a command up; they run nothing.
    else if (first === 'command' && ['-v', '-V'].includes(w[1])) break;
    else if (PREFIX_WORDS.includes(first)) {
      wrappers.push(first);
      w = w.slice(1);
      // Options such as caffeinate -i, time -p, command -p or nice -n 10 come before the command.
      while (w[0]?.startsWith('-') && w[0] !== '-') w = w.slice((PREFIX_VALUES[first] ?? []).includes(w[0]) ? 2 : 1);
    } else if (first.startsWith('\\')) w = [first.slice(1), ...w.slice(1)];
    else break;
  }
  if (w[0]?.includes('/')) w = [basename(w[0]), ...w.slice(1)];
  return Object.assign(w, { wrappers });
}

/** The git subcommand and the words after it, skipping git's own options such as -c and -C. */
function gitSubcommand(w) {
  if (w[0] !== 'git') return null;
  let i = 1;
  while (w[i]?.startsWith('-')) i += ['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(w[i]) ? 2 : 1;
  return w[i] ? { sub: w[i], rest: w.slice(i + 1) } : null;
}

/** Whether a git command writes inside .git. When unsure, it does. */
function gitWrites({ sub, rest }) {
  if (GIT_READS.includes(sub)) return false;
  const only = (allowed) => rest.every((x) => allowed.includes(x));
  if (sub === 'branch') return !only(['--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--show-current']);
  if (sub === 'tag') return !(rest.length === 0 || ['-l', '--list'].includes(rest[0]));
  if (sub === 'config') return !rest.some((x) => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(x));
  if (sub === 'remote') return !(rest.length === 0 || ['-v', 'get-url', 'show'].includes(rest[0]));
  if (sub === 'stash' || sub === 'notes') return !['list', 'show'].includes(rest[0]);
  if (sub === 'worktree') return rest[0] !== 'list';
  return true;
}

/**
 * Whether a command publishes a package. The subcommand is the first word after the tool's own
 * options, so uv run pytest -k publish is not. npm, pnpm and yarn reach another tool through exec,
 * dlx, workspace and npm, as in pnpm --filter web exec npm publish, so the rest is read again.
 */
function publishesPackage(words, depth = 0) {
  // A leading -- ends the runner's options, as in pnpm exec -- changeset publish.
  const w = words[0] === '--' ? words.slice(1) : words;
  // A scoped package keeps its whole name, and a version is dropped: @changesets/cli@latest.
  const name = (w[0] ?? '').replace(/(.)@[^/]*$/, '$1');
  const tool = name.startsWith('@') ? name : basename(name);
  const twine = (from) => {
    const rest = w.slice(from).filter((x) => !x.startsWith('-'));
    return rest[0] === 'upload';
  };
  if (/^python[\d.]*$/.test(tool)) {
    const m = w.indexOf('-m');
    return m > 0 && w[m + 1] === 'twine' && twine(m + 2);
  }
  if (tool === 'twine') return twine(1);
  // The subcommand is the first word after the tool's own options. An option this list does not
  // know may take a value, as in npm --loglevel warn publish, so the word after that counts too.
  const takesValue = ['--workspace', '-w', '--filter', '-F', '--prefix', '-C', '--dir', '--registry', '--directory', '--project', '--index', '--repository', '--cwd', '--loglevel', '--reporter', '-p', '--package', '--from', '--with'];
  // A word after such an option that is no subcommand is its value, as in --tag next.
  let sub = 1;
  for (;;) {
    let unsure = false;
    while (w[sub]?.startsWith('-') && w[sub] !== '--') {
      const known = takesValue.includes(w[sub]);
      unsure = !known && !w[sub].includes('=');
      sub += known ? 2 : 1;
    }
    if (w[sub] === '--') sub++;
    else if (unsure && w[sub] !== undefined && w[sub + 1] !== undefined && !SUBCOMMANDS.has(w[sub])) {
      sub++;
      continue;
    }
    return publishesFrom(w, tool, sub, depth);
  }
}

// Subcommands of npm, pnpm, yarn and bun, so the word after an unknown option is read rightly.
const SUBCOMMANDS = new Set(('publish unpublish exec dlx x run run-script test t install i ci add remove rm uninstall update up upgrade view info show ' +
  'ls list why explain outdated audit init create pack link unlink config cache version start build lint workspace workspaces npm ' +
  'changeset nx lerna twine prune store dedupe rebuild fund search help login logout whoami owner dist-tag deprecate env bin root ' +
  'prefix doctor import patch setup set plugin node tool').split(' '));

/** Whether `tool` with the subcommand at `w[sub]` publishes, following runners such as exec. */
function publishesFrom(w, tool, sub, depth) {
  const word = w[sub];
  const publishes = { npm: ['publish'], pnpm: ['publish'], yarn: ['publish'], bun: ['publish'], uv: ['publish'], poetry: ['publish'], cargo: ['publish'], gem: ['push'], changeset: ['publish'], '@changesets/cli': ['publish'], lerna: ['publish'], vsce: ['publish'], ovsx: ['publish'] };
  if (publishes[tool]?.includes(word)) return true;
  if (tool === 'nx' && word === 'release') return w.slice(sub + 1).includes('publish');
  const runners = ['npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'uv', 'uvx'];
  if (depth > 3 || !runners.includes(tool)) return false;
  // What runs next: the command after exec, dlx, x or uv run, a package script named publish, yarn
  // npm publish, the command after yarn workspace <name> or workspaces foreach, or what npx runs.
  const next = (from) => {
    const rest = w.slice(from);
    while (rest[0]?.startsWith('-')) rest.splice(0, ['-p', '--package', '--from', '--with'].includes(rest[0]) ? 2 : 1);
    return publishesPackage(rest, depth + 1);
  };
  if (['exec', 'dlx', 'x'].includes(word) || (tool === 'uv' && ['run', 'tool'].includes(word))) return next(word === 'tool' ? sub + 2 : sub + 1);
  if (['run', 'run-script'].includes(word)) return w.slice(sub + 1).find((x) => !x.startsWith('-')) === 'publish';
  // pnpm, yarn and bun run a package's tool by its name, as in pnpm changeset publish.
  if (['pnpm', 'yarn', 'bun'].includes(tool) && (publishes[word] || word === 'nx' || word === 'twine')) return next(sub);
  if (tool === 'yarn' && word === 'npm') return w[sub + 1] === 'publish';
  if (tool === 'yarn' && word === 'workspace') return publishesPackage(['yarn', ...w.slice(sub + 2)], depth + 1);
  if (tool === 'yarn' && word === 'workspaces' && w[sub + 1] === 'foreach') return w.slice(sub + 2).includes('publish');
  if (['npx', 'bunx', 'uvx'].includes(tool)) return next(sub);
  return false;
}

/**
 * What a command line deletes, reading each `cd` and `pushd` on the way so a relative path is looked
 * up where it runs. `start` is the folder it starts in, or null when unknown; the result gives the
 * folder it ends in, for the next line of the same block or script.
 */
function deletesIn(command, start = process.cwd()) {
  let base = start;
  // A cd the probe followed may not hold where the run is, as in a subshell or a later block, so
  // each cd is also followed from the run's own folder, and a path is looked up in both.
  let fromRun = process.cwd();
  let removes = null;
  for (const part of splitCommand(command)) {
    const w = words(part);
    if (['cd', 'pushd'].includes(w[0])) {
      const target = w.length === 2 && !hasSubstitution(w[1]) ? expandPath(w[1]) : null;
      base = target === null || base === null ? null : resolve(base, target);
      fromRun = target === null ? null : resolve(process.cwd(), target);
      continue;
    }
    if (w[0] === 'popd') base = null;
    removes ??= deletes(part, [base, fromRun]);
  }
  return { removes, base };
}

/**
 * What one command deletes, in words, or null. Discarding uncommitted work counts. `base` is the
 * folder it runs in, or a list of folders it may run in; null marks one a `cd` made unknown.
 */
function deletes(part, base = process.cwd()) {
  const w = commandWords(part);
  const tool = (x) => DELETE_TOOLS.includes(basename(x ?? ''));
  if (tool(w[0])) return `${w[0]} deletes files`;
  if (w[0] === 'find' && w.includes('-delete')) return 'find -delete deletes files';
  // The command find -exec or xargs runs is read as a command of its own, sh -c '...' included.
  const nested = (from) => from.length > 0 && splitCommand(from.join(' ')).some((p) => deletes(p, base));
  if (w[0] === 'find') {
    const at = w.findIndex((x) => ['-exec', '-execdir', '-ok', '-okdir'].includes(x));
    if (at >= 0 && (tool(w[at + 1]) || nested(w.slice(at + 1).filter((x) => !['{}', ';', '+'].includes(x))))) return 'find -exec deletes files';
  }
  if (w[0] === 'xargs') {
    let at = 1;
    while (w[at]?.startsWith('-')) at += ['-I', '-n', '-P', '-L', '-s', '-E', '-J'].includes(w[at]) ? 2 : 1;
    if (w.some((x) => tool(x)) || nested(w.slice(at))) return 'xargs deletes files';
  }
  if (w[0] === 'mv' && w.slice(1).some((x) => /(^|\/)\.Trash(\/|$)/.test(x))) return 'mv to the Trash deletes files';
  if (w[0] === 'rsync' && w.some((x) => x.startsWith('--delete') || x === '--remove-source-files')) return 'rsync deletes files';
  if (w[0] === 'gh' && w.includes('delete')) return 'gh deletes on GitHub';
  const git = gitSubcommand(w);
  if (!git) return null;
  const { sub, rest } = git;
  const has = (...flags) => rest.some((x) => flags.includes(x));
  // git -C <folder> runs there; each -C is read from the one before, and an unknown folder makes it unknown.
  // `base` may name more than one folder the command could run in, and the run's own folder counts too.
  const folders = [...new Set([base, process.cwd()].flat())].map((start) => {
    let where = start;
    for (let i = 1; i < w.indexOf(sub); i++) {
      if (w[i] !== '-C' || where === null) continue;
      const folder = hasSubstitution(w[i + 1] ?? '') ? null : expandPath(w[i + 1] ?? '');
      where = folder === null ? null : resolve(where, folder);
    }
    return where;
  });
  // A short flag counts also when bundled with others, as in -fb or -qf.
  const short = (letter) => rest.some((x) => /^-[A-Za-z]+$/.test(x) && x.slice(1).replace(/([bB]).*$/, '$1').includes(letter));
  if (sub === 'clean' || sub === 'rm') return `git ${sub} deletes files`;
  if ((sub === 'branch' || sub === 'tag') && has('-d', '-D', '--delete')) return `git ${sub} deletes a ${sub}`;
  if (sub === 'push' && (has('-d', '--delete') || rest.some((x) => x.startsWith(':')))) return 'git push deletes a remote branch';
  if (sub === 'push' && (has('-f', '--force', '--mirror') || rest.some((x) => x.startsWith('--force') || /^\+/.test(x)))) return 'git push --force overwrites history on the remote';
  if (sub === 'worktree' && ['remove', 'prune'].includes(rest[0])) return 'git worktree deletes a worktree';
  if (sub === 'stash' && ['drop', 'clear'].includes(rest[0])) return 'git stash deletes stashed work';
  if (sub === 'reset' && has('--hard', '--merge', '--keep')) return 'git reset discards uncommitted changes';
  if ((sub === 'checkout' && short('B')) || (sub === 'switch' && has('-C', '--force-create'))) return `git ${sub} resets a branch, which can drop its commits`;
  if (sub === 'checkout') {
    // -f throws changes away. -b <name> [<start>] only makes a branch. Otherwise a second operand, a
    // glob, or an operand that is a file or folder where the command runs is a path, so its
    // changes are thrown away; one other name switches branch. Where the folder is unknown, a
    // plain name counts as a path.
    if (short('f') || has('--force', '--', '.') || rest.some((x) => x.startsWith('--pathspec'))) return 'git checkout discards uncommitted changes';
    if (!short('b') && !has('--orphan')) {
      const operands = rest.filter((x) => !x.startsWith('-'));
      const isPath = (x) => /[*?[]/.test(x) || folders.some((where) => where === null || existsSync(resolve(where, x.replace(/\/+$/, '') || '.')));
      if (operands.length > 1 || operands.some(isPath)) return 'git checkout discards uncommitted changes';
    }
  }
  if (sub === 'update-ref' && has('-d', '--delete')) return 'git update-ref deletes a ref';
  if (sub === 'reflog' && ['expire', 'delete'].includes(rest[0])) return 'git reflog deletes history';
  if (sub === 'gc' && rest.some((x) => x.startsWith('--prune'))) return 'git gc --prune deletes unreachable objects';
  if (sub === 'restore' && !(has('--staged', '-S') && !has('--worktree', '-W'))) return 'git restore discards uncommitted changes';
  if (sub === 'switch' && has('-f', '--force', '--discard-changes')) return 'git switch discards uncommitted changes';
  return null;
}

/** The HTTP method a curl or wget command uses, upper case, and whether it sends a body. */
function httpWrite(w) {
  let method = 'GET';
  let body = false;
  w.forEach((x, i) => {
    let m = x.match(/^(?:--request=|--method=)(.+)$/) ?? x.match(/^-[A-Za-z]*X(.+)$/);
    if (m) method = m[1];
    else if (['--request', '--method'].includes(x) || /^-[A-Za-z]*X$/.test(x)) method = w[i + 1] ?? method;
    if (/^--(data|json|form|upload-file|post-data|post-file|body-data|body-file)/.test(x)) body = true;
    // A cluster of short curl flags, such as -sSd or -dfoo, that holds d, F or T sends a body.
    m = x.match(/^-([A-Za-z]+)/);
    if (w[0] === 'curl' && m && !x.startsWith('--') && /[dFT]/.test(m[1].split('X')[0])) body = true;
  });
  return body || !/^(GET|HEAD|OPTIONS)$/i.test(method);
}

/** Why one command reaches past the project, so it needs the author's yes whatever the permissions say, or null. */
function reachesOutside(part) {
  const w = commandWords(part);
  if (w.wrappers.includes('sudo') || w.wrappers.includes('doas')) return 'it runs as root';
  const git = gitSubcommand(w);
  if (git?.sub === 'push') return 'it pushes to a remote';
  if (w[0] === 'gh') {
    let i = 1;
    while (['-R', '--repo', '--hostname'].includes(w[i]) || /^--(repo|hostname)=/.test(w[i] ?? '')) i += w[i].includes('=') ? 1 : 2;
    const [area, action] = [w[i], w[i + 1]];
    const writes = {
      pr: ['create', 'merge', 'close', 'comment', 'edit', 'review', 'ready', 'reopen', 'lock', 'unlock'],
      issue: ['create', 'comment', 'close', 'edit', 'reopen', 'delete', 'transfer', 'lock', 'unlock', 'pin', 'unpin'],
      repo: ['create', 'delete', 'edit', 'fork', 'rename', 'archive', 'unarchive', 'sync'],
      gist: ['create', 'edit', 'delete', 'rename'],
      workflow: ['run', 'enable', 'disable'],
      run: ['rerun', 'cancel', 'delete'],
      secret: ['set', 'delete'],
      variable: ['set', 'delete'],
      label: ['create', 'edit', 'delete', 'clone'],
    };
    if (area === 'release' && !['list', 'view', 'download'].includes(action)) return 'it changes a GitHub release';
    if (writes[area]?.includes(action)) return `it changes GitHub (gh ${area} ${action})`;
    if (area === 'api' && (httpWrite(w) || w.some((x) => /^(-f|-F|--field|--raw-field|--input)/.test(x)))) return 'it writes through the GitHub API';
  }
  // The words as written too, because commandWords shortens npx @changesets/cli to cli.
  if (publishesPackage(w) || publishesPackage(words(part))) return 'it publishes a package';
  if (w[0] === 'crontab' && !w.includes('-l')) return 'it changes a system setting';
  if (w[0] === 'docker' && ['push', 'login'].includes(w[1])) return 'it reaches a container registry';
  if (w[0] === 'vercel' || (w[0] === 'netlify' && ['deploy', 'env:set'].includes(w[1]))) return 'it deploys';
  if (['ssh', 'scp', 'sftp'].includes(w[0])) return 'it reaches another machine';
  if (w[0] === 'rsync' && w.slice(1).some((x) => /^[^/\s-][^/\s]*:/.test(x))) return 'it reaches another machine';
  if (['curl', 'wget'].includes(w[0]) && httpWrite(w)) return 'it sends data to a service';
  if (w[0] === 'osascript' || w[0] === 'open') return 'it acts in another app';
  if (w[0] === 'launchctl' || (w[0] === 'defaults' && ['write', 'delete'].includes(w[1]))) return 'it changes a system setting';
  if ((w[0] === 'brew' && ['install', 'upgrade', 'uninstall', 'reinstall', 'tap'].includes(w[1]))
    || (['npm', 'pnpm', 'yarn'].includes(w[0]) && ['install', 'add', 'i', 'remove'].includes(w[1]) && w.some((x) => x === '-g' || x === '--global'))
    || (['pip', 'pip3'].includes(w[0]) && ['install', 'uninstall'].includes(w[1]))
    || (['gem', 'cargo', 'go'].includes(w[0]) && w[1] === 'install')
    || (w[0] === 'pipx' && ['install', 'uninstall'].includes(w[1])) || (w[0] === 'uv' && w[1] === 'tool' && ['install', 'uninstall'].includes(w[2]))) return 'it installs on the machine';
  return null;
}

/** One Claude permission rule, such as Bash(git diff:*), as { text, pattern, source }, or null for another tool. */
function parseRule(text, source) {
  const m = String(text).match(/^Bash(?:\((.*)\))?$/s);
  return m ? { text, pattern: m[1] ?? null, source } : null;
}

/**
 * Whether `text` matches a rule pattern in which * stands for any text. It walks the pieces between
 * the stars in order, so it takes linear time, however many stars the pattern has.
 */
function globMatch(glob, text) {
  const pieces = glob.split('*');
  if (pieces.length === 1) return text === glob;
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (!text.startsWith(first) || !text.endsWith(last) || text.length < first.length + last.length) return false;
  let at = first.length;
  const stop = text.length - last.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at);
    if (found < 0 || found + piece.length > stop) return false;
    at = found + piece.length;
  }
  return true;
}

/**
 * Whether a rule covers one command. Allow rules match strictly, at a word boundary, and never
 * cover a command substitution; deny and ask rules match loosely, also on the command that
 * actually runs. A guess in either direction then says "blocked", never "runs".
 */
function ruleCovers(rule, part, loose) {
  if (!loose && hasSubstitution(part)) return false;
  const forms = loose ? [part, commandWords(part).join(' ')] : [part];
  return forms.some((form) => {
    if (rule.pattern === null || rule.pattern === '*') return true;
    if (rule.pattern.endsWith(':*')) {
      const prefix = rule.pattern.slice(0, -2);
      if (prefix.includes('*')) return globMatch(`${prefix}*`, form);
      return loose ? form.startsWith(prefix) : form === prefix || form.startsWith(`${prefix} `);
    }
    if (rule.pattern.includes('*')) return globMatch(rule.pattern, form);
    return loose ? form === rule.pattern || form.startsWith(`${rule.pattern} `) : form === rule.pattern;
  });
}

/** Reads the allow, ask and deny rules that apply to the run, from its permissions key and settings files. */
function loadRules(permissions) {
  const rules = { allow: [], ask: [], deny: [], askOtherTools: [], problems: [] };
  if (permissions.tool !== 'claude') return rules;
  for (const text of list(permissions.allow)) {
    const r = parseRule(text, 'the allow list');
    if (r) rules.allow.push(r);
  }
  for (const text of list(permissions.deny)) {
    const r = parseRule(text, 'the deny list');
    if (r) rules.deny.push(r);
  }
  const files = permissions.settings ?? ['.claude/settings.json', '.claude/settings.local.json', '~/.claude/settings.json'];
  for (const file of files) {
    const path = home(file);
    // A default settings file that does not exist adds no rules; a named one must exist.
    if (!existsSync(path)) {
      if (permissions.settings) rules.problems.push(`settings file ${file} not found`);
      continue;
    }
    let settings;
    try {
      settings = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      rules.problems.push(`settings file ${file} is not valid JSON: ${e.message}`);
      continue;
    }
    for (const kind of ['allow', 'ask', 'deny']) {
      for (const text of list(settings?.permissions?.[kind])) {
        const r = parseRule(text, file);
        if (r) rules[kind].push(r);
        else if (kind === 'ask' && typeof text === 'string') rules.askOtherTools.push({ text, source: file });
      }
    }
  }
  return rules;
}

/** The narrowest allow rule to suggest: the whole command for a delete, else its first word or two. */
function suggestRule(part, exact) {
  if (exact) return `Bash(${part})`;
  const w = part.split(/\s+/);
  // For git, keep its options up to the subcommand, so git -c x=y diff never becomes all of git.
  const git = gitSubcommand(w);
  const n = git ? w.length - git.rest.length : w[1] && /^[a-z][\w-]*$/.test(w[1]) ? 2 : 1;
  return `Bash(${w.slice(0, n).join(' ')}:*)`;
}

/** A path with ~, $HOME and $TMPDIR filled in, or null when it names another variable. */
function expandPath(path) {
  const known = { HOME: homedir(), TMPDIR: process.env.TMPDIR };
  let unknown = false;
  const out = home(path).replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, name) => {
    if (known[name]) return known[name];
    unknown = true;
    return m;
  });
  return unknown ? null : out;
}

/** The folders a Codex run in workspace-write can write: its working folder, the named ones, and temp. */
function writableRoots(permissions) {
  return [process.cwd(), ...list(permissions.writable).map((p) => expandPath(p)).filter(Boolean).map((p) => resolve(p)), process.env.TMPDIR, '/tmp', '/private/tmp']
    .filter(Boolean)
    .map((p) => p.replace(/\/+$/, ''));
}

/** The folder part of a path or glob, before its first wildcard, made absolute; null for an unknown variable. */
function fixedPart(path) {
  const expanded = expandPath(path);
  if (expanded === null) return null;
  const cut = expanded.split(/[*?[{]/)[0];
  return resolve(cut || '.');
}

/**
 * Whether the run's permissions let a command run with nobody to ask. Returns { runs: true } or
 * { runs: false, part, why, fix }. For Claude: deny beats ask beats allow, and a command with no
 * allow rule is refused in a headless run and prompts in an attended one.
 */
function verdict(command, permissions, rules, { exact = false } = {}) {
  for (const part of splitCommand(command)) {
    if (permissions.tool === 'codex') {
      const git = gitSubcommand(commandWords(part));
      if (git && gitWrites(git)) {
        return { runs: false, part, why: `Codex's workspace-write sandbox keeps .git read-only, so \`${part}\` fails`, fix: 'run that step here, outside Codex, after the run, or change the plan' };
      }
      continue;
    }
    // Changing folder inside the working folder runs nothing; Claude Code lets it through.
    const cd = words(part);
    const target = cd[0] === 'cd' && cd.length === 2 && !cd[1].startsWith('-') && !hasSubstitution(part) ? expandPath(cd[1]) : null;
    if (target !== null && (resolve(target) === process.cwd() || resolve(target).startsWith(`${process.cwd()}/`))) continue;
    const deny = rules.deny.find((r) => ruleCovers(r, part, true));
    if (deny) {
      return {
        runs: false,
        part,
        why: `${deny.text} in ${deny.source} refuses \`${part}\``,
        fix: `deny rules beat allow rules, so narrow ${deny.text} in ${deny.source} for this run, or use a command it does not cover, such as a named script that does only this step, and allow that`,
      };
    }
    const ask = rules.ask.find((r) => ruleCovers(r, part, true));
    if (ask) {
      return {
        runs: false,
        part,
        why: `${ask.text} in ${ask.source} asks before \`${part}\`, and nobody can answer during the run`,
        fix: `ask rules beat allow rules, so use a command that no ask or deny rule covers, such as a named script that does only this step, and add that script to the allow list`,
      };
    }
    if (!rules.allow.some((r) => ruleCovers(r, part, false))) {
      const sub = hasSubstitution(part) ? ', and no allow rule covers a command substitution' : '';
      return { runs: false, part, why: `no allow rule covers \`${part}\`${sub}, so a headless run refuses it`, fix: sub ? 'put the step in a named script and allow that script' : `add ${suggestRule(part, exact)} to the run's allow list (for claude -p, its --allowedTools)` };
    }
  }
  return { runs: true };
}

// A fence may open a list item (1. ```bash) and sit in a blockquote (> ```bash).
const FENCE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})\s*([\w-]*)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
/** A markdown line without its blockquote markers. */
const unquote = (line) => line.replace(/^(\s*>\s?)+/, '');

/** Whether `marker`, a FENCE match, closes the fence `open`: same character, as long or longer, no tag. */
const closes = (marker, open) => marker && marker[1][0] === open.char && marker[1].length >= open.length && !marker[2];

/** The headings of a markdown file, outside code blocks, as { index, level, text }. */
function headings(lines) {
  const out = [];
  let fence = null;
  lines.forEach((raw, index) => {
    const l = unquote(raw);
    const marker = l.match(FENCE);
    if (fence) {
      if (closes(marker, fence)) fence = null;
      return;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      return;
    }
    const m = l.match(HEADING);
    if (m) out.push({ index, level: m[1].length, text: m[2] });
  });
  return out;
}

/** The part of a markdown file under the heading `section`, up to the next heading of its level or higher. */
function sectionOf(text, section) {
  const lines = text.split('\n');
  const all = headings(lines);
  const start = all.find((h) => h.text.toLowerCase().startsWith(section.toLowerCase()));
  if (!start) return null;
  const end = all.find((h) => h.index > start.index && h.level <= start.level)?.index ?? lines.length;
  return { text: lines.slice(start.index, end).join('\n'), firstLine: start.index + 1 };
}

/**
 * Whether a program's arguments start a script file, such as fill.mjs in node --no-warnings fill.mjs,
 * so a heredoc is that script's input. Only plain flags may come first: an option with a value,
 * such as -r ./setup.cjs, --import tsx or -W ignore, may load code, and a lone - is the heredoc.
 */
function runsScriptFile(args) {
  let i = args[0] === 'run' ? 1 : 0;
  while (/^-[A-Za-z-]/.test(args[i] ?? '') && !/^-([cemrWX]|-(eval|print|require|import|loader|experimental-loader|input-type)(=.*)?)$/.test(args[i])) i++;
  return /^[\w./~-]+\.(m?[jt]s|cjs|cts|py|rb|pl|php|lua|swift|R|r)$/.test(args[i] ?? '');
}

// A verb that runs what follows it, at most three words before the span, not after not or never.
const RUN_VERB = /(?<!\b(?:not|never|n't)\s+)\b(re-?run|run|execute|start|launch|call|invoke)(s|ning)?\b[:\s]*(?:[^\s.!?]+\s+){0,3}[\s(*_"'[]*$/i;

/**
 * Whether an inline code span reads as a command: a path to a program, such as ./deploy.sh, or two
 * words or more where the command that runs is one this machine has or the needs file or rules name.
 */
function looksLikeCommand(span, known, sentence = '') {
  const all = words(span);
  const name = all.find((x) => !/^[A-Za-z_]\w*=/.test(x)) ?? '';
  // A path with arguments is a command. A path alone is one only when it names a program: a shell
  // script, or a ./ file with no extension. ./src/report.py alone is a file the brief talks about.
  if (/^(\.{1,2}\/|\/|~\/)\S/.test(name)) {
    if (all.length > 1 || SCRIPT_FILE.test(name) || (/^\.{1,2}\//.test(name) && !basename(name).includes('.'))) return true;
    // A lone program file, such as ./scripts/clean.py, is a command when its sentence runs it.
    return /\.(py|mjs|cjs|js|ts|rb|pl|php)$/.test(name) && RUN_VERB.test(sentence);
  }
  // A program path with no ./, such as scripts/clean.py, also counts when the words before run it.
  if (all.length === 1 && /^[\w.-]+(\/[\w.-]+)+\.(py|mjs|cjs|js|ts|rb|pl|php|sh)$/.test(name)) return RUN_VERB.test(sentence);
  if (all.length < 2) return false;
  const w = commandWords(span);
  if (!w[0] || !/^[a-z][a-z0-9._+-]*$/.test(w[0])) return false;
  return known.has(w[0]) || onPath(w[0]) !== null;
}

/**
 * The heredoc a shell line starts, as { end, script }, or null. Here-strings, arithmetic and quoted
 * text start none. `script` says what its body is: "shell" when a shell or a .sh file gets it, so
 * its lines are commands; "program" when another program runs it, such as python -, so it cannot
 * be read; null for text, such as a commit message.
 */
function heredocOf(line) {
  const cleaned = line
    .replace(/\$\(\((?:[^()]|\([^()]*\))*\)\)/g, '')
    .replace(/<<</g, '')
    .replace(/"(?:[^"\\$]|\\.|\$(?!\())*"/g, '""')
    .replace(/(?<!<<-?\s*)'[^']*'/g, "''");
  const m = cleaned.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_]\w*))/);
  if (!m) return null;
  const tag = m[1] ?? m[2] ?? m[3];
  let script = null;
  for (const p of splitCommand(line)) {
    const w = commandWords(p);
    // A shell anywhere in the command, as in docker exec -i web bash, or a .sh file the body is written to.
    if (w.some((x) => SHELLS.includes(basename(x))) && !w.includes('-c')) script = 'shell';
    else if (/>\s*\S+\.(sh|bash|zsh)\b/.test(p)) script = 'shell';
    // Another program that reads a script, with or without options, such as node --input-type=module.
    // Another program that reads its script from the heredoc: no script file after its options, or
    // a lone -, as in node --input-type=module or python3 -u -. node fill.mjs <<EOF gives fill.mjs data.
    else if (!script) {
      const at = w.findIndex((x) => /^(python[\d.]*|node|ruby|perl|php|deno|bun|osascript|swift|lua|Rscript)$/.test(basename(x)));
      if (at >= 0 && !runsScriptFile(w.slice(at + 1))) script = 'program';
    }
  }
  // The end line is the tag alone, or the tag and what closes the command, such as EOF)".
  return { script, end: new RegExp(`^${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`) };
}

/**
 * The commands a brief names: each command line of a shell code block, kind "block", and each
 * inline code span that reads as a command, kind "inline". A heredoc body, such as a commit
 * message, is not a command, unless a shell runs it or it never ends. A brief that is a shell
 * script, such as run.sh, is read as one code block.
 */
function commandsIn(text, firstLine, file, known) {
  const found = [];
  const prose = [];
  const scriptFile = SCRIPT_FILE.test(file);
  let fence = scriptFile ? { char: '', length: Infinity, shell: true, prompt: false } : null;
  let heredoc = null;
  let held = [];
  let shown = [];
  let closing = false;
  let pending = '';
  let pendingLine = 0;
  // A script's lines, and a heredoc body a shell runs, run inside one call, so they are checked for
  // what they delete and reach, not against the allow rules: kind "script".
  const push = (command, lineNo, extra = {}) => found.push({ command: command.trim().replace(/\s+/g, ' '), where: `${file}:${lineNo}`, kind: scriptFile ? 'script' : 'block', ...extra });

  /** Reads one line of a shell block: joins continued lines, and follows heredocs. */
  const shellLine = (l, lineNo) => {
    if (heredoc) {
      if (heredoc.end.test(l.trim())) {
        heredoc = null;
        held = [];
        closing = true;
        return;
      }
      if (heredoc.script === 'shell') {
        if (l.trim() && !l.trim().startsWith('#')) push(l, lineNo, { kind: 'script' });
      } else held.push({ text: l, lineNo });
      return;
    }
    let body = l.replace(/^\s*\$\s+/, '');
    // The line after a heredoc in $(...) closes it, such as )" &&: what follows is a new command.
    if (closing) {
      closing = false;
      body = body.replace(/^\s*\)["']?\s*(&&|\|\||;)?\s*/, '');
    }
    if (!pending && (!body.trim() || body.trim().startsWith('#'))) return;
    if (!pending) pendingLine = lineNo;
    pending += body.replace(/\\$/, ' ');
    if (body.endsWith('\\')) return;
    heredoc = heredocOf(pending);
    push(pending, pendingLine, heredoc?.script === 'program' ? { opaque: true } : {});
    pending = '';
  };

  /** Whether a line starts with a command: a path, or a name this machine has or the needs file names. */
  const startsWithCommand = (line) => {
    const name = commandWords(line)[0] ?? '';
    return /^(\.{0,2}\/|~\/)\S/.test(words(line).find((x) => !/^[A-Za-z_]\w*=/.test(x)) ?? '') || (/^[a-z][a-z0-9._+-]*$/.test(name) && (known.has(name) || onPath(name) !== null));
  };

  /** Ends a block: a heredoc that never ends swallows nothing, so its lines are read as commands. */
  const endBlock = () => {
    if (fence?.prompt) {
      // A terminal block with prompts holds commands only after them; one with none holds only commands.
      const prompted = shown.some((s) => /^\s*[$%]\s+/.test(s.text));
      for (const s of shown) {
        const m = s.text.match(/^\s*[$%]\s+(.*)$/);
        if (m) shellLine(m[1], s.lineNo);
        // With no prompt, a line is a command when it starts with one; ===== 12 passed ===== is output.
        else if (pending || heredoc || (!prompted && (startsWithCommand(s.text) || SHELL_START.test(s.text.trim()) || (GROUP_START.test(s.text.trim()) && startsWithCommand(s.text.trim().replace(GROUP_START, '')))))) shellLine(s.text, s.lineNo);
      }
    }
    if (heredoc) for (const h of held) push(h.text, h.lineNo);
    if (pending) push(pending, pendingLine);
    fence = null;
    heredoc = null;
    held = [];
    shown = [];
    pending = '';
    closing = false;
  };

  text.split('\n').forEach((raw, i) => {
    const lineNo = firstLine + i;
    const l = scriptFile ? raw : unquote(raw);
    const marker = scriptFile ? null : l.match(FENCE);
    if (fence) {
      prose.push('');
      if (closes(marker, fence)) return endBlock();
      // A shorter fence line inside a longer fence only shows a fence.
      if (!fence.shell || marker) return;
      if (fence.prompt) shown.push({ text: l, lineNo });
      else shellLine(l, lineNo);
      return;
    }
    if (marker) {
      const tag = marker[2].toLowerCase();
      fence = { char: marker[1][0], length: marker[1].length, shell: SHELL_FENCES.includes(tag) || PROMPT_FENCES.includes(tag), prompt: PROMPT_FENCES.includes(tag) };
      prose.push('');
      return;
    }
    prose.push(l);
  });
  if (fence) endBlock();
  const rest = prose.join('\n');
  // A span opens with a run of backticks and closes with a run of the same length, as in markdown.
  for (const m of rest.matchAll(/(?<!`)(`+)(?!`)([\s\S]+?)(?<!`)\1(?!`)/g)) {
    const span = m[2].trim().replace(/\s+/g, ' ');
    // The sentence before the span, back to the last full stop or blank line.
    // Only the last 300 characters are read. After a list joiner, as in run `a`, then `b`, the
    // spans and joiners are dropped so the words before `a` count for `b` too.
    const before = rest.slice(Math.max(0, m.index - 300), m.index).split(/[.!?](?:\s|$)|\n\s*\n/).pop();
    const sentence = before.replace(/(`[^`]*`[\s,]*(?:(?:and|or|then)\s+)*)+$/, '');
    if (!looksLikeCommand(span, known, sentence)) continue;
    const lineNo = firstLine + rest.slice(0, m.index).split('\n').length - 1;
    found.push({ command: span, where: `${file}:${lineNo}`, kind: 'inline' });
  }
  return found;
}

const sameCommand = (a, b) => a.trim().replace(/\s+/g, ' ') === b.trim().replace(/\s+/g, ' ');

/** Whether a command runs `forbidden`, alone or as one of its parts. */
function runsCommand(command, forbidden) {
  const f = forbidden.trim().replace(/\s+/g, ' ');
  return sameCommand(command, f) || splitCommand(command).some((p) => {
    const plain = p.replace(/\s+/g, ' ');
    return plain === f || plain.startsWith(`${f} `) || commandWords(p).join(' ') === f || commandWords(p).join(' ').startsWith(`${f} `);
  });
}

const ASK = 'Allow it in the brief, or change the plan so the run does not need it?';

function deleteCheck(entry, permissions, rules) {
  const subject = `step "${entry.step}" deletes ${entry.path} with \`${entry.command}\`, because ${entry.why}`;
  let v = verdict(entry.command, permissions, rules, { exact: true });
  if (permissions.tool === 'codex') {
    const target = fixedPart(entry.path);
    const roots = writableRoots(permissions);
    if (target === null) {
      v = { runs: false, why: `cannot tell where ${entry.path} points, so cannot tell whether Codex's sandbox can write it`, fix: 'write the path out, or with ~, $HOME or $TMPDIR only' };
    } else if (!roots.some((root) => target === root || target.startsWith(`${root}/`))) {
      v = { runs: false, why: `${entry.path} is outside the folders Codex's sandbox can write`, fix: 'add the folder to "writable" and to the run\'s --add-dir, or run this delete here after the run' };
    }
  }
  // The delete guard judges each shell delete during a Claude run, so ask it now. Its yes needs no
  // yes from the author, and nobody can answer its no. A path the run has yet to make counts as there.
  const removes = splitCommand(entry.command).map((part) => deletes(part)).filter(Boolean);
  const files = removes.filter((r) => r.endsWith('deletes files'));
  if (permissions.tool !== 'codex' && files.length > 0) {
    const refused = reasonAgainst(entry.command, { cwd: process.cwd(), env: process.env, exists: true });
    if (refused) {
      return fail(`the delete guard refuses it: ${refused}`,
        'take it out of the brief, and let the report give the author the path, the reason and the command; put the run\'s own working files in ~/Dev/scratch/<project>/<task>/, where it deletes without asking');
    }
    if (files.length === removes.length) return v.runs ? pass('the delete guard and the permissions let it run, so it needs no yes') : fail(v.why, v.fix);
  }
  // Before the author is asked, say whether the command would also be refused, so one answer settles both.
  if (!entry.approved) {
    const also = v.runs ? '' : `; also, ${v.why}`;
    return fail(`not approved yet: ${subject}${also}`, `ask the author: ${subject}. ${ASK} On yes, put their words in "approved" and list the delete in the brief${v.runs ? '' : `, and ${v.fix}`}; on no, change the plan and take this entry out`);
  }
  if (!v.runs) return fail(`approved, but ${v.why}`, v.fix);
  return pass(`approved ("${entry.approved.length > 60 ? `${entry.approved.slice(0, 57)}...` : entry.approved}"), and the permissions let it run`);
}

function listedCommandCheck(entry, permissions, rules) {
  const v = verdict(entry.command, permissions, rules);
  if (entry.forbidden) {
    if (v.runs) return warn('the brief forbids it, but the run\'s permissions let it run', `add a deny rule for it, such as ${suggestRule(splitCommand(entry.command)[0] ?? entry.command, false)}, so a slip cannot run it`);
    return pass('forbidden, and the permissions refuse it');
  }
  if (deletesIn(entry.command).removes) return fail('a delete listed under "commands"', 'list it under "deletes", with the path it deletes, why, the step and the author\'s words');
  const outside = splitCommand(entry.command).map(reachesOutside).find(Boolean);
  const reasons = [outside, v.runs ? null : v.why].filter(Boolean);
  if (reasons.length === 0) return pass(entry.approved ? 'approved, and the permissions let it run' : 'the permissions let it run, and it stays inside the project');
  const subject = `step "${entry.step}" runs \`${entry.command}\`, because ${entry.why}; ${reasons.join('; ')}`;
  if (!entry.approved) return fail(`not approved yet: ${subject}`, `ask the author: ${subject}. ${ASK} On yes, put their words in "approved"${v.runs ? '' : ` and ${v.fix}`}; on no, change the plan and take this entry out`);
  if (!v.runs) return fail(`approved, but ${v.why}`, v.fix);
  return pass(`approved, ${outside}, and the permissions let it run`);
}

/** Checks the commands the briefs name: each delete and each command that would block must be listed. */
function briefCommandChecks(needs, rules) {
  const permissions = needs.permissions;
  const listed = [...list(needs.commands), ...list(needs.deletes)];
  const firstWords = [...rules.allow, ...rules.ask, ...rules.deny].map((r) => r.pattern?.split(/[\s:*]/)[0]);
  const known = new Set([...KNOWN_COMMANDS, ...firstWords, ...listed.map((l) => commandWords(l.command ?? '')[0])].filter(Boolean));
  const checks = [];
  const found = [];
  for (const raw of list(needs.briefs)) {
    const e = typeof raw === 'string' ? { path: raw } : raw;
    const path = home(e.path);
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      checks.push({ label: `brief ${e.path}`, run: () => fail(`cannot read it: ${err.code ?? err.message}`, 'fix the path in "briefs"') });
      continue;
    }
    const part = e.section ? sectionOf(text, e.section) : { text, firstLine: 1 };
    if (!part) {
      checks.push({ label: `brief ${e.path}`, run: () => fail(`no heading starts with "${e.section}"`, 'fix "section", or leave it out to read the whole file') });
      continue;
    }
    found.push(...commandsIn(part.text, part.firstLine, basename(path), known));
  }
  const forbidden = list(needs.commands).filter((c) => c.forbidden);
  const seen = new Set();
  let quiet = 0;
  // The folder each file's commands run in, moved by cd and pushd lines in code blocks and scripts.
  const folders = new Map();
  for (const f of found) {
    const file = f.where.replace(/:\d+$/, '');
    const start = folders.has(file) ? folders.get(file) : process.cwd();
    // A span in prose is checked where the run starts and moves no folder.
    const moved = f.opaque ? { removes: null, base: start } : deletesIn(f.command, f.kind === 'inline' ? process.cwd() : start);
    if (f.kind !== 'inline') folders.set(file, moved.base);
    const key = `${f.kind} ${f.command} ${start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = `command ${f.command}`;
    // A code block tells the run to run its commands, so one listed as forbidden would be refused halfway.
    const clash = f.kind === 'block' && forbidden.find((c) => runsCommand(f.command, c.command));
    if (clash) {
      checks.push({ label, run: () => fail(`${f.where} runs it in a code block, but "commands" lists \`${clash.command}\` as forbidden, so the run would be refused halfway`, `ask the author whether the run may run it. ${ASK} On yes, list it with why, step and their words in "approved" instead; on no, take it out of the brief`) });
      continue;
    }
    if (listed.some((l) => sameCommand(l.command, f.command) && (!f.opaque || l.approved))) continue;
    if (f.opaque) {
      checks.push({ label, run: () => fail(`${f.where} gives a program a script on standard input, which the probe cannot read`, 'put the script in a named file and list what it deletes and what it reaches; or ask the author to read it, and list this exact command under "commands" with why, step and their words in "approved"') });
      continue;
    }
    const parts = splitCommand(f.command);
    const removes = moved.removes;
    const outside = parts.map(reachesOutside).find(Boolean);
    // A line of a script runs inside the call that starts the script, so only that call needs a rule.
    // Codex has no allow rules, but its sandbox still refuses a git write inside a script.
    const v = f.kind === 'script' && permissions.tool !== 'codex' ? { runs: true } : verdict(f.command, permissions, rules, { exact: Boolean(removes) });
    if (!removes && !outside && v.runs) {
      quiet++;
      continue;
    }
    if (removes) {
      checks.push({
        label,
        run: () => fail(`${f.where} names a delete (${removes}) that "deletes" does not list`, `ask the author what it deletes and why. ${ASK} On yes, list it under "deletes" with path, why, step, this command and their words in "approved"; if the brief only forbids it, list it under "commands" with "forbidden": true`),
      });
      continue;
    }
    const why = [outside, v.runs ? null : v.why].filter(Boolean).join('; ');
    checks.push({
      label,
      run: () => fail(`${f.where}: ${why}`, `ask the author whether the run may run it. ${ASK} On yes, list it under "commands" with why, step and their words in "approved"${v.runs ? '' : `, and ${v.fix}`}; if the brief only forbids it, list it with "forbidden": true`),
    });
  }
  const files = list(needs.briefs).length;
  checks.unshift({ label: 'briefs', run: () => pass(`read ${files} file${files === 1 ? '' : 's'}: ${seen.size} commands named, ${quiet} run without a prompt and stay inside the project`) });
  return checks;
}

function blockingChecks(needs, unattended) {
  const checks = [];
  const permissions = needs.permissions;
  if (unattended && !('deletes' in needs)) {
    checks.push({ label: 'deletes', run: () => fail('an unattended run must say what it will delete, and the author must approve each delete before it starts', 'list each delete under "deletes" with path, why, step and command, and for a tool\'s own delete the author\'s words in "approved", as references/blocking.md says; write "deletes": [] when the run deletes nothing, its own scratch files included') });
  }
  if (unattended && (!permissions || list(needs.briefs).length === 0)) {
    const what = !permissions ? 'no "permissions" key' : 'no brief in "briefs"';
    checks.push({ label: 'blocking commands', run: () => fail(`${what}, so commands that would stop the run halfway are not checked`, 'add "permissions" with the run\'s tool and its allow and deny lists, and "briefs" with each brief the run reads, as references/blocking.md says') });
  }
  if (!permissions) return checks;
  const rules = loadRules(permissions);
  for (const problem of rules.problems) checks.push({ label: 'permissions', run: () => fail(problem, 'fix the path in "permissions.settings", or leave "settings" out to read the usual files') });
  // A rule that lets the run start any command through a shell or a wrapper hides those commands.
  for (const rule of rules.allow) {
    const first = rule.pattern?.split(/[\s:]/)[0];
    if (rule.pattern === null || rule.pattern === '*' || (OPEN_DOORS.includes(first) && !/^command -[vV]\b/.test(rule.pattern))) {
      checks.push({ label: `permissions ${rule.text}`, run: () => warn(`${rule.text} in ${rule.source} lets the run start any command through ${first ?? 'Bash'}, so a delete or a push behind it is not checked`, `allow the exact commands the brief runs instead, or name each script the run starts under "briefs" and keep the rule to that script`) });
    }
  }
  for (const entry of list(needs.deletes)) checks.push({ label: `delete ${entry.path}`, run: () => deleteCheck(entry, permissions, rules) });
  for (const entry of list(needs.commands)) checks.push({ label: `command ${entry.command}`, run: () => listedCommandCheck(entry, permissions, rules) });
  if ('briefs' in needs) checks.push(...briefCommandChecks(needs, rules));
  return checks;
}

// ---------- the chat that starts the run ----------
// The chat starts the jobs, reads their results and writes the report, so a popup in the chat
// stops the run as surely as one in a job. These checks read the chat's mode and its ask rules.

const MODE_NAMES = { default: 'Manual', acceptEdits: 'Accept edits', plan: 'Plan', auto: 'Auto', bypassPermissions: 'Bypass permissions', dontAsk: "Don't ask" };
const RUNS_ALONE = ['auto', 'bypassPermissions', 'dontAsk'];

/**
 * What a chat's log says about its mode: { mode, stale } from its last message that names one,
 * { background } for a run that is refused instead of asked, or null when nothing can be read.
 * Approving a plan changes the mode without naming the new one, so the last mode is then stale.
 */
function readChatLog(id) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  try {
    const log = readdirSync(projects).map((folder) => join(projects, folder, `${id}.jsonl`)).find((path) => existsSync(path));
    if (!log) return null;
    let stale = false;
    for (const row of readFileSync(log, 'utf8').split('\n').reverse()) {
      if (!/"(permissionMode|plan_mode_exit|entrypointInherited)"/.test(row)) continue;
      let entry;
      try {
        entry = JSON.parse(row);
      } catch {
        continue; // the log's last row may be half written
      }
      if (entry.entrypointInherited === true) return { background: true };
      if (entry.attachment?.type === 'plan_mode_exit') stale = true;
      if (typeof entry.permissionMode === 'string') return { mode: entry.permissionMode, stale };
    }
  } catch {
    // an unreadable log says nothing, and the check then fails
  }
  return null;
}

const NO_POPUPS_HERE = 'a background run is refused instead of asked, so it has no popup to wait at';

function chatModeCheck(log, given) {
  if (!given && log?.background) return skip(NO_POPUPS_HERE);
  const again = 'then run the probe again with --chat-mode and the mode the app reports now, or after their next message';
  const mode = given ?? log?.mode;
  if (!mode) return fail('cannot read the mode of this chat, so it may stop at a popup', `read it with the app's session tool, ${again}`);
  const name = MODE_NAMES[mode] ?? mode;
  if (!given && log.stale) return fail(`a plan was approved after the last mode in this chat's log (${name}), so its mode now is not known`, `read it with the app's session tool, ${again}`);
  return RUNS_ALONE.includes(mode)
    ? pass(`this chat is in ${name} mode`)
    : fail(`this chat is in ${name} mode, so it stops at a popup before most commands, and nobody can answer during the run`, `ask the author to pick Auto in the mode selector under the message box, ${again}`);
}

/** An ask rule shows a popup in Auto mode too. */
function chatAskRules(log, given) {
  if (!given && log?.background) return skip(NO_POPUPS_HERE);
  const rules = loadRules({ tool: 'claude' });
  if (rules.problems.length) return fail(`${rules.problems.join('; ')}, so the ask rules of this chat are not known`, 'fix the settings file, then run the probe again');
  const cleanUp = rules.ask.filter((r) => ['rm x', 'rm -r x', 'rm -rf x', 'rm --recursive x'].some((c) => ruleCovers(r, c, true)));
  const named = (found) => found.map((r) => `${r.text} in ${r.source}`).join(', ');
  if (cleanUp.length) return fail(`these rules show a popup in Auto mode too, so this chat stops when it deletes its own scratch files: ${named(cleanUp)}`, 'ask the author to remove them: a chat may not loosen its own permissions');
  const others = [...rules.ask, ...rules.askOtherTools];
  if (others.length) return warn(`these rules show a popup in Auto mode too: ${named(others)}`, 'never use what they cover during the run: put it in the report for the author');
  return pass('no ask rule can stop this chat');
}

function chatChecks(mode, given) {
  if (process.env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli') return [{ label: 'chat mode', run: () => skip(NO_POPUPS_HERE) }];
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (id || given) {
    let log;
    const read = () => (log === undefined ? (log = id ? readChatLog(id) : null) : log);
    return [{ label: 'chat mode', run: () => chatModeCheck(read(), given) }, { label: 'chat ask rules', run: () => chatAskRules(read(), given) }];
  }
  // A launcher that clears the environment hides the chat, so the chat itself must run the attended probe.
  if (mode === 'unattended') return [{ label: 'chat mode', run: () => skip('no chat found here; the attended probe checks it, run from the chat') }];
  return [{ label: 'chat mode', run: () => warn('no chat found, so its mode and ask rules are not checked', 'when a chat starts or watches this run, run the probe from that chat too') }];
}

// ---------- plan and run ----------

function planChecks(needs, mode, ctx, state, usedOverride, loaded, chatMode) {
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
  const answer = m ? tableAnswer(m, loaded) : null;
  const toolOf = (e) => (e.tool && loaded?.picker ? loaded.picker.toolName(loaded.table, e.tool) : null);
  // A fallback the tables give only once another tool runs out: that tool's windows decide.
  const outTool = m?.authorAsked ? null : answer?.choice?.onlyWhenOut ?? null;
  const missing = outTool === 'Codex' && !onPath('codex');
  const watched = missing || (outTool !== null && list(needs.usage).some((e) => toolOf(e) === outTool));
  if (missing) add(rest, 'fallback ' + answer.choice.model, () => pass('Codex executable is missing'));
  const unattended = mode === 'unattended' || needs.run?.unattended === true;
  if (m) add(rest, `model ${m.tier} ${m.role}, attempt ${m.attempt ?? 1}`, () => modelCheck(m, answer, loaded, watched));
  // The steps of a run cost at least the table's cost per step each, in the model's tool's windows.
  const choice = answer?.choice;
  const custom = m?.authorAsked && choice && !matchesChoice(m, choice, loaded.picker);
  const cost = custom ? undefined : choice?.costPerStep;
  const fromTable = needs.steps && cost !== undefined
    ? { tool: answer.choice.tool, percent: cost * needs.steps, basis: `${needs.steps} steps × ${shownPercent(cost)} % per step, from the role table` }
    : null;
  let condition = null;
  const windows = list(needs.usage);
  const forModel = (window) => !window.tool || toolOf(window) === toolOf(m);
  if (custom && !windows.some(forModel)) {
    add(rest, 'usage ' + m.tool, () => (unattended ? fail : warn)('the step estimate is unknown', 'set estimateHigh in a usage window for ' + m.tool));
  }
  for (const [index, window] of windows.entries()) {
    const first = index === 0;
    const weekChecked = window.tool?.toLowerCase() === 'codex' && window.pattern?.includes('5-hour window')
      && windows.some((other) => other !== window && other.tool?.toLowerCase() === 'codex'
        && other.command === window.command && other.pattern?.includes('weekly window'));
    const e = { ...window, weekChecked, custom: custom && forModel(window) };
    const own = fromTable && toolOf(e) === fromTable.tool ? fromTable : null;
    if (outTool && toolOf(e) === outTool) {
      if (missing) continue;
      // The tool has run out when one more step of the first choice no longer fits, as LIMITS
      // in executors.md says: while one fits, that step goes to the first choice.
      const firstChoice = loaded.picker.pick(loaded.table, { tier: m.tier, role: m.role, attempt: m.attempt ?? 1 }).choice;
      const estimate = { tool: outTool, percent: firstChoice.costPerStep, basis: `one step of ${loaded.picker.describe(firstChoice)}, from the role table` };
      condition ??= { tool: outTool, first: loaded.picker.describe(firstChoice), estimate, readings: [] };
      add(rest, `usage ${e.name ?? 'window'}`, () => outWindow(e, first ? usedOverride : undefined, unattended, first, condition));
      continue;
    }
    add(rest, `usage ${e.name ?? 'window'}`, () => usageWindow(e, first ? usedOverride : undefined, unattended, first, own));
  }
  if (condition) add(rest, `fallback ${answer.choice.model}`, () => fallbackCheck(condition));
  if (unattended) add(rest, 'run limits', () => runLimits(needs.run ?? {}));
  if (needs.sleep === true || unattended) add(rest, 'sleep', () => sleepSettings());
  if (unattended || needs.run) for (const c of chatChecks(mode, chatMode)) add(rest, c.label, c.run);
  for (const c of blockingChecks(needs, unattended)) add(rest, c.label, c.run);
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
    else if (a === '--chat-mode') {
      opts.chatMode = argv[++i];
      if (!Object.hasOwn(MODE_NAMES, opts.chatMode ?? '')) return { error: `--chat-mode is one of ${Object.keys(MODE_NAMES).join(', ')}` };
    }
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
  model: { fields: { tier: 'tier', role: 'role', tool: 'string', attempt: 'count', name: 'string', effort: 'string', authorAsked: 'true' }, required: ['tier', 'role', 'tool', 'name'] },
  permissions: { fields: { tool: 'runner', allow: 'list', deny: 'list', settings: 'list', writable: 'list' }, required: ['tool'] },
  briefs: { list: true, short: 'path', fields: { path: 'string', section: 'string' }, required: ['path'] },
  deletes: { list: true, fields: { path: 'string', why: 'string', step: 'string', command: 'string', approved: 'string' }, required: ['path', 'why', 'step', 'command'] },
  commands: { list: true, fields: { command: 'string', why: 'string', step: 'string', approved: 'string', forbidden: 'true' }, required: ['command'], without: { forbidden: ['approved'] } },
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
    case 'true':
      return value === true ? null : 'true';
    case 'runner':
      return value === 'claude' || value === 'codex' ? null : 'claude or codex';
    case 'list':
      return Array.isArray(value) && value.every(isString) ? null : 'a list of strings, which may be empty';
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
  // Deletes and commands are judged against the run's permissions, so they need that key.
  for (const key of ['briefs', 'deletes', 'commands']) {
    if (key in needs && !needs.permissions) problems.push(`${key} needs a permissions key, which says what the run may run`);
  }
  const p = needs.permissions;
  if (p && typeof p === 'object') {
    if (p.tool === 'codex' && ['allow', 'deny', 'settings'].some((f) => f in p)) problems.push('permissions: allow, deny and settings are for claude; Codex runs every command in its sandbox, so list "writable" folders instead');
    if (p.tool === 'claude' && 'writable' in p) problems.push('permissions: writable is for codex; for claude, list allow and deny rules');
  }
  list(needs.commands).forEach((c, i) => {
    if (c && typeof c === 'object' && !c.forbidden && !(c.why && c.step)) problems.push(`commands[${i}] needs why and step, or "forbidden": true when the brief only forbids it`);
  });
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
  const checks = planChecks(needs, opts.mode, ctx, state, opts.usedOverride, loaded, opts.chatMode);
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

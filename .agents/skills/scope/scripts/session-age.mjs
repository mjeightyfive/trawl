// Prints one line on how old this Claude Code session is: when it started, how long ago, and
// how many distinct UTC clock hours hold at least one entry. It reads only the transcript of the
// session that CLAUDE_CODE_SESSION_ID names, and from it only the `timestamp` field of each line:
// a transcript holds the whole conversation, and none of it is printed. When a step fails it
// prints "session age unknown: <why>". It exits 0 either way.
//
//   node session-age.mjs [--now <ISO time>]

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MINUTE = 60 * 1000;

function configDir(env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir && dir.trim() ? dir : join(homedir(), '.claude');
}

/** The first <config>/projects/*\/<id>.jsonl, or null. An id that could leave the folder matches nothing. */
function findTranscript(dir, id) {
  if (id === '.' || id === '..' || /[/\\]/.test(id)) return null;
  const projects = join(dir, 'projects');
  let folders;
  try {
    folders = readdirSync(projects, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const file = join(projects, folder.name, `${id}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Every valid `timestamp` in the transcript, as milliseconds. Other fields are never kept. */
function readTimes(file) {
  const times = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const stamp = entry && typeof entry === 'object' ? entry.timestamp : undefined;
    if (typeof stamp !== 'string') continue;
    const ms = Date.parse(stamp);
    if (!Number.isNaN(ms)) times.push(ms);
  }
  return times;
}

function age(argv, env, clock) {
  const nowAt = argv.indexOf('--now');
  const now = nowAt === -1 ? clock : Date.parse(argv[nowAt + 1] ?? '');
  if (Number.isNaN(now)) return 'session age unknown: --now is not a time';

  const id = env.CLAUDE_CODE_SESSION_ID;
  if (!id) return 'session age unknown: no CLAUDE_CODE_SESSION_ID';
  const file = findTranscript(configDir(env), id);
  if (!file) return 'session age unknown: no transcript for this session';
  let times;
  try {
    times = readTimes(file);
  } catch {
    return 'session age unknown: no transcript for this session';
  }
  if (times.length === 0) return 'session age unknown: no timestamps in the transcript';

  const first = times.reduce((a, b) => (b < a ? b : a));
  const start = Math.floor(first / MINUTE) * MINUTE;
  const minutes = Math.max(0, Math.floor((now - start) / MINUTE));
  const hours = new Set(times.map((t) => new Date(t).toISOString().slice(0, 13))).size;
  const startText = `${new Date(start).toISOString().slice(0, 16)}Z`;
  const ago = `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`;
  return `session started ${startText}, ${ago}, ${hours} ${hours === 1 ? 'hour' : 'hours'} of activity`;
}

console.log(age(process.argv.slice(2), process.env, Date.now()));

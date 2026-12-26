#!/usr/bin/env node
// Refuses a shell command that deletes files outside the scratch folder. It never shows a popup:
// it answers "deny" with a reason, or it says nothing and the normal permission rules decide.
//
// Allowed: anything inside a task folder, ~/Dev/scratch/<project>/<task>/, and a file of the
// chat's own project that git can bring back. When the guard cannot tell what a delete would hit,
// it refuses and says how to write the command. references/unattended-writes.md has the rules.
//
// It runs as a PreToolUse hook from the user's settings, from a copy that no branch switch moves:
//   cp skills/preflight/scripts/guard-deletes.mjs ~/.claude/hooks/guard-deletes.mjs
// Copy it again after each change here. The preflight probe asks this file about each delete a run
// plans, and gives the hook's answer only while the copy is current.
//
// How it reads a command: parse() splits the text into steps, and execute() follows them. A step
// that may not run, such as one after && or in an if, leaves two possible states, and a delete
// must be fine in every one of them. A state is what each variable can hold and which folder the
// shell can be in.
import { spawnSync } from 'node:child_process';
import { globSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Marks inside an expanded word: a value the guard cannot know, and an unquoted * ? [ or {.
const UNKNOWN = '\uE000';
const GLOB = '\uE001';
const SPECIAL = /[\uE000\uE001]/;
// The folders macOS clears by itself.
const SYSTEM_TEMP = ['/private/tmp', '/private/var/folders'];
// The most values one word or variable is followed through.
const MOST = 2000;

const DELETERS = new Set(['rm', 'grm', 'rmdir', 'grmdir', 'unlink', 'gunlink', 'srm', 'shred', 'trash', 'rimraf', 'del-cli']);
// A command without one of these words deletes nothing the guard knows, so it is not read at all.
const DELETE_WORD = /(?<![a-z0-9])(g?rm|g?rmdir|g?mv|g?unlink|srm|shred|trash|trashes|rimraf|del|del-cli|delete|clean|remove|diskutil|osascript)(?![a-z0-9])/i;
const RESERVED = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'always']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
// Words that run the command after them, with the options that take a value.
const RUNNERS = {
  sudo: ['-u', '-g', '-C', '-h', '-p'], doas: ['-u', '-C'], nice: ['-n'], caffeinate: ['-t', '-w'], env: ['-u', '-C', '-S'],
  command: [], builtin: [], exec: ['-a'], nohup: [], time: ['-o', '-f'], noglob: [], nocorrect: [], timeout: ['-s', '-k'], gtimeout: ['-s', '-k'],
  corepack: [], npx: ['-p', '--package'], bunx: [], stdbuf: ['-i', '-o', '-e'], setsid: [], '-': [],
};
// Commands that do not fail in practice, so what follows && after them runs.
const SURE = new Set(['echo', 'printf', 'true', ':', 'set', 'export', 'pwd', 'date', 'sleep', 'setopt', 'unsetopt', 'shopt', 'unset', 'trap']);
// Commands whose printed paths the guard can follow into a variable or a loop.
const PRINTS = /^\s*(find|gfind|fd|ls|echo|printf|grep|rg|dirname|basename)\s/;
// The options of a tool that take the next word as their value.
const VALUES = {
  ssh: ['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w'],
  rsync: ['-e', '--rsh', '-f', '--filter', '--exclude', '--include', '--exclude-from', '--include-from', '--files-from', '--log-file', '--log-file-format', '--bwlimit', '--partial-dir', '-T', '--temp-dir', '--timeout', '--contimeout', '--port', '--out-format', '--chmod', '--chown', '--usermap', '--groupmap', '--link-dest', '--compare-dest', '--copy-dest', '--backup-dir', '--suffix', '--max-size', '--min-size', '--rsync-path', '--info', '--debug', '--max-delete', '-B', '--block-size', '-M', '--remote-option', '--password-file', '--address', '--sockopts'],
  packages: ['--filter', '-F', '--filter-prod', '--reporter', '--loglevel', '--config', '-w', '--workspace', '--package', '-p', '--registry'],
  fd: ['-e', '--extension', '-t', '--type', '-d', '--max-depth', '--min-depth', '--exact-depth', '-E', '--exclude', '-j', '--threads', '-S', '--size', '--changed-within', '--changed-before', '-o', '--owner', '-c', '--color', '--base-directory', '--search-path', '--ignore-file', '--max-results', '--batch-size'],
  xargs: ['-I', '-J', '-n', '-P', '-L', '-s', '-E', '-R', '-S', '-d', '-a'],
};

/** A delete that must not run. Its message is what the agent reads. */
class Refused extends Error {}
const refuse = (reason) => {
  throw new Refused(reason);
};

// ---------- reading shell text ----------

/** The name that ends a heredoc, read right after its <<, and how it was written. */
function heredocName(text) {
  const [all, name] = text.match(/^[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+)/) ?? ['', ''];
  return { length: all.length, delimiter: name.replace(/['"\\]/g, ''), quoted: /['"\\]/.test(name) };
}

/** The lines of a heredoc that starts at `i`, and the index of the line after it. */
function heredocText(text, i, { delimiter, dashes }) {
  const lines = [];
  while (i < text.length) {
    const end = text.indexOf('\n', i);
    const line = text.slice(i, end < 0 ? text.length : end);
    i = end < 0 ? text.length : end + 1;
    if ((dashes ? line.replace(/^\t+/, '') : line) === delimiter) break;
    lines.push(line);
  }
  return { body: lines.join('\n'), next: i };
}

/**
 * The index of the bracket that closes the one at `open`, or the end of the text. Quotes, comments
 * and heredocs are skipped. In arithmetic, << is a sum, and inside "${ }" an apostrophe is a letter.
 */
function closing(text, open, [left, right], { arithmetic = false, quoted = false } = {}) {
  let depth = 0;
  const waiting = [];
  const script = left === '(' && !arithmetic;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (script && ch === '#' && /[\s;(]/.test(text[i - 1])) i = (text.indexOf('\n', i) + 1 || text.length + 1) - 2;
    else if (script && text.startsWith('<<<', i)) i += 2;
    else if (script && text.startsWith('<<', i)) {
      const dashes = text[i + 2] === '-';
      i += dashes ? 3 : 2;
      const name = heredocName(text.slice(i, i + 300));
      waiting.push({ ...name, dashes });
      i += name.length - 1;
    } else if (ch === '\n' && waiting.length) {
      for (const h of waiting.splice(0)) i = heredocText(text, i + 1, h).next - 1;
    } else if (ch === "'" && !quoted) i = (text.indexOf("'", i + 1) + 1 || text.length) - 1;
    else if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++;
        else if (text.startsWith('$(', i)) i = closing(text, i + 1, '()', { arithmetic: text[i + 2] === '(' });
        else if (text.startsWith('${', i)) i = closing(text, i + 1, '{}', { quoted: true });
      }
    } else if (ch === left) depth++;
    else if (ch === right && --depth === 0) return i;
  }
  return text.length;
}

/** The scripts that $( ) and backticks run in text the shell expands, such as an unquoted heredoc. */
function substitutions(text) {
  const scripts = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') {
      let end = i + 1;
      while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
      scripts.push(text.slice(i + 1, end));
      i = end;
    } else if (text.startsWith('$(', i)) {
      const arithmetic = text[i + 2] === '(';
      const end = closing(text, i + 1, '()', { arithmetic });
      if (!arithmetic) scripts.push(text.slice(i + 2, end));
      i = end;
    }
  }
  return scripts;
}

/**
 * Splits shell text into steps: { open } and { close } for a subshell, { fn } for the start of a
 * function, or a command with its `words`, the operator `before` and `after` it, the `scripts`
 * that $( ) and backticks run, and the text it reads from a heredoc. A word is a list of parts:
 * text, { name } for a variable, or { part: UNKNOWN }.
 */
function parse(text) {
  const steps = [];
  const waiting = []; // heredocs whose text starts on the next line
  let command = null;
  let word = null;
  let skipNext = false; // the next word is the file of a redirection
  let before = '';
  const cmd = () => (command ??= { words: [], scripts: [], stdin: null, before, after: '' });
  const add = (part) => {
    cmd();
    word ??= [];
    word.push(part);
  };
  const endWord = () => {
    if (word === null) return;
    if (skipNext) {
      skipNext = false;
      // Writing or reading a file can fail. What <( ) prints can be followed.
      if (!/^(\/dev\/null|\d)$/.test(literal(word) ?? '')) command.redirects = true;
      command.feed ??= word.find((p) => p.script)?.script;
    } else cmd().words.push(word);
    word = null;
  };
  const endCommand = (operator) => {
    endWord();
    skipNext = false;
    if (command) {
      command.after = operator;
      // function name { ... }
      if (literal(command.words[0]) === 'function' && command.words[1]) {
        steps.push({ fn: literal(command.words[1]) });
        command.words = command.words.slice(2);
        command.before = '';
      }
      steps.push(command);
    }
    if (command || operator !== '\n') before = operator;
    command = null;
  };
  const backticks = (i) => {
    let end = i + 1;
    while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
    cmd().scripts.push(text.slice(i + 1, end));
    add({ part: UNKNOWN });
    return end + 1;
  };
  /** Reads what starts at a $ and returns the index after it. */
  const dollar = (i, quoted) => {
    if (text.startsWith('$((', i)) {
      add({ part: UNKNOWN });
      return closing(text, i + 1, '()', { arithmetic: true }) + 1;
    }
    if (text[i + 1] === '(') {
      const end = closing(text, i + 1, '()');
      const script = text.slice(i + 2, end);
      cmd().scripts.push(script);
      add(script.trim() === 'pwd' ? { name: 'PWD', quoted } : /^\s*cd\s[^;&|]*&&\s*pwd(\s+-P)?\s*$/.test(script) ? { folderOf: script } : /^\s*g?mktemp\b/.test(script) ? { mktemp: script } : { part: UNKNOWN, script, quoted });
      return end + 1;
    }
    if (text[i + 1] === '{') {
      const end = closing(text, i + 1, '{}', { quoted });
      const inside = text.slice(i + 2, end);
      cmd().scripts.push(...substitutions(inside));
      const m = inside.match(/^([A-Za-z_]\w*|[0-9@*])(\[[@*]\])?(?:(:?\?).*|(%%?)(.*))?$/s);
      add(m ? { name: m[1], quoted, list: Boolean(m[2]), must: m[3] === ':?', cut: m[4] && { long: m[4] === '%%', pattern: m[5] } } : { part: UNKNOWN });
      return end + 1;
    }
    const m = text.slice(i + 1, i + 200).match(/^(?:[A-Za-z_]\w*|[0-9@*#?$!-])/);
    if (!m) {
      add('$');
      return i + 1;
    }
    add(/^[#?$!-]$/.test(m[0]) ? { part: UNKNOWN } : { name: m[0], quoted });
    return i + 1 + m[0].length;
  };

  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] !== '\n') add(text[i + 1] ?? '');
      i += 2;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      add(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end + 1;
    } else if (ch === '$' && text[i + 1] === "'") {
      let end = i + 2;
      while (end < text.length && text[end] !== "'") end += text[end] === '\\' ? 2 : 1;
      const raw = text.slice(i + 2, end);
      add(/\\[^'"\\]/.test(raw) ? { part: UNKNOWN } : raw.replace(/\\(.)/g, '$1'));
      i = end + 1;
    } else if (ch === '"') {
      add('');
      for (i++; i < text.length && text[i] !== '"'; ) {
        if (text[i] === '\\') {
          if (/["\\$`]/.test(text[i + 1] ?? '')) add(text[i + 1]);
          else if (text[i + 1] !== '\n') add(text.slice(i, i + 2));
          i += 2;
        } else if (text[i] === '$') i = dollar(i, true);
        else if (text[i] === '`') i = backticks(i);
        else {
          let end = i + 1;
          while (end < text.length && !/["\\$`]/.test(text[end])) end++;
          add(text.slice(i, end));
          i = end;
        }
      }
      i++;
    } else if (ch === '`') i = backticks(i);
    else if (ch === '$') i = dollar(i, false);
    else if (ch === '#' && word === null) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '\n') {
      endCommand('\n');
      i++;
      for (const heredoc of waiting.splice(0)) {
        const { body, next } = heredocText(text, i, heredoc);
        const { owner } = heredoc;
        owner.stdin = body;
        owner.stdinQuoted = heredoc.quoted;
        i = next;
        // Without quotes round its name, the shell runs what $( ) and backticks hold in the text.
        if (!heredoc.quoted) owner.scripts.push(...substitutions(body));
      }
    } else if (/\s/.test(ch)) {
      endWord();
      i++;
    } else if ((ch === '<' || ch === '>') && text[i + 1] === '(') {
      const end = closing(text, i + 1, '()');
      cmd().scripts.push(text.slice(i + 2, end));
      add({ part: UNKNOWN, script: text.slice(i + 2, end) });
      i = end + 1;
    } else if (ch === '<' || ch === '>' || (ch === '&' && text[i + 1] === '>')) {
      // A number right before it, as in 2>, belongs to the redirection.
      if (word && /^\d+$/.test(literal(word) ?? '')) word = null;
      endWord();
      const [op] = text.slice(i, i + 4).match(/^(<<<|<<-?|<>|<&|<|&>>?|>>|>&|>\||>)/);
      i += op.length;
      cmd();
      if (op === '<<' || op === '<<-') {
        const name = heredocName(text.slice(i, i + 300));
        waiting.push({ ...name, dashes: op === '<<-', owner: command });
        i += name.length;
      } else if (op === '<<<') command.hereString = true;
      else skipNext = true;
    } else if (ch === '&' || ch === '|' || ch === ';') {
      const [op] = text.slice(i, i + 3).match(/^(&&|\|\||\|&|;;&?|;&|[&|;])/);
      endCommand(op === '|&' ? '|' : op);
      i += op.length;
    } else if (ch === '(') {
      const sofar = word === null ? null : literal(word);
      const array = sofar?.match(/^([A-Za-z_]\w*)(\+?)=$/);
      if (array) {
        // An array, name=(a b): its words become the values of the name.
        const end = closing(text, i, '()');
        const inner = parse(text.slice(i + 1, end));
        (cmd().arrays ??= []).push({ name: array[1], more: array[2] === '+', words: inner.flatMap((s) => s.words ?? []) });
        for (const s of inner) command.scripts.push(...(s.scripts ?? []));
        word = null;
        i = end + 1;
      } else if (word !== null && /^\(\s*\)/.test(text.slice(i, i + 20)) && sofar && (command.words.length === 0 || literal(command.words[0]) === 'function')) {
        // A function, name() { ... }.
        steps.push({ fn: sofar });
        word = null;
        command = null;
        before = '';
        i = text.indexOf(')', i) + 1;
      } else if (word !== null) {
        // zsh: *(N) adds a condition to a pattern, and (png|jpg) in a word is a choice.
        const end = closing(text, i, '()');
        // !(a|b) and +(a) match what the guard does not work out.
        if (/[!+@?]/.test(text[i - 1])) add({ part: UNKNOWN });
        else if (text.slice(i, end).includes('|')) add(`${GLOB}*`);
        i = end + 1;
      } else if (text[i + 1] === '(' && text[closing(text, i, '()', { arithmetic: true }) - 1] === ')') {
        cmd().redirects = true; // (( )) fails when its answer is 0
        i = closing(text, i, '()', { arithmetic: true }) + 1;
      } else if (/^\(\s*\)/.test(text.slice(i, i + 20)) && command?.words.length === 1 && literal(command.words[0])) {
        // The same with a space, name () { ... }.
        steps.push({ fn: literal(command.words[0]) });
        command = null;
        before = '';
        i = text.indexOf(')', i) + 1;
      } else if (command?.words.some((x) => !RESERVED.has(literal(x)))) {
        // case x in (a) ... has a bracket for show. After other words it is zsh's choice, (a|b).ts.
        const first = literal(command.words.find((x) => !RESERVED.has(literal(x))));
        if (first === 'for' || first === 'foreach') command.short = true;
        if (first === 'case') i++;
        else {
          add(`${GLOB}*`);
          i = closing(text, i, '()') + 1;
        }
      } else {
        const operator = command ? '' : before;
        endCommand('(');
        steps.push({ open: true, before: operator });
        i++;
      }
    } else if (ch === ')') {
      endCommand(')');
      steps.push({ close: true });
      i++;
    } else if (ch === '~' && word === null) {
      // ~ alone is the home folder. ~name is another user's, and ~- is the folder before this one.
      add(/^~(?:[/\s;&|)]|$)/.test(text.slice(i, i + 2)) ? { name: 'HOME', quoted: true } : { part: UNKNOWN });
      i++;
    } else if ((ch === '^' && (word === null || text[i - 1] === '/')) || (ch === '~' && !/[{,]/.test(text[i - 1]) && word?.some((p) => String(p).startsWith(GLOB)))) {
      // zsh: ^a is everything but a, and *~a is too.
      add({ part: UNKNOWN });
      i++;
    } else if (ch === '}' && word === null && /^\}(?:[\s;&|)]|$)/.test(text.slice(i, i + 2))) {
      // zsh ends a { group } without a ; before the bracket.
      if (command?.words.length) endCommand(';');
      add('}');
      i++;
    } else if (/[*?[]/.test(ch) || (ch === '{' && /[^\s}]/.test(text[i + 1] ?? ''))) {
      add(GLOB + ch);
      i++;
    } else {
      let end = i + 1;
      while (end < text.length && /[\w./:=,%+@-]/.test(text[end]) && /[\w./:=,%+@-]/.test(ch)) end++;
      add(text.slice(i, end));
      i = end;
    }
  }
  endCommand('');
  return steps;
}

/** The text of a word with nothing to expand in it, or null. */
function literal(word) {
  return word && word.every((p) => typeof p === 'string') ? word.join('') : null;
}

// ---------- where a path is ----------

/** The real place of what a delete would remove. A link itself is removed, not what it points to. */
function placeOf(path, throughLink) {
  const real = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return p === '/' ? '/' : join(real(dirname(p)), basename(p));
    }
  };
  const p = resolve(path);
  return throughLink || p === '/' ? real(p) : join(real(dirname(p)), basename(p));
}

/** Joins a path to a folder. After a link, .. is the folder above what the link points to. */
function walk(folder, path) {
  if (!/(^|\/)\.\.(\/|$)/.test(path)) return resolve(folder, path);
  return path.split('/').reduce((at, part) => (part === '..' ? dirname(placeOf(at, true)) : join(at, part)), isAbsolute(path) ? '/' : folder);
}

const inside = (folder, path) => {
  const r = relative(folder, path);
  return r !== '' && r !== '..' && !r.startsWith('../') && !isAbsolute(r);
};

/** Whether a path is a folder now. */
function folderAt(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether there is nothing at a path. A path that cannot be read counts as something. */
function missing(path) {
  try {
    lstatSync(path);
    return false;
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR';
  }
}

function emptyFolder(path) {
  try {
    return lstatSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** The first of these project paths that git cannot bring back, or null: each file must be committed, with no newer edits. */
function firstLost(hits, project) {
  const git = (...args) => {
    const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', project, ...args], { encoding: 'utf8', timeout: 15000, maxBuffer: 256 << 20 });
    return r.status === 0 ? r.stdout : null;
  };
  const top = git('rev-parse', '--show-toplevel')?.trim();
  if (!top) return hits[0];
  const odd = hits.find((h) => !inside(top, h.place) || h.place.split('/').includes('.git'));
  if (odd) return odd;
  const specs = hits.map((h) => `:(top,literal)${relative(top, h.place)}`);
  const tracked = git('ls-files', '--full-name', '-v', '-z', '--', ...specs)?.split('\0').filter(Boolean);
  const dirty = git('status', '--porcelain', '-z', '--no-renames', '--ignored', '--untracked-files=all', '--', ...specs)?.split('\0').filter(Boolean).map((l) => l.slice(3));
  if (!tracked || !dirty) return hits[0];
  return hits.find((h) => {
    const at = relative(top, h.place);
    const covers = (p) => p === at || p.startsWith(`${at}/`);
    const own = tracked.filter((l) => covers(l.slice(2)));
    if (own.length === 0) return !emptyFolder(h.place);
    // git does not look at a file that is marked "assume unchanged" or "skip worktree".
    return own.some((l) => /^[a-zS]/.test(l)) || dirty.some(covers);
  }) ?? null;
}

// ---------- the states a command can be in ----------

// A state: what each variable can hold, the folders the shell can be in, the names a child shell
// gets, and the folders this command surely made or may have deleted. dead: the shell has ended.
const copy = (st) => ({ ...st, vars: { ...st.vars }, folders: [...st.folders], exported: new Set(st.exported), made: [...st.made], gone: [...st.gone] });
const become = (st, other) => Object.assign(st, copy(other));
const fresh = (more) => ({ vars: {}, folders: [null], exported: new Set(), made: [], gone: [], back: null, dead: false, ...more });
const union = (lists) => [...new Set(lists.flat())];

/** One state that stands for several: each variable and the folder can be what they are in any of them. */
function merge(states) {
  const alive = states.filter((s) => !s.dead);
  if (alive.length === 0) return copy(states[0]);
  if (alive.length === 1) return copy(alive[0]);
  const vars = {};
  for (const name of new Set(alive.flatMap((s) => Object.keys(s.vars)))) {
    const values = union(alive.map((s) => s.vars[name] ?? [UNKNOWN]));
    vars[name] = values.length > MOST ? [UNKNOWN] : values;
  }
  return {
    vars,
    folders: union(alive.map((s) => s.folders)),
    exported: new Set(alive.flatMap((s) => [...s.exported])),
    made: alive[0].made.filter((m) => alive.every((s) => s.made.includes(m))),
    gone: union(alive.map((s) => s.gone)),
    back: alive.every((s) => s.back) ? union(alive.map((s) => s.back)) : null,
    dead: false,
  };
}

/** Goes back to an earlier state after a shell of its own, but what that shell deleted stays deleted. */
function comeBack(st, before) {
  const { gone, made } = st;
  become(st, before);
  st.gone = union([st.gone, gone]);
  st.made = st.made.filter((m) => made.includes(m));
}

/** The same text for two states with the same variables and folders. */
const keyOf = (st) => JSON.stringify([[...new Set(st.gone)].sort(), [...new Set(st.made)].sort(), Object.keys(st.vars).sort().map((n) => [n, [...st.vars[n]].sort()]), st.folders.map(String).sort()]);

/** Reads shell text and follows it, and throws Refused at the first delete that may not run. */
function judge(text, st, ctx) {
  if (ctx.depth > 12) refuse('it runs commands inside commands too deep to read. Write it more simply and run it again');
  execute(parse(text), st, ctx);
}

/** The same for a shell of its own, whose traps run when it ends. */
function shell(text, st, ctx) {
  const outer = ctx.traps;
  ctx.traps = [];
  judge(text, st, ctx);
  endShell(ctx);
  ctx.traps = outer;
}

/** A trap can run at any moment after it is set, so it must be fine in every state since then. */
function endShell(ctx) {
  for (const { script, seen } of ctx.traps.splice(0)) judge(script, seen, ctx);
}

/** What a command in $( ) or <( ) prints, or null. */
function outputOf(script, st, ctx) {
  shell(script, copy(st), ctx);
  return ctx.printed;
}

function execute(steps, st, ctx) {
  ctx.depth += 1;
  const frames = [];
  const returns = [];
  const printed = [];
  // How an && or || list may have ended early: with a failure, or with a success. And the states
  // in which the last command failed.
  let failed = [];
  let passed = [];
  let lastFailed = [];
  let ended = null; // the states after the last whole list: { ok, bad }
  let piped = null; // what the command before a | prints
  const rounds = new Map(); // how often a loop has run, by the step it starts at
  const push = (type, more = {}) => {
    frames.push({ type, failed, passed, state: copy(st), ...more });
    failed = [];
    passed = [];
  };
  const settle = () => {
    const bad = [...failed, ...lastFailed];
    ended = { ok: merge([st, ...passed]), bad: bad.length ? merge(bad) : copy(st) };
    // set -e would end a script at a failed command, but not everywhere, so the guard ignores it.
    become(st, merge([st, ...passed, ...bad]));
    failed = [];
    passed = [];
    lastFailed = [];
  };
  const pop = (type) => {
    if (frames.at(-1)?.type !== type) return null;
    settle();
    const frame = frames.pop();
    failed = frame.failed;
    passed = frame.passed;
    return frame;
  };
  /** Moves from one command to the next over the operator between them. */
  const connect = (operator) => {
    if (operator === '&&') {
      if (passed.length) become(st, merge([st, ...passed]));
      passed = [];
      failed.push(...lastFailed);
    } else if (operator === '||') {
      passed.push(copy(st));
      const stopped = [...failed, ...lastFailed];
      if (stopped.length) become(st, merge(stopped));
      failed = [];
    } else if (operator !== '|') settle();
    lastFailed = [];
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if ((ctx.steps += 1) > 50000) refuse('it is too long to read. Split it, and run it again');
    if (step.fn !== undefined) {
      const end = bodyEnd(steps, i + 1);
      ctx.functions[step.fn] = steps.slice(i + 1, end + 1);
      i = end;
      continue;
    }
    if (step.open) {
      connect(step.before);
      push('sub', { traps: ctx.traps });
      ctx.traps = [];
      continue;
    }
    if (step.close) {
      const frame = pop('sub');
      if (frame) {
        endShell(ctx);
        ctx.traps = frame.traps;
        comeBack(st, frame.state);
        lastFailed = [copy(st)];
      }
      continue;
    }
    if (step.before.startsWith(';') && step.before !== ';' && frames.at(-1)?.type === 'case') {
      settle();
      frames.at(-1).ends.push(copy(st));
      become(st, frames.at(-1).base);
    } else connect(step.before);
    let source = step.before === '|' ? piped : null;
    if (step.feed && literal(step.words[0]) !== 'done') source = outputOf(step.feed, st, ctx);
    piped = null;

    let w = step.words;
    let closed = null; // the group, if, loop or case that this step ends
    let repeat = false;
    let negate = false;
    if (step.short || ['repeat', 'foreach'].includes(literal(w[0]))) refuse('it uses a short form of a loop that the guard does not read. Write the loop with in, do and done, and run it again');
    for (let word = literal(w[0]); w.length; word = literal(w[0])) {
      const top = frames.at(-1);
      if (word === 'if') push('if', { ends: [] });
      else if (word === '!') negate = !negate;
      else if (word === 'time') while (literal(w[1])?.startsWith('-')) w = w.slice(1);
      else if (word === `${GLOB}[${GLOB}[`) {
        // zsh: if [[ a ]] { b }
        const end = w.findIndex((x) => literal(x) === ']]');
        if (end < 0 || end === w.length - 1) break;
        w = w.slice(end);
      } else if (word === 'then') {
        if (top?.type === 'if' && ended) {
          top.base = ended.bad;
          become(st, ended.ok);
        }
      } else if (word === 'elif' || word === 'else') {
        if (top?.type === 'if' && top.base) {
          top.ends.push(copy(st));
          become(st, top.base);
          top.hasElse = word === 'else';
        }
      } else if (word === 'fi') {
        const frame = pop('if');
        if (frame) become(st, merge([st, ...frame.ends, ...(frame.hasElse || !frame.base ? [] : [frame.base])]));
        closed = frame;
      } else if (word === 'for' || word === 'select') {
        push('loop', { base: copy(st), ends: [], start: i, source });
        const name = literal(w[1]);
        const plain = literal(w[2]) !== 'in';
        if (name) st.vars[name] = plain ? (st.vars['@'] ?? [UNKNOWN]) : w.slice(3).flatMap((x) => expand(x, st, ctx).filter((v) => v !== '' || !x[0].script));
        // for f do ... goes on in the same step.
        w = plain && literal(w[2]) === 'do' ? w.slice(2) : [];
      } else if (word === 'while' || word === 'until') {
        const feed = steps[loopEnd(steps, i)]?.feed;
        if (feed) source = outputOf(feed, st, ctx);
        push('loop', { base: copy(st), ends: [], test: word, start: i, source });
      } else if (word === 'do') {
        // The body runs only when the test after while worked, or the one after until failed.
        if (top?.type === 'loop' && top.test && ended) {
          top.base = top.test === 'while' ? ended.bad : ended.ok;
          become(st, top.test === 'while' ? ended.ok : ended.bad);
        }
      } else if (word === 'done') {
        const frame = (closed = pop('loop'));
        if (frame) {
          become(st, merge([st, frame.base, ...frame.ends]));
          // The next round starts with what this one left, such as a changed variable. It goes on
          // until a round changes nothing. What still changes after four rounds counts as unknown.
          const round = (rounds.get(frame.start) ?? 0) + 1;
          if (round <= 5 && keyOf(st) !== keyOf(frame.state)) {
            if (round >= 4) {
              for (const n of Object.keys(st.vars)) if (st.vars[n].some((v) => !frame.state.vars[n]?.includes(v))) st.vars[n] = [UNKNOWN];
              if (st.folders.some((f) => !frame.state.folders.includes(f))) st.folders = [null];
            }
            rounds.set(frame.start, round);
            failed = frame.failed;
            passed = frame.passed;
            piped = frame.source;
            i = frame.start - 1;
            repeat = true;
            break;
          }
          rounds.delete(frame.start);
        }
      } else if (word === 'esac') {
        const frame = pop('case');
        // After ;; the state is already the one for a next branch, and there is none.
        const last = step.before.startsWith(';;') ? [] : [st];
        if (frame) become(st, merge([...last, ...frame.ends, ...(frame.hasElse ? [] : [frame.base])]));
        closed = frame;
      } else if (word === '{') push('group');
      else if (word === '}') {
        const { ok, bad } = ended;
        closed = pop('group') ?? closed;
        if (closed?.type === 'group') {
          become(st, ok);
          lastFailed = [bad];
        }
      } else if (word !== 'always') break;
      w = w.slice(1);
    }
    if (repeat) continue;
    for (const trap of ctx.traps) trap.seen = merge([trap.seen, st]);
    if (closed) {
      // Before a | or in the background, all of it ran in a shell of its own.
      if (step.after === '|' || step.after === '&') comeBack(st, closed.state);
      if (closed.type !== 'group') lastFailed = [copy(st)];
    }
    // The patterns of a case: with *) one branch always runs.
    if (frames.at(-1)?.type === 'case' && step.after === ')') {
      if (w[0]?.join('') === `${GLOB}*`) frames.at(-1).hasElse = true;
      continue;
    }

    for (const script of step.scripts) {
      const inner = copy(st);
      shell(script, inner, ctx);
      st.gone = union([st.gone, inner.gone]);
    }
    const start = copy(st);
    const declares = ['export', 'local', 'declare', 'typeset', 'readonly'].includes(literal(w[0]));
    if (declares) {
      const names = w.slice(1).map((x) => x.filter((p) => typeof p === 'string').join('').match(/^[A-Za-z_]\w*/)?.[0]).filter(Boolean);
      if (literal(w[0]) === 'export' || w.some((x) => /^-[a-zA-Z]*x/.test(literal(x) ?? ''))) for (const n of names) st.exported.add(n);
      // In a function, these names get their old value back at its end.
      else if (literal(w[0]) !== 'readonly') for (const n of names) if (ctx.locals && !ctx.locals.has(n)) ctx.locals.set(n, st.vars[n]);
      w = w.slice(1).filter((x) => x.length > 1 || !String(x[0]).startsWith('-'));
    }
    for (const { name, more, words } of step.arrays ?? []) {
      const values = words.flatMap((x) => expand(x, st, ctx));
      st.vars[name] = more ? [...(st.vars[name] ?? [UNKNOWN]), ...values] : values;
      ctx.lists.add(name);
    }
    const old = [];
    const temporary = [];
    for (let m; w.length && (m = assignment(w[0])); w = w.slice(1)) {
      const values = expand(m.value, st, ctx);
      old.push([m.name, st.vars[m.name], st.exported.has(m.name)]);
      if (m.element) st.vars[m.name] = [...(st.vars[m.name] ?? []), ...values];
      else st.vars[m.name] = m.more ? (st.vars[m.name] ?? [UNKNOWN]).flatMap((v) => values.map((x) => v + x)) : values;
      const made = only(m.value)?.mktemp;
      if (made) temporary.push([m.name, / -[a-z]*d/.test(made)]);
    }
    if (w.length === 0) {
      // x=$(command) fails when the command does. Then $(mktemp) gave nothing.
      if (!closed && !declares && (step.scripts.length || step.redirects)) lastFailed = [copy(st)];
      if (!declares) for (const [name, folder] of temporary) {
        st.vars[name] = st.vars[name].filter((v) => v !== '');
        if (folder) st.made.push(...st.vars[name]);
      }
      continue;
    }
    if (literal(w[0]) === 'case') {
      push('case', { base: copy(st), ends: [], hasElse: w[3]?.join('') === `${GLOB}*` });
      continue;
    }
    if (['exit', 'return', 'break', 'continue'].includes(literal(w[0])) && step.after !== '|' && step.after !== '&') {
      if (literal(w[0]) === 'return') returns.push(copy(st));
      else if (literal(w[0]) !== 'exit') frames.findLast((f) => f.type === 'loop')?.ends.push(copy(st));
      st.dead = true;
      continue;
    }
    // FOO=1 before a command counts for that command only, and the shell expands the words first.
    const given = old.map(([name]) => [name, st.vars[name]]);
    const restore = () => {
      for (const [name, values, exported] of old.toReversed()) {
        if (values) st.vars[name] = values;
        else delete st.vars[name];
        if (!exported) st.exported.delete(name);
      }
    };
    restore();
    const args = w.flatMap((x) => expandAll(x, st, ctx));
    for (const [name, values] of given) {
      st.vars[name] = values;
      st.exported.add(name);
    }
    const io = { source, stdin: step.stdin, stdinQuoted: step.stdinQuoted, hereString: step.hereString };
    ctx.sure = false;
    ctx.called = false;
    piped = args.length ? run(args, st, ctx, io) : null;
    const { sure, called } = ctx;
    // The first word can be a list that holds a whole command, or have several values.
    const spread = args.length - w.length + 1;
    const rest = args.slice(1);
    if (args[0]?.length > 1) {
      for (const v of args[0].slice(1)) run([[v], ...rest], st, ctx, io);
      args[0].forEach((v, k) => DELETERS.has(basename(v)) && run([...args[0].slice(k).map((x) => [x]), ...rest], st, ctx, io));
    }
    for (let k = 1; k < spread; k++) if (args[k].some((v) => DELETERS.has(basename(v)))) run(args.slice(k), st, ctx, io);
    // $SUDO rm x: with an empty $SUDO, the next word is the command.
    if (rest.length && w[0].length === 1 && (w[0][0].part || (w[0][0].name && !w[0][0].quoted)) && args[0].some((v) => v === '' || SPECIAL.test(v))) {
      run(rest, st, ctx, io);
      // $(which rm) x
      if (step.scripts.some((x) => DELETE_WORD.test(x))) run([['rm'], ...rest], st, ctx, io);
    }
    restore();
    if (called) lastFailed = [copy(st)];
    else if (!sure || step.redirects) lastFailed = [{ ...start, gone: [...st.gone], made: [...st.made] }];
    // A command in the background or before a | runs in a shell of its own.
    if (step.after === '&' || step.after === '|') comeBack(st, start);
    // After the last |, zsh stays in this shell and bash does not. A loop's own test, as in
    // `| while read f`, is in one shell with its body.
    else if (step.before === '|' && frames.at(-1)?.start !== i) become(st, merge([st, start]));
    if (negate) {
      const worked = copy(st);
      become(st, lastFailed.length ? merge(lastFailed) : st);
      lastFailed = [worked];
    }
    // For a shell after the |, the words of a command whose output the guard does not know.
    if (step.after === '|') piped ??= { hidden: `${args.flat().map(readable).join(' ')} ${source?.hidden ?? ''}` };
    else {
      printed.push(piped);
      piped = null;
    }
  }
  settle();
  if (returns.length) become(st, merge([st, ...returns]));
  for (const trap of ctx.traps) trap.seen = merge([trap.seen, st]);
  ctx.printed = printed.length === 1 ? printed[0] : null;
  ctx.depth -= 1;
}

/** The index of the done that ends the loop at `from`. */
function loopEnd(steps, from) {
  let depth = 0;
  for (let i = from; i < steps.length; i++) {
    for (const word of steps[i].words ?? []) {
      const text = literal(word);
      if (['for', 'select', 'while', 'until'].includes(text)) depth++;
      else if (text === 'done') depth--;
      if (depth === 0) return i;
      if (!RESERVED.has(text) && text !== 'done') break;
    }
  }
  return -1;
}

/** The index of the last step of a function's body, which starts at `from`. */
function bodyEnd(steps, from) {
  let depth = 0;
  for (let i = from; i < steps.length; i++) {
    if (steps[i].open) depth++;
    else if (steps[i].close) depth--;
    else {
      for (const word of steps[i].words ?? []) {
        const text = literal(word);
        if (text === '{') depth++;
        else if (text === '}') depth--;
        else break;
      }
    }
    if (depth <= 0) return i;
  }
  return steps.length - 1;
}

/** Reads name=value or name+=value at the start of a word, or null. */
function assignment(word) {
  const first = word.findIndex((p) => typeof p !== 'string');
  const m = word.slice(0, first < 0 ? undefined : first).join('').match(/^([A-Za-z_]\w*)(?:\uE001\[[^\]]*\])?(\+?)=/);
  // a[$i]=b: the list can now hold anything.
  const element = !m && word.map((p) => (typeof p === 'string' ? p : 'x')).join('').match(/^([A-Za-z_]\w*)\uE001\[[^\]]*\]\+?=/);
  if (element) return { name: element[1], element: true, more: false, value: [{ part: UNKNOWN }] };
  if (!m) return null;
  let skip = m[0].length;
  const value = word.flatMap((p) => {
    if (typeof p !== 'string' || skip <= 0) return [p];
    const rest = p.slice(skip);
    skip -= p.length;
    return rest ? [rest] : [];
  });
  // A ~ at the start of a value is the home folder too.
  if (typeof value[0] === 'string' && /^~(\/|$)/.test(value[0])) value.splice(0, 1, { name: 'HOME', quoted: true }, value[0].slice(1));
  return { name: m[1], element: m[0].includes('['), more: m[2] === '+', value };
}

/** The one variable or $( ) that is a whole word, or null. Quotes round it leave an empty text beside it. */
function only(word) {
  const parts = word.filter((p) => p !== '');
  return parts.length === 1 && typeof parts[0] !== 'string' ? parts[0] : null;
}

/** The words that one word becomes, with the values each can have. "$@" and "${a[@]}" give a word for each value. */
function expandAll(word, st, ctx) {
  const part = only(word) ?? {};
  const { name, quoted } = part;
  const list = name && (part.list || name === '@' || (!quoted && (name === '*' || ctx.lists.has(name))));
  if (list) return (st.vars[name] ?? [UNKNOWN]).filter((v) => v !== '').map((v) => [v]);
  return [expand(word, st, ctx)];
}

/** The values one word can have. A quoted value is never split. */
function expand(word, st, ctx) {
  let values = [''];
  for (const part of word) {
    let next;
    if (typeof part === 'string') next = [part];
    else if (part.script && PRINTS.test(part.script)) {
      const paths = outputOf(part.script, st, ctx)?.paths;
      // A search may print nothing. A name or an echo always prints what it was given.
      const always = /^\s*(dirname|basename|echo|printf)\s[^|;&]*$/.test(part.script);
      next = paths ? [...paths, ...(always ? [] : [''])] : [UNKNOWN];
    } else if (part.part) next = [part.part];
    else if (part.mktemp) next = madeByMktemp(part.mktemp, st, ctx);
    else if (part.folderOf) {
      const there = copy(st);
      execute(parse(part.folderOf), there, ctx);
      next = there.folders.map((f) => f ?? UNKNOWN);
    } else if (part.name === 'PWD') next = st.folders.map((f) => f ?? UNKNOWN);
    else {
      next = st.vars[part.name] ?? [UNKNOWN];
      if (part.name === '*' && part.quoted) next = [next.join(' ')];
      // ${D:?} stops the command when D is empty.
      if (part.must) next = next.filter((v) => v !== '');
      if (part.cut) next = next.map((v) => withoutEnd(v, part.cut));
      // An unquoted value with spaces is one word in zsh and several in bash, so both are read.
      // bash also reads * ? [ in the value as a pattern, and zsh does not.
      if (!part.quoted) next = next.flatMap((v) => (/(?<!\uE001)[*?[]/.test(v) ? [v, v.replaceAll(/(?<!\uE001)[*?[]/g, (ch) => GLOB + ch)] : [v]));
      if (!part.quoted && word.length === 1) next = next.flatMap((v) => (/\s/.test(v) ? [v, ...v.split(/\s+/).filter(Boolean)] : [v]));
    }
    // Too many to follow one by one: what is left is unknown, so a delete of it is refused.
    if (values.length * next.length > MOST) return [UNKNOWN];
    values = values.flatMap((v) => next.map((n) => v + n));
  }
  // {~/a,~/b}: each word starts with the home folder once the braces are gone.
  return values.some((v) => v.includes(`${GLOB}{`)) ? values.flatMap(braces).map((v) => (/^~(\/|$)/.test(v) ? ctx.home + v.slice(1) : v)) : values;
}

/** What ${f%.png}, ${f%.*} or ${f%/*} leaves of a value. */
function withoutEnd(value, { long, pattern }) {
  if (pattern === '/') return value.replace(/(.)\/$/, '$1');
  if (pattern === '/*' && !long) return value.slice(0, Math.max(0, value.lastIndexOf('/')));
  const folder = value.slice(0, value.lastIndexOf('/') + 1);
  const [, start, star] = pattern.match(/^([^*?[\]\\$`/]*)(\*?)$/) ?? [];
  // ${f%-*} cuts at a - in the folder's name when the file's own name has none.
  if (start === undefined || (star && (!start || folder.includes(start)))) return UNKNOWN;
  return folder + UNKNOWN;
}

/** The words that {a,b} and {1..3} make of a value. */
function braces(value) {
  const at = value.indexOf(`${GLOB}{`);
  if (at < 0) return [value];
  let depth = 0;
  const cuts = [at + 1];
  let end = -1;
  for (let i = at + 1; i < value.length && end < 0; i++) {
    if (value[i] === '{') depth++;
    else if (value[i] === '}' && --depth === 0) end = i;
    else if (value[i] === ',' && depth === 1) cuts.push(i);
  }
  const head = value.slice(0, at);
  if (end < 0) return [head + UNKNOWN];
  const tail = value.slice(end + 1);
  const inner = value.slice(at + 2, end);
  const range = inner.match(/^(-?\d+)\.\.(-?\d+)$/);
  let choices;
  if (cuts.length > 1) choices = cuts.map((c, k) => value.slice(c + 1, cuts[k + 1] ?? end));
  else if (range && Math.abs(range[2] - range[1]) < 200) choices = Array.from({ length: Math.abs(range[2] - range[1]) + 1 }, (_, k) => String(Math.min(+range[1], +range[2]) + k));
  else choices = [inner.includes('/') ? inner : UNKNOWN];
  const all = choices.flatMap((c) => braces(head + c + tail));
  return all.length > MOST ? [UNKNOWN] : all;
}

/** What $(mktemp ...) can print: its pattern with the X's unknown, or a path in the system's temporary folder. Nothing, when it fails. */
function madeByMktemp(script, st, ctx) {
  const words = (parse(script)[0]?.words ?? []).slice(1).map((x) => expand(x, st, ctx));
  const pattern = words.at(-1);
  if (!pattern || pattern[0].startsWith('-') || words.at(-2)?.[0] === '-t') return (st.vars.TMPDIR ?? ['/private/tmp']).map((t) => `${t.replace(/\/+$/, '')}/${UNKNOWN}`);
  return [...pattern.map((p) => p.replace(/X{3,}.*$/s, UNKNOWN)), ''];
}

// ---------- judging one command ----------

/** The operands of a command, one list of values each, and its options. `takes` names the options with a value. */
function readOptions(words, takes = []) {
  const operands = [];
  const options = [];
  let only = false;
  for (let i = 0; i < words.length; i++) {
    const [first] = words[i];
    const plain = only ? words[i] : words[i].filter((v) => !/^-./.test(v));
    if (!only && first === '--') only = true;
    else {
      if (!only) options.push(...words[i].filter((v) => /^-./.test(v)));
      if (plain.length) operands.push(plain);
      else if (takes.includes(first)) i++;
    }
  }
  return { operands, options };
}

/** A child shell knows only what is exported. */
function child(st) {
  const known = new Set([...st.exported, 'HOME', 'TMPDIR', 'USER', 'CLAUDE_CODE_TMPDIR']);
  return { ...copy(st), vars: Object.fromEntries(Object.entries(st.vars).filter(([n]) => known.has(n))) };
}

/** Judges one command, given the values of each word. Returns what it prints for a | after it: { paths, text }. */
function run(args, st, ctx, { source = null, stdin = null, stdinQuoted = false, hereString = false } = {}) {
  let w = args;
  let functions = ctx.functions;
  for (let guard = 0; guard < 12 && w.length; guard++) {
    const name = basename(w[0][0]);
    if (name === 'command' && ['-v', '-V'].includes(w[1]?.[0])) return null;
    if (Object.hasOwn(RUNNERS, name)) {
      // command git runs the program, also when there is a function of that name.
      if (!['noglob', 'nocorrect'].includes(name)) functions = {};
      w = w.slice(1);
      while (w[0] && (/^-./.test(w[0][0]) || (name === 'env' && /^[A-Za-z_]\w*=/.test(w[0][0])))) w = w.slice(RUNNERS[name].includes(w[0][0]) ? 2 : 1);
      if (name.endsWith('timeout')) w = w.slice(1);
    } else if (['pnpm', 'yarn', 'npm', 'bun'].includes(name)) {
      let at = 1;
      let where = st.folders;
      for (; /^-./.test(w[at]?.[0] ?? ''); at++) {
        const option = w[at][0];
        if (['-C', '--dir', '--prefix', '--cwd'].includes(option)) where = where.map((f) => (f === null || SPECIAL.test(w[at + 1]?.[0] ?? '') ? null : resolve(f, w[at + 1]?.[0] ?? '')));
        else if (/^(-r|--recursive|-F.*|--filter.*|-w|--workspace.*)$/.test(option)) where = [null];
        if (!option.includes('=') && ['-C', '--dir', '--prefix', '--cwd', ...VALUES.packages].includes(option)) at++;
      }
      const word = w[at]?.[0];
      if (['exec', 'dlx', 'x'].includes(word)) at += w[at + 1]?.[0] === '--' ? 2 : 1;
      // pnpm rm takes a package out, and pnpm rimraf runs a tool that deletes files.
      else if (!/^(rimraf|del-cli)(@|$)/.test(word ?? '')) return null;
      w = w.slice(at);
      st = { ...copy(st), folders: where };
    } else if (name === 'node' && basename(w[1]?.[0] ?? '') === 'run-log.mjs' && w.some((x) => x[0] === '--')) w = w.slice(w.findIndex((x) => x[0] === '--') + 1);
    else if (name === 'perl' && w[1]?.[0] === '-e' && /exec @ARGV/.test(w[2]?.[0] ?? '')) w = w.slice(3);
    else break;
  }
  if (!w.length) return null;
  const name = basename(w[0][0]).replace(/^(rimraf|del-cli)@.*$/, '$1');
  const rest = w.slice(1);
  const { operands: words, options } = readOptions(rest, VALUES[name] ?? []);
  const operands = words.flat();
  const flat = rest.flat();
  const target = (path, how = name) => check(path, how, st, ctx);
  if (SURE.has(name)) ctx.sure = true;

  if (Object.hasOwn(functions, name)) {
    // A function that calls itself is followed three times.
    if (ctx.running.filter((n) => n === name).length >= 3) return null;
    if (ctx.depth > 12) refuse('its functions call each other too deep to read. Write it more simply and run it again');
    ctx.running.push(name);
    const { locals } = ctx;
    ctx.locals = new Map();
    const names = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '@', '*'];
    const old = names.map((n) => st.vars[n]);
    names.forEach((n, i) => { st.vars[n] = i === 0 ? [name] : i < 10 ? (rest[i - 1] ?? ['']) : flat; });
    execute(ctx.functions[name], st, ctx);
    for (const [n, values] of [...ctx.locals, ...names.map((n, i) => [n, old[i]])]) {
      if (values) st.vars[n] = values;
      else delete st.vars[n];
    }
    ctx.locals = locals;
    ctx.running.pop();
    ctx.sure = false;
    ctx.called = true;
    return ctx.printed;
  }
  if (name === 'shift') {
    // Which argument each number now is, the guard does not work out.
    for (let n = 1; n < 10; n++) st.vars[n] = st.vars['@'] ?? [UNKNOWN];
    return null;
  }
  if (name === 'cd' || name === 'pushd') {
    const to = words[0] ?? [ctx.home];
    const next = st.folders.flatMap((f) => to.map((t) => {
      if (words.length > 1 || (name === 'pushd' && !words.length) || t === '-' || t.startsWith(UNKNOWN) || /[\uE000\uE001].*\/\.\.(\/|$)/.test(t)) return null;
      return isAbsolute(t) ? resolve(t) : f === null ? null : resolve(f, t);
    }));
    ctx.sure = next.every((f) => f !== null && surelyThere(f, st));
    if (name === 'pushd') st.back = st.folders;
    st.folders = [...new Set(next)];
    return null;
  }
  if (name === 'popd') {
    st.folders = st.back ?? [null];
    st.back = null;
    return null;
  }
  if (name === 'mkdir') {
    const parents = options.some((x) => /^-[a-z]*p/.test(x));
    for (const p of operands) for (const { place, tail } of certain(p, st) ?? []) {
      const folder = resolve(place) + (tail ? `/${tail.replace(/\/+$/, '')}` : '');
      if (parents || surelyThere(dirname(folder), st)) st.made.push(folder);
    }
    ctx.sure = parents;
    return null;
  }
  if (name === 'set') {
    if (!rest.some((x) => x[0] === '--')) return null;
    st.vars['@'] = operands;
    for (let n = 1; n < 10; n++) st.vars[n] = words[n - 1] ?? [''];
    return null;
  }
  if (['read', 'mapfile', 'readarray'].includes(name)) {
    for (const v of operands) st.vars[v] = source?.paths ?? [UNKNOWN];
    return null;
  }
  if (name === 'unset') {
    for (const v of operands) delete st.vars[v];
    return null;
  }
  if (name === 'trap') {
    if (words.length > 1) for (const script of words[0]) if (script !== '-') ctx.traps.push({ script: readable(script), seen: copy(st) });
    return null;
  }
  if (DELETERS.has(name)) {
    for (const p of operands) target(p);
    return null;
  }
  if (name === 'find' || name === 'gfind') {
    const start = rest.findIndex((x) => !['-H', '-L', '-P', '-E', '-X', '-d', '-s', '-x'].includes(x[0]));
    const tail = start < 0 ? [] : rest.slice(start);
    const stop = tail.findIndex((x) => /^[-(!]/.test(x[0]));
    const from = (stop < 0 ? tail : tail.slice(0, stop)).flat();
    // With -L or -follow it goes through links, out of any folder.
    const found = rest.some((x) => ['-L', '-follow'].includes(x[0])) ? [`${UNKNOWN} (find -L follows links)`] : under(from);
    if (flat.includes('-delete')) for (const p of found) target(p, 'find -delete');
    rest.forEach((x, i) => {
      if (!/^-(exec|execdir|ok|okdir)$/.test(x[0])) return;
      const end = rest.findIndex((y, j) => j > i && (y[0] === ';' || (y[0] === '+' && rest[j - 1][0].includes('{}'))));
      withPaths(rest.slice(i + 1, end < 0 ? undefined : end), found, '{}', st, ctx);
    });
    return { paths: found };
  }
  if (name === 'fd' || name === 'fdfind') {
    const at = rest.findIndex((x) => /^(-x|-X|--exec|--exec-batch)$/.test(x[0]));
    const search = readOptions(at < 0 ? rest : rest.slice(0, at), VALUES.fd);
    const found = search.options.some((x) => /^(-[a-zA-Z]*L|--follow|--search-path|--base-directory)/.test(x)) ? [`${UNKNOWN} (what fd finds with these options)`] : under(search.operands.slice(1).flat());
    if (at >= 0) {
      const command = rest.slice(at + 1);
      withPaths(command.some((x) => x.some((v) => /\{[/.]*\}/.test(v))) ? command : [...command, ['{}']], found, '{}', st, ctx);
    }
    return { paths: found };
  }
  if (name === 'xargs' || name === 'gxargs' || name === 'parallel') {
    let at = 0;
    let mark = null;
    while (/^-/.test(rest[at]?.[0] ?? '')) {
      if (/^-[IJ]$/.test(rest[at][0])) mark = rest[at + 1]?.[0];
      else if (/^-I./.test(rest[at][0])) mark = rest[at][0].slice(2);
      at += VALUES.xargs.includes(rest[at][0]) ? 2 : 1;
    }
    const command = rest.slice(at);
    const given = source?.paths ?? [`${UNKNOWN} (from the | before xargs)`];
    if (command.length) withPaths(mark ? command : [...command, ['{}']], given, mark ?? '{}', st, ctx);
    return null;
  }
  if (name === 'dirname') return { paths: operands.map((x) => dirname(x)) };
  if (name === 'basename') return { paths: operands.slice(0, 1).map((x) => basename(x)) };
  if (name === 'ls') {
    // Without -d it prints names in a folder, which a later rm looks up where the shell is.
    const names = (x) => !x.includes(GLOB) || x.includes(UNKNOWN) || (certain(x, st)?.some((c) => matches(c.place, c.tail).some(folderAt)) ?? true);
    const whole = options.some((x) => /^-[a-zA-Z1]*d/.test(x)) || (operands.length > 0 && !operands.some(names));
    return { paths: whole ? operands : [`./${UNKNOWN}`, ...operands] };
  }
  if (name === 'cat' && stdin !== null) return { text: [stdin] };
  if (name === 'cat' && words.length === 0) return source;
  if (name === 'echo' || name === 'printf') {
    if (name === 'printf' && operands[0]?.includes('%') && DELETE_WORD.test(operands[0])) return null;
    const lines = rest.length > 40 ? null : product(rest.map((x) => x.map(readable)));
    // xargs and an unquoted $( ) split what it prints at each space.
    return { paths: operands.flatMap((x) => [x, ...(/\s/.test(x) ? x.split(/\s+/) : [])]), text: [...(lines ?? []), ...operands.map(readable)].map((x) => x.replaceAll('\\n', '\n')) };
  }
  // With -l it prints the names of files.
  if (['grep', 'rg'].includes(name) && options.some((x) => /^(-[a-zA-Z]*l|--files-with-matches)/.test(x)) && (words.length > 1 || (name === 'rg' && !source))) {
    const from = words.slice(1).flat();
    return { paths: [...from, ...under(from)] };
  }
  // Filters print some of the lines they read, so a delete after them still hits those paths.
  if (['grep', 'rg', 'head', 'tail', 'sort', 'uniq', 'tee'].includes(name)) return source;
  if (name === 'mv' || name === 'gmv') {
    const to = words.at(-1) ?? [];
    const from = words.slice(0, -1).flat();
    const lost = (how, kept) => {
      for (const p of from) if (!kept(p)) target(p, how);
    };
    if (to.some((t) => /(^|\/)\.Trash(es)?(\/|$)/.test(t))) lost('mv to the Trash', () => false);
    else if (to.some((t) => within(t, st, ctx, 0, true))) lost('mv into the scratch folder', (p) => within(p, st, ctx, 0) || inTemp(p, st, ctx));
    else if (to.some((t) => inTemp(`${t}/${UNKNOWN}`, st, ctx, true))) lost('mv into a folder that macOS clears', (p) => within(p, st, ctx, 2) || inTemp(p, st, ctx));
    moves(from, to, st, ctx);
    return null;
  }
  if (name === 'ln') {
    // The link is not there yet when the guard looks, so a path through it cannot be followed.
    if (options.some((x) => /^-[a-zA-Z]*s/.test(x))) for (const t of words.length > 1 ? words.at(-1) : ['.']) {
      for (const { place } of certain(t, st) ?? []) {
        const at = resolve(place);
        ctx.links.push(...(/(^|\/)\.?$/.test(t) || surelyThere(at, st) ? words[0].map((x) => join(at, basename(x))) : [at]));
      }
    }
    return null;
  }
  if (name === 'rsync') {
    if (options.some((x) => /^-[a-zA-Z]*n/.test(x) || x === '--dry-run')) return null;
    if (options.some((x) => /^--del(ete)?(-|$)/.test(x))) {
      for (const to of words.at(-1) ?? []) {
        if (/^[^/]*:/.test(to)) refuse(`rsync --delete would delete files on another machine, ${show(to)}`);
        target(`${to.replace(/\/+$/, '')}/${UNKNOWN}`, 'rsync --delete');
      }
    }
    if (options.includes('--remove-source-files')) for (const p of words.slice(0, -1).flat()) target(p, 'rsync --remove-source-files');
    return null;
  }
  if (name === 'git') {
    let at = 0;
    const own = copy(st);
    while (/^-/.test(rest[at]?.[0] ?? '')) {
      const folder = rest[at + 1]?.[0] ?? '';
      if (rest[at][0] === '-C') own.folders = own.folders.map((f) => (SPECIAL.test(folder) ? null : isAbsolute(folder) ? folder : f === null ? null : resolve(f, folder)));
      at += ['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(rest[at][0]) ? 2 : 1;
    }
    const sub = rest[at]?.[0];
    const { operands: paths, options: flags } = readOptions(rest.slice(at + 1));
    if (flags.some((x) => /^-[a-zA-Z]*n/.test(x) || x === '--dry-run')) return null;
    if (sub === 'mv') moves(paths.slice(0, -1).flat(), paths.at(-1) ?? [], own, ctx);
    if (sub === 'clean') check(`./${UNKNOWN}`, 'git clean', own, ctx);
    if (sub === 'rm' && !flags.includes('--cached')) for (const p of paths.flat()) check(p, 'git rm', own, ctx);
    if (sub === 'worktree' && paths[0]?.[0] === 'remove') for (const p of paths.slice(1).flat()) check(p, 'git worktree remove', own, ctx);
    return null;
  }
  if (SHELLS.has(name)) {
    const functions = ctx.functions;
    ctx.functions = {};
    const c = rest.findIndex((x) => /^-[a-z]*c$/.test(x[0]));
    if (c >= 0) {
      const more = Object.fromEntries(['0', '1', '2', '3', '4'].map((n, i) => [n, rest[c + 2 + i] ?? (st.vars[n] && ctx.fromFind ? st.vars[n] : [''])]));
      const all = rest.slice(c + 3).flat();
      for (const script of rest[c + 1] ?? []) shell(readable(script), Object.assign(child(st), { vars: { ...child(st).vars, ...more, '@': all, '*': all } }), ctx);
    } else if (hereString) for (const script of flat) shell(readable(script), child(st), ctx);
    else if (operands.every((x) => x === '-') || options.some((x) => /^-[a-z]*s$/.test(x))) {
      // The outer shell fills in the variables of a heredoc without quotes round its name.
      if (stdin !== null) shell(stdin, stdinQuoted ? child(st) : copy(st), ctx);
      for (const text of source?.text ?? []) shell(text, child(st), ctx);
      if (source && !source.text && DELETE_WORD.test(source.hidden ?? source.paths.join(' '))) refuse('the guard cannot read what it pipes into the shell. Write the commands out and run it again');
    }
    ctx.functions = functions;
    return null;
  }
  if (name === 'eval') {
    const scripts = product(rest.map((x) => x.map(readable)));
    if (scripts === null) {
      if (DELETE_WORD.test(flat.join(' '))) refuse('eval hides what it deletes. Write the command out and run it again');
      return null;
    }
    for (const s of scripts) judge(s, st, ctx);
    return null;
  }
  if (name === 'ssh') {
    // Options come before the name of the machine. After it, every word is the command.
    let at = 0;
    while (/^-./.test(rest[at]?.[0] ?? '')) at += VALUES.ssh.includes(rest[at][0]) ? 2 : 1;
    const there = product(rest.slice(at + 1).map((x) => x.map(readable)));
    const texts = [...(there ?? [flat.map(readable).join(' ')]), stdin ?? '', ...(source?.text ?? [])];
    const remote = { ...ctx, scratch: '/nowhere', project: '/nowhere', temp: [], exists: true, functions: {}, hits: [], traps: [], links: [] };
    try {
      for (const text of texts) shell(text, fresh(), remote);
    } catch (e) {
      if (e instanceof Refused) refuse('it would delete files on another machine');
      throw e;
    }
    return null;
  }
  if (name === 'diskutil' && flat.some((x) => /^(erase|delete|partition|zero|random|secureErase|reformat)/i.test(x))) refuse('diskutil would erase a disk or a volume');
  if (name === 'osascript') {
    for (const [, script] of `${flat.join(' ')} ${stdin ?? ''}`.matchAll(/do shell script\s+"((?:\\.|[^"\\])*)"/g)) shell(readable(script.replace(/\\(.)/g, '$1')), child(st), ctx);
  }
  // The words of the script, without the text it shows.
  if (name === 'osascript' && /\b(delete|trash)\b/i.test(`${flat.join(' ')} ${stdin ?? ''}`.replace(/"[^"]*"/g, ''))) refuse('the script would delete something in another app');
  return null;
}

/** The lines that joining one value of each word can give, or null when there are too many. */
function product(words) {
  let all = [''];
  for (const x of words) {
    if (all.length * x.length > 50) return null;
    all = all.flatMap((a) => x.map((v) => (a ? `${a} ${v}` : v)));
  }
  return all;
}

/** What a search below these folders can find. */
const under = (folders) => (folders.length ? folders : ['.']).map((p) => `${p.replace(/\/+$/, '')}/${UNKNOWN}`);

/** Judges the command that find, fd or xargs runs on the paths it found. A shell it starts gets them as $1 and $@. */
function withPaths(command, paths, mark, st, ctx) {
  const names = ['0', '1', '2', '3', '@', '*'];
  const own = copy(st);
  for (const n of names) own.vars[n] = paths;
  const filled = command.map((x) => x.flatMap((v) => (v.includes(mark) && v !== '' ? paths.map((p) => v.replaceAll(mark, p)) : [v])));
  const before = ctx.fromFind;
  ctx.fromFind = true;
  if (filled.length) run(filled, own, ctx);
  st.gone = own.gone;
  st.made = own.made;
  ctx.fromFind = before;
}

/** Shell text from a value: marks go back to what they stand for. */
const readable = (s) => s.replaceAll(GLOB, '').replaceAll(UNKNOWN, '$__unknown');
/** A path as the agent wrote it, for a message. */
const show = (s) => s.replaceAll(GLOB, '').replaceAll(UNKNOWN, '…');

// ---------- judging one path ----------

/**
 * Where a path can be, one answer for each folder the shell can be in, or null. `place` is the part
 * before the first thing the guard cannot know, `tail` is the rest, and `whole` says there is none.
 */
function certain(path, st) {
  if (path.startsWith(UNKNOWN) || (!isAbsolute(path) && st.folders.includes(null))) return null;
  const answers = [];
  for (const full of isAbsolute(path) ? [path] : st.folders.map((f) => `${f}/${path}`)) {
    const at = full.search(SPECIAL);
    const known = at < 0 ? full : full.slice(0, full.lastIndexOf('/', at) + 1);
    const tail = full.slice(known.length);
    if (/(^|\/)\.\.(\/|$)/.test(tail)) return null;
    const place = walk('/', known);
    answers.push({ whole: at < 0, place: /[^/]\/$/.test(known) ? `${place}/` : place, tail });
  }
  return answers;
}

const really = ({ whole, place }) => placeOf(place, !whole || /\/$/.test(place));

/** Whether a path is in the scratch folder, at least `deep` folders down. With `some`, whether it can be. */
function within(path, st, ctx, deep, some = false) {
  const root = placeOf(ctx.scratch, true);
  const holds = (answer) => {
    const place = really(answer);
    return place === root ? deep === 0 : inside(root, place) && relative(root, place).split('/').length >= deep;
  };
  const answers = certain(path, st) ?? [];
  return some ? answers.some(holds) : answers.length > 0 && answers.every(holds);
}

/** Whether a path is in one of the system's own temporary folders. With `some`, whether it can be. */
function inTemp(path, st, ctx, some = false) {
  const holds = (answer) => ctx.temp.some((t) => inside(t, placeOf(answer.place, false)) || (!answer.whole && placeOf(answer.place, true) === placeOf(t, true)));
  const answers = certain(path, st) ?? [];
  return some ? answers.some(holds) : answers.length > 0 && answers.every(holds);
}

/** Whether a folder is there for sure: made by this command, or there now and not deleted by it. */
function surelyThere(folder, st) {
  if (st.made.some((m) => m === folder || inside(folder, m))) return true;
  // A name in `gone` that ends in / stands for what is below it.
  const deleted = (g) => (g.endsWith('/') ? inside(g, folder) : g === folder || inside(g, folder));
  return !SPECIAL.test(folder) && folderAt(folder) && !st.gone.some(deleted);
}

/** Remembers a move. What is moved is new to its place, so "nothing is there" and "git has it" stop being true. */
function moves(from, to, st, ctx) {
  for (const t of to) {
    const answers = certain(t, st);
    if (answers === null) ctx.moved.push(null);
    for (const { place, whole } of answers ?? []) ctx.moved.push(...(!whole || folderAt(place) ? from.map((f) => join(resolve(place), basename(f))) : [resolve(place)]));
  }
  for (const p of from) leaves(p, st);
}

/** Remembers that a path is deleted or moved away. */
function leaves(path, st) {
  for (const { whole, place, tail } of certain(path, st) ?? []) {
    const at = resolve(place);
    const found = whole ? [at] : tail.includes(UNKNOWN) ? null : matches(place, tail);
    st.gone.push(...(found && found.length < 500 ? found : [`${at}/`]));
    st.made = st.made.filter((m) => !(inside(at, m) || (whole && m === at)));
  }
}

/** The files a pattern matches in a folder. Only what stood unquoted in the command is a pattern. */
function matches(folder, pattern) {
  // Node reads [[] as a plain bracket, but it does not read \[ as one.
  const safe = pattern.replaceAll(/(\uE001?)([*?[{(])/g, (m, mark, ch) => (mark ? ch : `[${ch}]`));
  return globSync(safe, { cwd: folder }).map((f) => join(folder, f));
}

/** Throws Refused unless this path may be deleted. Project files wait in ctx.hits for one look at git. */
function check(path, how, st, ctx) {
  if (path === '') return;
  const answers = certain(path, st);
  if (answers === null) refuse(`${how} names ${show(path)}, and the guard cannot tell which file that is. Write the full path out and run it again`);
  const root = placeOf(ctx.scratch, true);
  const project = placeOf(ctx.project, true);
  // The same words can mean another file when a cd before them fails.
  const unsure = !isAbsolute(path) && st.folders.length > 1 ? '. The cd before it can fail or not run, and then this is what it deletes. Write the full path out and run it again' : '';
  for (const answer of answers) {
    const { whole, tail } = answer;
    const at = resolve(answer.place);
    const place = really(answer);
    const named = whole ? place : `${answer.place}${show(tail)}`;
    const moved = ctx.moved.some((m) => m !== null && (m === at || inside(m, at) || inside(at, m)));
    if (ctx.links.some((l) => inside(l, at) || (l === at && (!whole || /\/$/.test(answer.place))))) refuse(`${how} would delete ${named} through a link that the same command makes. Delete the real path, or the link itself, and run it again`);
    if (inside(root, place)) {
      const levels = relative(root, place).split('/');
      // Claude Code's own temporary files are in scratch too. Only a chat's scratchpad may go.
      if (levels[0] === 'claude' ? levels.includes('scratchpad') : levels.length >= 2 || how === 'rmdir') continue;
      refuse(`${how} would delete ${named}, which holds other tasks' files. Delete only your own task folder, ${ctx.scratch}/<project>/<task>/`);
    }
    // Nothing is there yet, so there is nothing to lose, unless this command moved something to it.
    if (whole && !ctx.exists && missing(at) && !moved && !ctx.moved.includes(null)) continue;
    if (inside(project, place) || place === project) {
      const hits = whole ? [place] : tail.includes(UNKNOWN) ? null : matches(answer.place, tail).map((h) => placeOf(h, false));
      if (moved || hits === null || hits.length > 500 || (hits.length === 0 && ctx.exists)) refuse(notRestorable(how, named) + unsure);
      ctx.hits.push(...hits.map((h) => ({ place: h, how, unsure })));
      continue;
    }
    const why = inTemp(path, st, ctx) ? '. macOS clears its own temporary folders, so leave it there' : place === '/' ? '. A variable in the path may be empty: write "${NAME:?}"' : '';
    refuse(`${how} would delete ${named}, which is outside the scratch folder ${ctx.scratch}${unsure || why}`);
  }
  leaves(path, st);
}

const notRestorable = (how, path) => `${how} would delete ${path}, and git cannot bring all of it back. A project file may go only when it is committed and has no newer edits`;

/**
 * Why a command may not run, or null. With `exists`, a path that is not there yet counts as if it
 * were, for a command that runs later.
 */
export function reasonAgainst(command, { cwd, project = cwd, home = homedir(), scratch = join(home, 'Dev/scratch'), temp = SYSTEM_TEMP, env = {}, exists = false }) {
  const vars = { HOME: [home] };
  for (const name of ['TMPDIR', 'USER', 'CLAUDE_CODE_TMPDIR']) if (env[name]) vars[name] = [env[name]];
  const st = fresh({ vars, folders: [cwd] });
  const ctx = { home, scratch, temp, project, exists, depth: 0, steps: 0, deletes: DELETE_WORD.test(command.replaceAll(/['"\\]/g, '')), functions: {}, traps: [], hits: [], moved: [], links: [], lists: new Set(), locals: null, printed: null, called: false, running: [], sure: false, fromFind: false };
  if (!ctx.deletes) return null;
  try {
    shell(command, st, ctx);
    if (ctx.hits.length) {
      const lost = firstLost([...new Map(ctx.hits.map((h) => [h.place, h])).values()], project);
      if (lost) refuse(notRestorable(lost.how, lost.place) + lost.unsure);
    }
    return null;
  } catch (e) {
    if (e instanceof Refused) return e.message;
    return `the guard could not read this command (${e.message}). Write it more simply and run it again`;
  }
}

function main() {
  let reason;
  try {
    const { tool_input: input = {}, cwd } = JSON.parse(readFileSync(0, 'utf8'));
    if (typeof input.command !== 'string') return;
    const where = input.cwd ?? cwd ?? process.cwd();
    reason = reasonAgainst(input.command, { cwd: where, project: process.env.CLAUDE_PROJECT_DIR ?? cwd ?? where, env: process.env });
  } catch (e) {
    reason = `the guard could not read this call (${e.message})`;
  }
  if (!reason) return;
  const next = /again$/.test(reason) ? '' : ' Do not try another way. Go on with the rest, and give the path, the reason and the command in your report, for the author to run.';
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Refused by the delete guard: ${reason}.${next}` } }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();

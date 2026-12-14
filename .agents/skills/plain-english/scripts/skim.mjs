#!/usr/bin/env node
// Print what a reader sees who reads only the title, the summary, the headings and the first
// sentence under each heading. Flag first sentences that are too long to take in at a glance,
// and words that many readers whose first language is not English will not know.
//
//   node skim.mjs <file.md|file.mdx>...           the glance view, then the flags
//   node skim.mjs --flags <file.md|file.mdx>...   the flags only
//
// Exits 1 when anything is flagged, so it can run as a check.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_WORDS = 25;

/** Regional or formal words, each with a plain word that more readers know. */
export const PLAIN_WORDS = {
  dearer: 'more expensive',
  whilst: 'while',
  amongst: 'among',
  utilise: 'use',
  utilize: 'use',
  fortnight: 'two weeks',
  hitherto: 'until now',
  henceforth: 'from now on',
  albeit: 'although',
  aforementioned: 'this, or name it again',
  thereby: 'so',
  wherein: 'where',
  eyeballing: 'checking by eye',
};

const WORD_RE = new RegExp(`\\b(${Object.keys(PLAIN_WORDS).join('|')})\\b`, 'gi');

/** Strip Markdown and inline JSX down to the words a reader sees. */
export function plainText(line) {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\*\*|__/g, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Words that end in a full stop inside a sentence.
const ABBREVIATIONS = new Set(['etc', 'vs', 'cf', 'approx', 'incl', 'ca', 'fig', 'no', 'vol', 'al']);

// A full stop that does not end a sentence when a lower-case word follows:
// an abbreviation (e.g., etc.) or the last dot of three.
function continuesSentence(before) {
  if (before.endsWith('..')) return true;
  const word = (before.match(/[^\s("'`[]+$/) ?? [''])[0];
  return /^(?:[a-z]\.)+[a-z]$/i.test(word) || ABBREVIATIONS.has(word.toLowerCase());
}

/**
 * The first sentence of a run of text. A sentence ends at . ! or ? before a
 * capital, a digit, or a lower-case word such as a product name (rekordbox).
 */
export function firstSentence(text) {
  for (const m of text.matchAll(/[.!?](?=\s+["'(`[]?([A-Za-z0-9]))/g)) {
    if (m.index === 0) continue;
    const lower = /[a-z]/.test(m[1]);
    if (lower && m[0] === '.' && continuesSentence(text.slice(0, m.index))) continue;
    return text.slice(0, m.index + 1).trim();
  }
  return text.trim();
}

export const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;

/** Every sentence of a run of text, in order. */
export function sentences(text) {
  const out = [];
  let rest = text.trim();
  while (rest) {
    const sentence = firstSentence(rest);
    out.push(sentence);
    rest = rest.slice(sentence.length).trim();
  }
  return out;
}

function frontMatterValue(lines, key) {
  const line = lines.find((l) => l.startsWith(`${key}:`));
  if (!line) return '';
  let value = line.slice(key.length + 1).trim();
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    value = value.slice(1, -1);
  }
  return value.replace(/''/g, "'");
}

/**
 * The glance view of one page: its title, summary, opening sentence and, for every heading,
 * the first sentence under it, plus the flags. Line numbers are 1-based.
 */
export function skim(text, file = '<text>') {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const result = { file, title: '', summary: '', opening: null, sections: [], flags: [] };
  let i = 0;

  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) {
      const fm = lines.slice(1, end);
      result.title = frontMatterValue(fm, 'title');
      result.summary = frontMatterValue(fm, 'summary');
      const summaryLine = fm.findIndex((l) => l.startsWith('summary:'));
      if (summaryLine >= 0) {
        scanWords(result, result.summary, summaryLine + 2);
        // The summary is read on its own, in search results and feeds, so each of its
        // sentences is held to the same length as a first sentence.
        for (const sentence of sentences(result.summary)) {
          const words = wordCount(sentence);
          if (words > MAX_WORDS) {
            result.flags.push(`${file}:${summaryLine + 2} - summary sentence has ${words} words (over ${MAX_WORDS}) -> split it so each sentence makes one point`);
          }
        }
      }
      i = end + 1;
    }
  }

  let fence = null;
  let inJsx = false;
  let current = null; // the section whose first sentence is still to be found, or 'opening'
  let pendingOpening = true;
  let paragraph = null; // { line, text }

  const finishParagraph = () => {
    if (!paragraph) return;
    const sentence = firstSentence(paragraph.text);
    const entry = { line: paragraph.line, text: sentence };
    if (current && current !== 'opening' && !current.first) current.first = entry;
    else if (pendingOpening && current === null && !result.opening) result.opening = entry;
    if (entry === current?.first || entry === result.opening) {
      const words = wordCount(sentence);
      if (words > MAX_WORDS) {
        result.flags.push(`${file}:${entry.line} - first sentence has ${words} words (over ${MAX_WORDS}) -> split it so the point comes first`);
      }
    }
    paragraph = null;
  };

  for (; i < lines.length; i++) {
    const raw = lines[i];
    const lineNo = i + 1;

    const fenceMatch = raw.match(/^\s*(```|~~~)/);
    if (fence) {
      if (fenceMatch && fenceMatch[1] === fence) fence = null;
      continue;
    }
    if (fenceMatch) {
      finishParagraph();
      fence = fenceMatch[1];
      continue;
    }

    if (inJsx) {
      if (raw.trim() === '') inJsx = false;
      continue;
    }

    if (raw.trim() === '') {
      finishParagraph();
      continue;
    }

    if (/^(import|export)\s/.test(raw)) continue;

    if (/^\s*<[A-Za-z/]/.test(raw) && !paragraph) {
      // A block of JSX runs to the next blank line.
      inJsx = true;
      continue;
    }

    const heading = raw.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      finishParagraph();
      const section = { level: heading[1].length, heading: plainText(heading[2]), line: lineNo, first: null };
      result.sections.push(section);
      scanWords(result, section.heading, lineNo);
      current = section;
      pendingOpening = false;
      continue;
    }

    if (/^\s*\|/.test(raw)) {
      // A table: show it as a table rather than as a sentence.
      if (!paragraph) paragraph = { line: lineNo, text: '(table)' };
      scanWords(result, plainText(raw.replace(/\|/g, ' ')), lineNo);
      continue;
    }

    const words = plainText(raw);
    scanWords(result, words, lineNo);
    if (!words) continue;
    // Each list item is read on its own, so a list under a heading counts from its first item.
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(raw)) finishParagraph();
    if (paragraph) {
      if (paragraph.text !== '(table)') paragraph.text += ` ${words}`;
    } else {
      paragraph = { line: lineNo, text: words };
    }
  }
  finishParagraph();
  return result;
}

function scanWords(result, text, lineNo) {
  for (const match of text.matchAll(WORD_RE)) {
    const word = match[1].toLowerCase();
    result.flags.push(`${result.file}:${lineNo} - "${match[1]}" -> "${PLAIN_WORDS[word]}"`);
  }
}

/** The glance view as text. */
export function format(result) {
  const out = [result.file];
  if (result.title) out.push(`  title: ${result.title}`);
  if (result.summary) out.push(`  summary: ${result.summary}`);
  if (result.opening) out.push(`  opening: ${result.opening.text}`);
  for (const section of result.sections) {
    out.push(`  ${'#'.repeat(section.level)} ${section.heading}`);
    out.push(`    ${section.first ? section.first.text : '(nothing under this heading)'}`);
  }
  return out.join('\n');
}

function main(argv) {
  const flagsOnly = argv.includes('--flags');
  const files = argv.filter((a) => a !== '--flags');
  if (files.length === 0) {
    console.error('usage: skim.mjs [--flags] <file.md|file.mdx>...');
    return 2;
  }
  let flagged = 0;
  for (const file of files) {
    const result = skim(readFileSync(file, 'utf8'), file);
    if (!flagsOnly) console.log(`${format(result)}\n`);
    for (const flag of result.flags) console.log(flag);
    flagged += result.flags.length;
  }
  if (!flagsOnly || flagged) console.log(flagged ? `\n${flagged} flagged` : 'pass');
  return flagged ? 1 : 0;
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}

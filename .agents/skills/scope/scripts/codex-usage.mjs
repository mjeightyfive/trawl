// Prints one line with the current Codex limits. It asks codex app-server for
// account/rateLimits/read, which costs no tokens. On success it prints only the limit
// fields, never the account ID or anything else in the answer. On failure it prints
// "codex usage unknown: <why>". It exits 0 either way. The timeout defaults to 20
// seconds. A --timeout that is not a positive number, or is more than 2147483 seconds,
// the longest a timer can wait, is rejected without starting Codex.
//
//   node codex-usage.mjs [--timeout <seconds>]

import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

function hasWindow(window) {
  return window !== null && typeof window === 'object'
    && Number.isFinite(window.usedPercent) && Number.isFinite(window.windowDurationMins);
}

function hasLimits(limits) {
  return hasWindow(limits?.primary) || hasWindow(limits?.secondary);
}

function formatWindow({ usedPercent, windowDurationMins, resetsAt }) {
  const names = { 300: '5-hour window', 10080: 'weekly window' };
  const name = names[windowDurationMins] ?? `${windowDurationMins}-minute window`;
  const reset = new Date(resetsAt * 1000);
  const time = Number.isFinite(resetsAt) && Number.isFinite(reset.getTime())
    ? `, resets ${reset.toISOString().slice(0, 16)}Z`
    : '';
  return `${name} ${usedPercent}% used${time}`;
}

function formatLimits(result) {
  let limits = result?.rateLimitsByLimitId?.codex;
  if (!hasLimits(limits)) limits = result?.rateLimits;
  if (!hasLimits(limits)) return 'codex usage unknown: no Codex limits in the answer';

  const windows = [limits.primary, limits.secondary].filter(hasWindow).map(formatWindow);
  const plan = typeof limits.planType === 'string' && limits.planType ? ` plan ${limits.planType}` : '';
  const reached = typeof limits.rateLimitReachedType === 'string' && limits.rateLimitReachedType
    ? `; limit reached: ${limits.rateLimitReachedType}`
    : '';
  return `codex usage${plan}: ${windows.join('; ')}${reached}`;
}

function print(line) {
  writeSync(1, `${line.replace(/[\r\n]+/g, ' ')}\n`);
}

function readLimits(seconds) {
  const child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => {
    finish(`codex usage unknown: codex app-server did not answer within ${seconds} s`);
  }, seconds * 1000);

  function finish(line) {
    clearTimeout(timer);
    print(line);
    // codex on the PATH is a Node launcher. Where Node lacks process.execve, it starts the
    // app server as its own child and passes SIGTERM on, but it cannot pass on SIGKILL.
    child.kill('SIGTERM');
    process.exit(0);
  }

  child.on('error', (error) => {
    const message = error.code === 'ENOENT' ? 'codex is not on the PATH' : error.message;
    finish(`codex usage unknown: ${message}`);
  });
  child.on('close', () => finish('codex usage unknown: codex app-server ended without an answer'));
  child.stdin.on('error', () => {});

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.id !== 2) return;

    if (message.error) {
      finish(`codex usage unknown: ${message.error.message ?? 'codex app-server returned an error'}`);
    } else {
      finish(formatLimits(message.result));
    }
  });

  const messages = [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-usage', version: '1.0.0' } } },
    { method: 'initialized' },
    { id: 2, method: 'account/rateLimits/read' },
  ];
  child.stdin.write(messages.map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
}

const MAX_SECONDS = Math.floor((2 ** 31 - 1) / 1000);
const timeoutAt = process.argv.indexOf('--timeout', 2);
const seconds = timeoutAt === -1 ? 20 : Number(process.argv[timeoutAt + 1]);
if (!Number.isFinite(seconds) || seconds <= 0) {
  print('codex usage unknown: --timeout is not a number of seconds');
} else if (seconds > MAX_SECONDS) {
  print(`codex usage unknown: --timeout is more than ${MAX_SECONDS} seconds`);
} else {
  readLimits(seconds);
}

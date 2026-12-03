import { format } from 'node:util'
import { afterEach, beforeEach } from 'vitest'

// A test fails if it writes a console error or warning it did not ask for.
// Vitest hides console output from passing tests outside CI, so without this a
// real warning would surface only in a log nobody reads. A test that expects
// one spies with `vi.spyOn(console, 'warn').mockImplementation(() => {})` and
// asserts it; the spy replaces this wrapper for that test.
const KNOWN_ENVIRONMENT_NOISE: RegExp[] = []
const unexpectedConsole: string[] = []

for (const level of ['error', 'warn'] as const) {
  const original = console[level].bind(console)
  console[level] = (...args: unknown[]) => {
    const message = format(...args)
    if (KNOWN_ENVIRONMENT_NOISE.some((pattern) => pattern.test(message))) return
    unexpectedConsole.push(`console.${level}: ${message}`)
    original(...args)
  }
}

beforeEach(() => {
  unexpectedConsole.length = 0
})

afterEach(() => {
  if (unexpectedConsole.length === 0) return
  const found = unexpectedConsole.splice(0)
  throw new Error(
    `Unexpected console output. Spy on it and assert it, or remove its cause:\n${found.join('\n')}`,
  )
})

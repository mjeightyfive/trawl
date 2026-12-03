import { describe, expect, it } from 'vitest'
import { outcomeReason } from '../src/fetcher.ts'

describe('outcomeReason', () => {
  it('gives the reason a skip, a challenge and a failure are recorded with', () => {
    expect(outcomeReason({ type: 'skipped', reason: 'disallowed by robots.txt' })).toBe(
      'disallowed by robots.txt',
    )
    expect(outcomeReason({ type: 'challenged', reason: 'cf-mitigated', status: 403 })).toBe(
      'challenged: cf-mitigated',
    )
    expect(outcomeReason({ type: 'failed', error: 'HTTP 500', status: 500 })).toBe('HTTP 500')
  })
})

import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TokenUsage } from '@cursor/sdk'
import {
  collectSessionUsages,
  formatBotInfo,
  formatRunTokenTotal,
  formatTokensLine,
  sumTokenUsages,
  upsertBotInfoInSection,
} from './bot-info.js'
import type { CursorPlan } from './types.js'

function usage(partial: Partial<TokenUsage> & Pick<TokenUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'>): TokenUsage {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    ...partial,
  }
}

function planWithBody(body: string): CursorPlan {
  return {
    name: 'Sample',
    todos: [{ id: 't1', content: 'c1', status: 'pending' }],
    frontmatter: {},
    body,
    filePath: '/tmp/x.plan.md',
  }
}

describe('formatTokensLine', () => {
  it('returns (not reported) when usage is omitted', () => {
    equal(formatTokensLine(undefined), '(not reported)')
  })

  it('formats in/out/total', () => {
    equal(
      formatTokensLine(usage({ inputTokens: 12345, outputTokens: 678, totalTokens: 14023 })),
      '12345 in / 678 out / 14023 total',
    )
  })

  it('appends cache read/write when present', () => {
    equal(
      formatTokensLine(
        usage({
          inputTokens: 12345,
          outputTokens: 678,
          totalTokens: 14023,
          cacheReadTokens: 1000,
          cacheWriteTokens: 200,
        }),
      ),
      '12345 in / 678 out / 14023 total (cache 1000r/200w)',
    )
  })

  it('appends reasoning tokens when present', () => {
    match(
      formatTokensLine(
        usage({
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          reasoningTokens: 3,
        }),
      ),
      /reasoning 3/,
    )
  })
})

describe('sumTokenUsages / collectSessionUsages / formatRunTokenTotal', () => {
  it('sums present usages and ignores omitted ones', () => {
    const a = usage({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
      cacheReadTokens: 1,
      cacheWriteTokens: 2,
      reasoningTokens: 1,
    })
    const b = usage({
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
    })
    deepEqual(sumTokenUsages([a, undefined, b]), {
      inputTokens: 15,
      outputTokens: 5,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      totalTokens: 20,
      reasoningTokens: 1,
    })
    equal(sumTokenUsages([undefined, undefined]), undefined)
  })

  it('collects todos plus wrap-up, skipping dry-run and skipped wrap-up', () => {
    const sessions = collectSessionUsages({
      tasks: [
        { status: 'finished', usage: usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }) },
        { status: 'dry-run' },
        { status: 'error' },
      ],
      review: {
        status: 'finished',
        usage: usage({ inputTokens: 3, outputTokens: 1, totalTokens: 4 }),
      },
      fix: { status: 'skipped' },
    })
    equal(sessions.length, 3)
    equal(sessions[1], undefined)
    equal(formatRunTokenTotal(sessions), 'tokens total: 4 in / 2 out / 6 total (1 session omitted usage)')
  })

  it('returns undefined when this invocation had no sessions', () => {
    equal(formatRunTokenTotal([]), undefined)
  })
})

describe('formatBotInfo', () => {
  it('renders H4 with fallbacks for missing resolved/ids/tokens', () => {
    const text = formatBotInfo({ requested: 'auto' }, 4)
    match(text, /^#### Bot info\n/)
    match(text, /- requested: auto/)
    match(text, /- resolved: auto/)
    match(text, /- agent: \(not reported\)/)
    match(text, /- run: \(not reported\)/)
    match(text, /- tokens: \(not reported\)/)
  })

  it('renders H3 with resolved model, ids, and tokens', () => {
    const text = formatBotInfo(
      {
        requested: 'auto',
        resolved: 'composer-2.5',
        agent: 'ag-1',
        run: 'run-1',
        usage: usage({
          inputTokens: 12345,
          outputTokens: 678,
          totalTokens: 14023,
          cacheReadTokens: 1000,
          cacheWriteTokens: 200,
        }),
      },
      3,
    )
    match(text, /^### Bot info\n/)
    match(text, /- requested: auto/)
    match(text, /- resolved: composer-2.5/)
    match(text, /- agent: ag-1/)
    match(text, /- run: run-1/)
    match(text, /- tokens: 12345 in \/ 678 out \/ 14023 total \(cache 1000r\/200w\)/)
  })
})

describe('upsertBotInfoInSection', () => {
  it('inserts ### Bot info at the start of the H2 without wiping findings', () => {
    const plan = planWithBody(
      [
        '# Body',
        '',
        '## Plan run review',
        '',
        '### Issues to fix',
        '- missing null check',
        '',
        '### Suggestions',
        '- none',
        '',
        '## Later',
        'keep me',
      ].join('\n'),
    )
    const next = upsertBotInfoInSection(plan, 'Plan run review', {
      requested: 'auto',
      resolved: 'composer-2.5',
      agent: 'ag-1',
      run: 'run-1',
      usage: usage({ inputTokens: 10, outputTokens: 2, totalTokens: 12 }),
    })
    const reviewIdx = next.body.indexOf('## Plan run review')
    const botIdx = next.body.indexOf('### Bot info')
    const issuesIdx = next.body.indexOf('### Issues to fix')
    ok(botIdx > reviewIdx)
    ok(issuesIdx > botIdx)
    match(next.body, /missing null check/)
    match(next.body, /## Later\nkeep me/)
    equal((next.body.match(/### Bot info/g) ?? []).length, 1)
  })

  it('replaces an existing Bot info block and keeps Fixed/Leftover', () => {
    const plan = planWithBody(
      [
        '## Plan run fixes',
        '',
        '### Bot info',
        '- requested: old',
        '- resolved: old',
        '- agent: old',
        '- run: old',
        '- tokens: (not reported)',
        '',
        '### Fixed',
        '- null check',
        '',
        '### Leftover',
        '- none',
      ].join('\n'),
    )
    const next = upsertBotInfoInSection(plan, 'Plan run fixes', {
      requested: 'auto',
      resolved: 'composer-2.5',
      agent: 'ag-2',
      run: 'run-2',
    })
    equal(next.body.includes('requested: old'), false)
    match(next.body, /- requested: auto/)
    match(next.body, /- resolved: composer-2.5/)
    match(next.body, /### Fixed\n- null check/)
    match(next.body, /### Leftover\n- none/)
    equal((next.body.match(/### Bot info/g) ?? []).length, 1)
  })
})

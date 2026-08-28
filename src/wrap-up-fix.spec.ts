import { equal, match, ok } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hasIssuesToFix } from './task-notes.js'
import type { CursorPlan } from './types.js'
import {
  appendPlanRunFixes,
  buildWrapUpFixPrompt,
  extractFixesBodyFromResult,
  PLAN_RUN_FIXES_HEADING,
  shouldRunWrapUpFix,
} from './wrap-up-fix.js'
import { upsertBotInfoInSection } from './bot-info.js'
import type { WrapUpReviewResult } from './wrap-up-review.js'
import { appendPlanRunReview } from './wrap-up-review.js'

function samplePlan(body: string): CursorPlan {
  return {
    name: 'Sample',
    todos: [{ id: 't1', content: 'Do it', status: 'completed' }],
    frontmatter: { name: 'Sample', todos: [] },
    body,
    filePath: '/tmp/sample.plan.md',
  }
}

function reviewResult(
  partial: Partial<WrapUpReviewResult> &
    Pick<WrapUpReviewResult, 'status' | 'wroteSection'>,
): WrapUpReviewResult {
  return partial
}

describe('extractFixesBodyFromResult', () => {
  it('extracts under ## Plan run fixes', () => {
    const text = [
      'Preamble',
      '',
      '## Plan run fixes',
      '',
      '### Fixed',
      '- null check',
      '',
      '### Leftover',
      '- none',
      '',
      '## Other',
      'ignored',
    ].join('\n')
    const body = extractFixesBodyFromResult(text)
    match(body, /### Fixed/)
    match(body, /null check/)
    equal(body.includes('## Other'), false)
  })

  it('falls back to full text when heading missing', () => {
    equal(extractFixesBodyFromResult('just notes'), 'just notes')
  })

  it('uses leftover placeholder when result empty', () => {
    const body = extractFixesBodyFromResult('')
    match(body, /### Fixed/)
    match(body, /### Leftover/)
    match(body, /no output/)
  })
})

describe('appendPlanRunFixes', () => {
  it('appends a new section at the end', () => {
    const plan = samplePlan(
      '# Body\n\n## Plan run review\n\n### Issues to fix\n- bug\n',
    )
    const next = appendPlanRunFixes(
      plan,
      ['### Fixed', '- bug', '', '### Leftover', '- none'].join('\n'),
    )
    ok(next.body.includes(PLAN_RUN_FIXES_HEADING))
    ok(next.body.includes('## Plan run review'))
    const reviewIdx = next.body.indexOf('## Plan run review')
    const fixesIdx = next.body.indexOf(PLAN_RUN_FIXES_HEADING)
    ok(fixesIdx > reviewIdx)
  })

  it('replaces an existing Plan run fixes section', () => {
    const plan = samplePlan(
      [
        '# Body',
        '',
        '## Plan run fixes',
        '',
        '### Fixed',
        '- old',
        '',
        '## Later',
        'keep me',
      ].join('\n'),
    )
    const next = appendPlanRunFixes(
      plan,
      ['### Fixed', '- new', '', '### Leftover', '- none'].join('\n'),
    )
    equal(next.body.includes('- old'), false)
    ok(next.body.includes('- new'))
    ok(next.body.includes('## Later'))
    ok(next.body.includes('keep me'))
  })
})

describe('buildWrapUpFixPrompt', () => {
  it('scopes to Issues to fix and forbids second Bugbot / commit', () => {
    const prompt = buildWrapUpFixPrompt({
      planPath: '/abs/plan.plan.md',
      cwd: '/repo',
    })
    match(prompt, /### Issues to fix/)
    match(prompt, /Do \*\*not\*\* run a second Bugbot/)
    match(prompt, /Do \*\*not\*\* git commit/)
    match(prompt, /project README/)
    match(prompt, /architecture docs/)
    match(prompt, /### Leftover/)
    match(prompt, /Workspace integrity/)
  })
})

describe('shouldRunWrapUpFix', () => {
  it('skips when review was skipped or did not write a section', () => {
    equal(
      shouldRunWrapUpFix(
        reviewResult({ status: 'skipped', wroteSection: false, skippedReason: 'dry-run' }),
        '## Plan run review\n\n### Issues to fix\n- bug\n',
      ).run,
      false,
    )
    equal(
      shouldRunWrapUpFix(
        reviewResult({ status: 'error', wroteSection: false, error: 'boom' }),
        '## Plan run review\n\n### Issues to fix\n- bug\n',
      ).run,
      false,
    )
  })

  it('skips when Issues to fix is empty / none', () => {
    const body = appendPlanRunReview(
      samplePlan('# Body\n'),
      ['### Issues to fix', '- none'].join('\n'),
    ).body
    equal(hasIssuesToFix(body), false)
    const gate = shouldRunWrapUpFix(
      reviewResult({ status: 'finished', wroteSection: true }),
      body,
    )
    equal(gate.run, false)
    match(gate.reason ?? '', /no addressable/)
  })

  it('runs when review wrote a section with real issues', () => {
    const body = appendPlanRunReview(
      samplePlan('# Body\n'),
      ['### Issues to fix', '- missing null check'].join('\n'),
    ).body
    equal(hasIssuesToFix(body), true)
    equal(
      shouldRunWrapUpFix(
        reviewResult({ status: 'finished', wroteSection: true }),
        body,
      ).run,
      true,
    )
  })

  it('runs when Issues to fix heading is missing (safer)', () => {
    const body = ['## Plan run review', '', 'vague finding'].join('\n')
    equal(
      shouldRunWrapUpFix(
        reviewResult({ status: 'finished', wroteSection: true }),
        body,
      ).run,
      true,
    )
  })
})

describe('wrap-up fix bot info upsert', () => {
  it('keeps Fixed/Leftover and replaces an existing Bot info block', () => {
    const plan = appendPlanRunFixes(
      samplePlan('# Body\n'),
      ['### Bot info', '- requested: old', '', '### Fixed', '- null check', '', '### Leftover', '- none'].join('\n'),
    )
    const next = upsertBotInfoInSection(plan, 'Plan run fixes', {
      requested: 'auto',
      resolved: 'composer-2.5',
      agent: 'ag-2',
      run: 'run-2',
    })
    equal(next.body.includes('requested: old'), false)
    match(next.body, /- requested: auto/)
    ok(next.body.indexOf('### Bot info') < next.body.indexOf('### Fixed'))
    match(next.body, /### Fixed\n- null check/)
    match(next.body, /### Leftover\n- none/)
    equal((next.body.match(/### Bot info/g) ?? []).length, 1)
  })
})

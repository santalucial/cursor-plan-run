import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hasIssuesToFix } from './task-notes.js'
import type { CursorPlan } from './types.js'
import {
  appendPlanRunReview,
  buildChangeDescriptionFromNameStatus,
  buildWrapUpReviewPrompt,
  extractReviewBodyFromResult,
  PLAN_RUN_REVIEW_HEADING,
} from './wrap-up-review.js'
import { upsertBotInfoInSection } from './bot-info.js'

function samplePlan(body: string): CursorPlan {
  return {
    name: 'Sample',
    todos: [{ id: 't1', content: 'Do it', status: 'completed' }],
    frontmatter: { name: 'Sample', todos: [] },
    body,
    filePath: '/tmp/sample.plan.md',
  }
}

describe('buildChangeDescriptionFromNameStatus', () => {
  it('maps A/M/D and rename rows', () => {
    const input = [
      'A\ttools/new.ts',
      'M\ttools/run-plan.ts',
      'D\told.ts',
      'R100\told-name.ts\tnew-name.ts',
    ].join('\n')
    const out = buildChangeDescriptionFromNameStatus(input)
    match(out, /tools\/new\.ts \(added\)/)
    match(out, /tools\/run-plan\.ts \(modified\)/)
    match(out, /old\.ts \(deleted\)/)
    match(out, /new-name\.ts \(renamed from old-name\.ts\)/)
  })

  it('handles empty diff', () => {
    equal(
      buildChangeDescriptionFromNameStatus(''),
      '(no files changed in this range)',
    )
  })
})

describe('extractReviewBodyFromResult', () => {
  it('extracts under ## Plan run review', () => {
    const text = [
      'Some preamble',
      '',
      '## Plan run review',
      '',
      '### Issues to fix',
      '- fix the bug',
      '',
      '## Other',
      'ignored',
    ].join('\n')
    const body = extractReviewBodyFromResult(text)
    match(body, /### Issues to fix/)
    match(body, /fix the bug/)
    equal(body.includes('## Other'), false)
  })

  it('falls back to full text when heading missing', () => {
    equal(extractReviewBodyFromResult('just notes'), 'just notes')
  })
})

describe('appendPlanRunReview', () => {
  it('appends a new section at the end', () => {
    const plan = samplePlan('# Body\n\n## Plan run notes\n\n### t1\nok\n')
    const next = appendPlanRunReview(
      plan,
      ['### Issues to fix', '- none'].join('\n'),
    )
    ok(next.body.includes(PLAN_RUN_REVIEW_HEADING))
    ok(next.body.includes('## Plan run notes'))
    const notesIdx = next.body.indexOf('## Plan run notes')
    const reviewIdx = next.body.indexOf(PLAN_RUN_REVIEW_HEADING)
    ok(reviewIdx > notesIdx)
  })

  it('replaces an existing Plan run review section', () => {
    const plan = samplePlan(
      [
        '# Body',
        '',
        '## Plan run review',
        '',
        '### Issues to fix',
        '- old',
        '',
        '## Later',
        'keep me',
      ].join('\n'),
    )
    const next = appendPlanRunReview(
      plan,
      ['### Issues to fix', '- new'].join('\n'),
    )
    equal(next.body.includes('- old'), false)
    ok(next.body.includes('- new'))
    ok(next.body.includes('## Later'))
    ok(next.body.includes('keep me'))
  })
})

describe('buildWrapUpReviewPrompt', () => {
  it('requires natural-language Diff and forbids AskQuestion', () => {
    const prompt = buildWrapUpReviewPrompt({
      planPath: '/abs/plan.plan.md',
      cwd: '/repo',
      startSha: 'aaa',
      endSha: 'bbb',
      logOneline: 'bbb wrap',
      diffStat: '1 file',
      nameStatus: 'M\tfile.ts',
      changeDescription: 'file.ts (modified)',
    })
    match(prompt, /Diff: natural language/)
    match(prompt, /Do \*\*not\*\* use AskQuestion/)
    match(prompt, /aaa\.\.bbb/)
    match(prompt, /file\.ts \(modified\)/)
    match(prompt, /### Issues to fix/)
    match(prompt, /Workspace integrity/)
  })
})

describe('hasIssuesToFix integration with appended review', () => {
  it('detects none vs real issues after append', () => {
    const nonePlan = appendPlanRunReview(
      samplePlan('# Body\n'),
      ['### Issues to fix', '- none'].join('\n'),
    )
    equal(hasIssuesToFix(nonePlan.body), false)

    const issuePlan = appendPlanRunReview(
      samplePlan('# Body\n'),
      ['### Issues to fix', '- missing null check'].join('\n'),
    )
    equal(hasIssuesToFix(issuePlan.body), true)
  })
})

describe('wrap-up review bot info upsert', () => {
  it('keeps Issues to fix when inserting ### Bot info', () => {
    const plan = appendPlanRunReview(
      samplePlan('# Body\n'),
      ['### Issues to fix', '- missing null check'].join('\n'),
    )
    const next = upsertBotInfoInSection(plan, 'Plan run review', {
      requested: 'auto',
      resolved: 'composer-2.5',
      agent: 'ag-1',
      run: 'run-1',
    })
    ok(next.body.indexOf('### Bot info') < next.body.indexOf('### Issues to fix'))
    match(next.body, /missing null check/)
    equal(hasIssuesToFix(next.body), true)
  })
})

describe('buildChangeDescription deepEqual empty list path', () => {
  it('is stable for whitespace-only input', () => {
    deepEqual(buildChangeDescriptionFromNameStatus('  \n\n'), '(no files changed in this range)')
  })
})

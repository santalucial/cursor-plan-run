import { equal, match, ok } from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CursorPlan } from './types.js'
import {
  NOTES_MAX_CHARS,
  PLAN_RUN_NOTES_HEADING,
  TRUNCATION_MARKER,
  appendTodoNotes,
  buildFinishNotesExcerpt,
  countContentListItems,
  extractWrapUpCounts,
  formatResultTextForLog,
  formatTodoNotesSubsection,
  hasIssuesToFix,
  parseTaskNotes,
  truncateNotes,
} from './task-notes.js'

function planWithBody(body: string): CursorPlan {
  return {
    name: 'Sample',
    todos: [{ id: 't1', content: 'c1', status: 'pending' }],
    frontmatter: {},
    body,
    filePath: '/tmp/x.plan.md',
  }
}

describe('truncateNotes', () => {
  it('leaves short text alone', () => {
    equal(truncateNotes('hello').truncated, false)
    equal(truncateNotes('hello').text, 'hello')
  })

  it('caps at NOTES_MAX_CHARS with a marker', () => {
    const input = 'x'.repeat(NOTES_MAX_CHARS + 50)
    const { text, truncated } = truncateNotes(input)
    equal(truncated, true)
    equal(text.length, NOTES_MAX_CHARS)
    ok(text.endsWith(TRUNCATION_MARKER.trimStart()) || text.includes('…(truncated)'))
    match(text, /…\(truncated\)/)
  })
})

describe('parseTaskNotes', () => {
  it('parses the ## Task notes footer sections', () => {
    const notes = parseTaskNotes(
      [
        'Implemented the helper.',
        '',
        '## Task notes',
        '### Done',
        '- added task-notes.ts',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- consider exporting buildPrompt',
      ].join('\n'),
    )
    equal(notes.hasFooter, true)
    equal(notes.truncated, false)
    match(notes.done, /added task-notes\.ts/)
    equal(notes.deferred, '- none')
    equal(notes.issues, '- none')
    match(notes.suggestions, /exporting buildPrompt/)
  })

  it('treats missing footer as Done (truncated when huge)', () => {
    const notes = parseTaskNotes('Just a summary of the work.')
    equal(notes.hasFooter, false)
    equal(notes.done, 'Just a summary of the work.')
    equal(notes.deferred, 'none')
    equal(notes.issues, 'none')
    equal(notes.suggestions, 'none')

    const huge = parseTaskNotes('y'.repeat(NOTES_MAX_CHARS + 100))
    equal(huge.hasFooter, false)
    equal(huge.truncated, true)
    match(huge.done, /…\(truncated\)/)
  })

  it('defaults empty footer sections to none', () => {
    const notes = parseTaskNotes(
      ['## Task notes', '### Done', '- shipped', '### Deferred', '### Issues'].join(
        '\n',
      ),
    )
    equal(notes.hasFooter, true)
    match(notes.done, /shipped/)
    equal(notes.deferred, 'none')
    equal(notes.issues, 'none')
    equal(notes.suggestions, 'none')
  })

  it('treats empty / null result as no output Done', () => {
    equal(parseTaskNotes('').done, '(no output)')
    equal(parseTaskNotes(null).done, '(no output)')
    equal(parseTaskNotes(undefined).hasFooter, false)
  })
})

describe('appendTodoNotes', () => {
  it('appends ## Plan run notes and a todo subsection at the end', () => {
    const plan = planWithBody('\n# Body\n\nSome context.\n')
    const notes = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- first pass',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    const next = appendTodoNotes(plan, 'task-a', notes)
    match(next.body, /# Body/)
    match(next.body, /Some context\./)
    ok(next.body.includes(PLAN_RUN_NOTES_HEADING))
    match(next.body, /### task-a/)
    match(next.body, /#### Done\n- first pass/)
    // Heading is at the end of the body (after prior content).
    ok(next.body.indexOf('# Body') < next.body.indexOf(PLAN_RUN_NOTES_HEADING))
  })

  it('replaces the same todo id without duplicating; preserves other todos', () => {
    let plan = planWithBody('\n# Intro\n')
    const first = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- version one',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    plan = appendTodoNotes(plan, 'task-a', first)
    const other = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- other work',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    plan = appendTodoNotes(plan, 'task-b', other)

    const updated = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- version two',
        '### Deferred',
        '- follow up later',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    plan = appendTodoNotes(plan, 'task-a', updated)

    const aMatches = plan.body.match(/### task-a/g) ?? []
    equal(aMatches.length, 1)
    match(plan.body, /### task-b/)
    match(plan.body, /version two/)
    match(plan.body, /follow up later/)
    equal(plan.body.includes('version one'), false)
    match(plan.body, /other work/)
    match(plan.body, /# Intro/)
  })

  it('does not disturb a following H2 section after plan run notes', () => {
    const plan = planWithBody(
      `\n# Body\n\n${PLAN_RUN_NOTES_HEADING}\n\n### old\n\nstale\n\n## Other section\n\nkeep me\n`,
    )
    const notes = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- fresh',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    const next = appendTodoNotes(plan, 'task-a', notes)
    match(next.body, /## Other section\n\nkeep me/)
    match(next.body, /### task-a/)
    match(next.body, /### old/)
  })

  it('puts #### Bot info first and replaces it on resume', () => {
    const notes = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- first pass',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    const formatted = formatTodoNotesSubsection('implement-auth', notes, {
      requested: 'auto',
      resolved: 'composer-2.5',
      agent: 'ag-1',
      run: 'run-1',
      usage: {
        inputTokens: 12345,
        outputTokens: 678,
        cacheReadTokens: 1000,
        cacheWriteTokens: 200,
        totalTokens: 14023,
      },
    })
    match(formatted.text, /### implement-auth\n\n#### Bot info\n/)
    match(formatted.text, /- requested: auto/)
    match(formatted.text, /- resolved: composer-2.5/)
    match(formatted.text, /- tokens: 12345 in \/ 678 out \/ 14023 total \(cache 1000r\/200w\)/)
    ok(formatted.text.indexOf('#### Bot info') < formatted.text.indexOf('#### Done'))

    let plan = appendTodoNotes(planWithBody('\n# Body\n'), 'implement-auth', notes, {
      requested: 'auto',
      resolved: 'composer-2.5',
      agent: 'ag-1',
      run: 'run-1',
    })
    const updated = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- retry',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    plan = appendTodoNotes(plan, 'implement-auth', updated, {
      requested: 'auto',
      resolved: 'gpt-5',
      agent: 'ag-2',
      run: 'run-2',
    })
    equal((plan.body.match(/### implement-auth/g) ?? []).length, 1)
    equal((plan.body.match(/#### Bot info/g) ?? []).length, 1)
    match(plan.body, /- resolved: gpt-5/)
    match(plan.body, /- agent: ag-2/)
    equal(plan.body.includes('first pass'), false)
    match(plan.body, /retry/)
  })
})

describe('hasIssuesToFix', () => {
  it('returns false for empty / none Issues to fix', () => {
    equal(
      hasIssuesToFix(
        ['## Plan run review', '', '### Issues to fix', '- none'].join('\n'),
      ),
      false,
    )
    equal(
      hasIssuesToFix(
        ['## Plan run review', '', '### Issues to fix', '', 'none'].join('\n'),
      ),
      false,
    )
    equal(
      hasIssuesToFix(['## Plan run review', '', '### Issues to fix'].join('\n')),
      false,
    )
  })

  it('returns true for non-empty Issues to fix', () => {
    equal(
      hasIssuesToFix(
        [
          '## Plan run review',
          '',
          '### Issues to fix',
          '- Missing null check in parse',
        ].join('\n'),
      ),
      true,
    )
  })

  it('returns true when the Issues to fix heading is missing (safer)', () => {
    equal(
      hasIssuesToFix(
        ['## Plan run review', '', 'Bugbot found something vague.'].join('\n'),
      ),
      true,
    )
  })
})

describe('buildFinishNotesExcerpt', () => {
  it('omits none rows and returns undefined when everything is empty', () => {
    const notes = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- shipped',
        '### Deferred',
        '- none',
        '### Issues',
        '- none',
        '### Suggestions',
        '- none',
      ].join('\n'),
    )
    equal(buildFinishNotesExcerpt([{ todoId: 't1', notes }]), undefined)
  })

  it('includes non-none Deferred/Issues/Suggestions and wrap-up counts', () => {
    const notes = parseTaskNotes(
      [
        '## Task notes',
        '### Done',
        '- shipped',
        '### Deferred',
        '- follow up docs',
        '### Issues',
        '- flaky assert',
        '### Suggestions',
        '- export helper',
      ].join('\n'),
    )
    const excerpt = buildFinishNotesExcerpt([{ todoId: 'wire', notes }], {
      reviewFindingCount: 2,
      leftoverCount: 1,
    })
    ok(excerpt)
    match(excerpt!, /Deferred:\n {2}wire: follow up docs/)
    match(excerpt!, /Issues:\n {2}wire: flaky assert/)
    match(excerpt!, /Suggestions:\n {2}wire: export helper/)
    match(excerpt!, /Review findings: 2/)
    match(excerpt!, /Leftover unfixed: 1/)
  })

  it('skips zero wrap-up counts', () => {
    const notes = parseTaskNotes('## Task notes\n### Done\n- x\n### Deferred\n- later')
    const excerpt = buildFinishNotesExcerpt([{ todoId: 'a', notes }], {
      reviewFindingCount: 0,
      leftoverCount: 0,
    })
    ok(excerpt)
    equal(excerpt!.includes('Review findings'), false)
    equal(excerpt!.includes('Leftover'), false)
  })
})

describe('extractWrapUpCounts', () => {
  it('counts Issues to fix and Leftover items', () => {
    const body = [
      '## Plan run review',
      '',
      '### Issues to fix',
      '- bug one',
      '- bug two',
      '',
      '## Plan run fixes',
      '',
      '### Fixed',
      '- bug one',
      '',
      '### Leftover',
      '- bug two',
    ].join('\n')
    const counts = extractWrapUpCounts(body)
    equal(counts.reviewFindingCount, 2)
    equal(counts.leftoverCount, 1)
  })

  it('treats none Leftover as zero', () => {
    const body = [
      '## Plan run fixes',
      '',
      '### Leftover',
      '- none',
    ].join('\n')
    equal(extractWrapUpCounts(body).leftoverCount, 0)
  })
})

describe('countContentListItems / formatResultTextForLog', () => {
  it('ignores none and blanks', () => {
    equal(countContentListItems('- none\n\n- real'), 1)
  })

  it('indents and truncates result text for the console', () => {
    match(formatResultTextForLog('hello\nworld'), /^ {2}hello\n {2}world$/)
    match(formatResultTextForLog(''), /no output/)
    const huge = formatResultTextForLog('z'.repeat(NOTES_MAX_CHARS + 20))
    match(huge, /…\(truncated\)/)
    ok(huge.split('\n').every((line) => line.startsWith('  ')))
  })
})
